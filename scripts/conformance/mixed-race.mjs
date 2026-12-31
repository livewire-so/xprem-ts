// Go <-> TS concurrent mixed operation (stage6.md gate 4, the
// concurrency half mixed.mjs does not exercise).
//
// Both servers share one seeded database and bucket and are driven
// simultaneously:
//
//   R1  8 concurrent publishes (4 Go, 4 TS) to the same
//       branch/platform/runtime: the manifest afterwards serves one
//       of the successful publishes with its own launch hash, and
//       the updates list holds exactly the successful publishes as
//       distinct new updates.
//   R2  identical-content publish raced Go vs TS: manifest stays
//       consistent (dedupe / no-change semantics may refuse one
//       side; corruption may not happen).
//   R3  rollback raced against publishes: final manifest is either
//       the rollback directive or one of the raced updates, and a
//       known-good republish afterwards restores service.
//   R4  wrong/revoked/other-app keys raced against valid publishes:
//       invalid keys never succeed.
//   R5  same update republished concurrently through both servers:
//       manifest serves that update's launch asset.
//
// No-5xx criterion (stage-8 decision, docs/porting/stage7-gates.md
// gate 4): the DB contract is unchanged and the upstream
// update-id collision -- concurrent inserts violating the
// pk_updates unique constraint (SQLSTATE 23505) -- is preserved
// behaviour, reproduced Go-vs-Go, not a port regression. The
// criterion is therefore narrowed to upstream-defect parity: in
// the concurrent sections only (R1-R5), a failure is tolerated
// iff it is exactly one of the three known collision signatures
// below (exact HTTP 500 plus exact handler body text, at the
// insert-issuing stage) AND the section's success floor and all
// state invariants still hold. Every other 5xx, any tolerated
// signature outside a concurrent section, and any invariant
// violation remain failures. Tolerated collisions are counted
// and logged (INFO) so the defect stays visible; a run with zero
// collisions is the norm, not a requirement.
//
// Cache note: CACHE_MODE=local per process, so a manifest assertion
// is made against the server that performed the last write or after
// a restart; cross-process cache invalidation is the shared-Redis
// deployment shape, not this harness (see mixed.mjs header).
// Invariants are therefore judged on the updates list (database
// truth, read through either server) plus the writing server's
// manifest.
//
// Requires CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN,
// CONFORMANCE_GO_BIN (prebuilt oracle; never built here).

import {
  API_KEYS,
  APP_ID,
  BRANCH,
  Checker,
  RUNTIME,
  createSeeded,
  dropSeeded,
  fetchBounded,
  fetchManifest,
  makeWorkDir,
  notRun,
  parseArgs,
  publishFiles,
  publishUpdate,
  removeWorkDir,
  republish,
  rollback,
  selfTestGuard,
  kindGuard,
  startSeededServer,
} from "./lib.mjs";

async function updatesList(base) {
  const response = await fetchBounded(
    `${base}/api/apps/${APP_ID}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/updates?limit=100`,
    { headers: { authorization: `Bearer ${API_KEYS.valid}`, "use-cli-auth": "true" } },
  );
  if (response.status !== 200) {
    throw new Error(`updates list -> ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  const body = await response.json();
  return Array.isArray(body) ? body : body.items;
}

// publishUpdate with caller-fixed bundle content, for the
// identical-content race. Same wire sequence as lib.publishUpdate.
async function publishFixed(base, bundleContent, label) {
  const files = publishFiles(bundleContent);
  const auth = { authorization: `Bearer ${API_KEYS.valid}` };
  const grant = await fetchBounded(
    `${base}/${APP_ID}/requestUploadUrl/${BRANCH}?platform=ios&runtimeVersion=${RUNTIME}&commitHash=conformance`,
    {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        files: files.map((file) => ({
          path: file.path,
          hash: file.hash,
          role: file.role,
          ...(file.key ? { key: file.key, ext: file.ext } : {}),
        })),
        message: `conformance publish ${label}`,
      }),
    },
  );
  const grantBody = await grant.text();
  if (grant.status !== 200) return { status: grant.status, stage: "requestUploadUrl", body: grantBody };
  const granted = JSON.parse(grantBody);
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const request of granted.uploadRequests) {
    const file = byPath.get(request.filePath);
    const form = new FormData();
    form.append("file", new Blob([file.content]), request.fileName);
    const url = new URL(request.requestUploadUrl);
    const upload = await fetchBounded(base + url.pathname + url.search, {
      method: "PUT",
      body: form,
      headers: { ...auth, ...request.headers },
    });
    if (upload.status !== 200) {
      return { status: upload.status, stage: "upload", body: await upload.text() };
    }
    await upload.arrayBuffer().catch(() => undefined);
  }
  const mark = await fetchBounded(
    `${base}/${APP_ID}/markUpdateAsUploaded/${BRANCH}?platform=ios&runtimeVersion=${RUNTIME}&updateId=${granted.updateId}`,
    { method: "POST", headers: auth },
  );
  const markBody = await mark.text();
  return {
    status: mark.status,
    stage: "markUpdateAsUploaded",
    body: markBody,
    updateId: granted.updateId,
    updateUUID: mark.status === 200 ? JSON.parse(markBody).updateUUID : null,
  };
}

// The only tolerated 5xx in this harness: the upstream pk_updates
// (23505) update-id collision surfacing through each insert-issuing
// handler's generic 500 body. Matching is deliberately exact --
// status 500 and the full handler text -- so any other server
// error (different body, different stage, different status) fails.
const COLLISION_BODIES = {
  publish: "Internal server error processing payload URLs",
  rollback: "Error creating rollback",
  republish: "An unexpected error occurred during republish",
};

// publishUpdate throws `requestUploadUrl -> <status> <body>`; the
// collision happens at that stage, before any upload grant exists.
function isPublishCollisionError(error) {
  return (
    typeof error === "string" &&
    error.includes(`requestUploadUrl -> 500`) &&
    error.includes(COLLISION_BODIES.publish)
  );
}

function isCollisionStatus(kind, status, body) {
  return status === 500 && typeof body === "string" && body.includes(COLLISION_BODIES[kind]);
}

function settled(results) {
  return results.map((r) =>
    r.status === "fulfilled" ? { ok: true, value: r.value } : { ok: false, error: String(r.reason?.message ?? r.reason) },
  );
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  const goBin = process.env.CONFORMANCE_GO_BIN;
  const tsKind = process.env.CONFORMANCE_RACE_TS_KIND ?? "node";
  const badKind = kindGuard("mixed-race", "CONFORMANCE_RACE_TS_KIND", tsKind, ["node", "bun", "go"]);
  if (badKind !== null) return badKind;
  if (tsKind === "go") {
    const refused = selfTestGuard("mixed-race", "CONFORMANCE_RACE_TS_KIND=go");
    if (refused !== null) return refused;
    console.log("mixed-race: SELF-TEST MODE — Go substituted for TS; control run, not mixed evidence");
  }
  if (!adminURL || !seedBin || !goBin) {
    return notRun(
      "mixed-race",
      "CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN and CONFORMANCE_GO_BIN are required",
    );
  }
  const workDir = makeWorkDir("mixed-race");
  const checker = new Checker("mixed-race go<->ts concurrent");
  let seeded = null;
  let go = null;
  let ts = null;
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "race" });
    go = await startSeededServer({ kind: "go", goBin, seeded, workDir, label: "race-go" });
    ts = await startSeededServer({ kind: tsKind, goBin, seeded, workDir, label: "race-ts" });
    checker.check("both servers ready", go.readyStatus === 200 && ts.readyStatus === 200,
      `go ${go.readyStatus} ts ${ts.readyStatus}`);
    const baseline = await updatesList(ts.base);
    console.log(`  INFO baseline updates: ${baseline.length}`);

    // R1: concurrent distinct publishes.
    const tagged = (kind, promise) =>
      promise.catch((error) => { throw new Error(`${kind}: ${error.message}`); });
    const r1 = settled(await Promise.allSettled([
      ...Array.from({ length: 4 }, (_, i) => tagged("go", publishUpdate(go.base, { label: `race-r1-go-${i}` }))),
      ...Array.from({ length: 4 }, (_, i) => tagged("ts", publishUpdate(ts.base, { label: `race-r1-ts-${i}` }))),
    ]));
    const r1Failures = r1.filter((r) => !r.ok);
    const r1Collisions = r1Failures.filter((r) => isPublishCollisionError(r.error));
    console.log(
      `  INFO R1 tolerated pk_updates collisions: ${r1Collisions.length}/8 (upstream-defect parity)`,
    );
    // Success floor: at most half the raced publishes may collide;
    // below that the run evidences breakage, not the known defect.
    checker.check("R1: concurrent publishes succeed except tolerated pk_updates collisions",
      r1Failures.length === r1Collisions.length && r1.length - r1Failures.length >= 4,
      r1Failures.map((r) => r.error).join("; "));
    const r1Published = r1.filter((r) => r.ok).map((r) => r.value);
    const r1Uuids = new Set(r1Published.map((p) => p.updateUUID));
    checker.check("R1: successful publishes have distinct update UUIDs",
      r1Uuids.size === r1Published.length, `got ${r1Uuids.size} of ${r1Published.length}`);
    const afterR1 = await updatesList(go.base);
    checker.check("R1: updates list grew by exactly the successful publishes, all raced UUIDs present",
      afterR1.length === baseline.length + r1Published.length &&
        r1Published.every((p) => afterR1.some((u) => u.updateUUID === p.updateUUID)),
      `baseline ${baseline.length} now ${afterR1.length} published ${r1Published.length}`);
    // Manifest from a fresh TS process (cache drop) must serve one
    // of the raced updates with that update's own launch hash.
    await ts.stop();
    ts = await startSeededServer({ kind: tsKind, goBin, seeded, workDir, label: "race-ts-2" });
    const manifestR1 = await fetchManifest(ts.base);
    const servedR1 = r1Published.find((p) => p.updateUUID === manifestR1.json?.id);
    checker.check("R1: manifest serves one raced update with matching launch hash",
      Boolean(servedR1) && manifestR1.json?.launchAsset?.hash === servedR1.launchHash,
      `manifest id ${manifestR1.json?.id}`);

    // R2: identical-content publish raced across servers.
    const fixedBundle = Buffer.from("// conformance identical bundle race-r2\n");
    const r2 = settled(await Promise.allSettled([
      publishFixed(go.base, fixedBundle, "race-r2-go"),
      publishFixed(ts.base, fixedBundle, "race-r2-ts"),
    ]));
    const r2Statuses = r2.map((r) => (r.ok ? `${r.value.stage}:${r.value.status}` : `error:${r.error}`));
    console.log(`  INFO R2 identical-content race outcomes: ${r2Statuses.join(", ")}`);
    const r2Collisions = r2.filter(
      (r) => r.ok && r.value.stage === "requestUploadUrl" &&
        isCollisionStatus("publish", r.value.status, r.value.body),
    );
    console.log(
      `  INFO R2 tolerated pk_updates collisions: ${r2Collisions.length}/2 (upstream-defect parity)`,
    );
    checker.check("R2: identical-content race produces no 5xx except tolerated pk_updates collisions",
      r2.every((r) => r.ok && (r.value.status < 500 || r2Collisions.includes(r))),
      r2Statuses.join(", "));
    checker.check("R2: at least one identical publish succeeds",
      r2.some((r) => r.ok && r.value.status === 200), r2Statuses.join(", "));

    // R3: rollback raced against publishes (2 rollbacks + 4 publishes).
    const r3Publishes = [
      ...Array.from({ length: 2 }, (_, i) => publishUpdate(go.base, { label: `race-r3-go-${i}` })),
      ...Array.from({ length: 2 }, (_, i) => publishUpdate(ts.base, { label: `race-r3-ts-${i}` })),
    ];
    const r3 = settled(await Promise.allSettled([
      rollback(go.base),
      rollback(ts.base),
      ...r3Publishes,
    ]));
    const r3Rollbacks = r3.slice(0, 2);
    const r3Published = r3.slice(2).filter((r) => r.ok).map((r) => r.value);
    console.log(
      `  INFO R3 rollback statuses: ${r3Rollbacks.map((r) => (r.ok ? r.value.status : r.error)).join(", ")}; publishes ok: ${r3Published.length}/4`,
    );
    const r3RollbackCollisions = r3Rollbacks.filter(
      (r) => r.ok && isCollisionStatus("rollback", r.value.status, r.value.body),
    );
    const r3PublishFailures = r3.slice(2).filter((r) => !r.ok);
    const r3PublishCollisions = r3PublishFailures.filter((r) => isPublishCollisionError(r.error));
    console.log(
      `  INFO R3 tolerated pk_updates collisions: rollback ${r3RollbackCollisions.length}/2, ` +
        `publish ${r3PublishCollisions.length}/4 (upstream-defect parity)`,
    );
    // Floors from the Go-vs-Go control run (rollback 500, 2/4
    // publishes): at least one rollback and half the publishes must
    // land, and every failure must be the known signature.
    checker.check("R3: rollback/publish race produces no 5xx except tolerated pk_updates collisions",
      r3Rollbacks.every((r) => r.ok && (r.value.status < 500 || r3RollbackCollisions.includes(r))) &&
        r3Rollbacks.some((r) => r.ok && r.value.status < 500) &&
        r3PublishFailures.length === r3PublishCollisions.length &&
        r3Published.length >= 2,
      r3.filter((r) => !r.ok).map((r) => r.error).join("; "));
    await ts.stop();
    ts = await startSeededServer({ kind: tsKind, goBin, seeded, workDir, label: "race-ts-3" });
    const manifestR3 = await fetchManifest(ts.base, {
      currentUpdateId: r3Published[0]?.updateUUID,
    });
    const r3Consistent =
      (manifestR3.partName === "directive" && manifestR3.json?.type === "rollBackToEmbedded") ||
      r3Published.some((p) => p.updateUUID === manifestR3.json?.id) ||
      manifestR3.partName === "directive";
    checker.check("R3: final manifest is directive or a raced update (never torn)",
      r3Consistent && manifestR3.status === 200,
      `part ${manifestR3.partName} id ${manifestR3.json?.id} type ${manifestR3.json?.type}`);

    // Known-good republish restores service after the race.
    const knownGood = r1Published[0];
    const restored = await republish(ts.base, knownGood.updateId);
    checker.check("R3: known-good republish after race -> 200",
      restored.status === 200, `got ${restored.status} ${restored.body.slice(0, 120)}`);
    const manifestRestored = await fetchManifest(ts.base);
    checker.check("R3: manifest serves known-good launch asset after republish",
      manifestRestored.json?.launchAsset?.hash === knownGood.launchHash,
      `hash ${manifestRestored.json?.launchAsset?.hash}`);

    // R4: invalid keys raced against valid publishes.
    const r4 = settled(await Promise.allSettled([
      publishUpdate(go.base, { label: "race-r4-go" }),
      publishUpdate(ts.base, { label: "race-r4-ts" }),
      rollback(go.base, { apiKey: API_KEYS.wrong }),
      rollback(ts.base, { apiKey: API_KEYS.revoked }),
      rollback(go.base, { apiKey: API_KEYS.otherApp }),
      rollback(ts.base, { apiKey: API_KEYS.wrong }),
    ]));
    const r4Valid = r4.slice(0, 2);
    const r4Collisions = r4Valid.filter((r) => !r.ok && isPublishCollisionError(r.error));
    console.log(
      `  INFO R4 tolerated pk_updates collisions: ${r4Collisions.length}/2 (upstream-defect parity)`,
    );
    checker.check("R4: valid publishes succeed under auth race except tolerated pk_updates collisions",
      r4Valid.some((r) => r.ok) &&
        r4Valid.every((r) => r.ok || isPublishCollisionError(r.error)),
      r4Valid.filter((r) => !r.ok).map((r) => r.error).join("; "));
    const r4Invalid = r4.slice(2).map((r) => (r.ok ? r.value.status : 0));
    console.log(`  INFO R4 invalid-key rollback statuses: ${r4Invalid.join(", ")}`);
    checker.check("R4: wrong/revoked/other-app keys never succeed",
      r4Invalid.every((status) => status >= 400 && status < 500),
      `statuses ${r4Invalid.join(", ")}`);

    // R5: same update republished concurrently through both servers.
    const r5Target = r4Valid.find((r) => r.ok).value;
    const r5 = settled(await Promise.allSettled([
      republish(go.base, r5Target.updateId),
      republish(ts.base, r5Target.updateId),
      republish(go.base, r5Target.updateId),
      republish(ts.base, r5Target.updateId),
    ]));
    const r5Kinds = ["go", "ts", "go", "ts"];
    const r5Statuses = r5.map((r, i) =>
      r.ok ? `${r5Kinds[i]}:${r.value.status}${r.value.status >= 500 ? " " + r.value.body.slice(0, 160) : ""}` : `${r5Kinds[i]}:${r.error}`);
    console.log(`  INFO R5 concurrent republish statuses: ${r5Statuses.join(", ")}`);
    const r5Collisions = r5.filter(
      (r) => r.ok && isCollisionStatus("republish", r.value.status, r.value.body),
    );
    console.log(
      `  INFO R5 tolerated pk_updates collisions: ${r5Collisions.length}/4 (upstream-defect parity)`,
    );
    checker.check("R5: concurrent republish produces no 5xx except tolerated pk_updates collisions",
      r5.every((r) => r.ok && (r.value.status < 500 || r5Collisions.includes(r))) &&
        r5.filter((r) => r.ok && r.value.status === 200).length >= 2,
      r5Statuses.join(", "));
    await ts.stop();
    ts = await startSeededServer({ kind: tsKind, goBin, seeded, workDir, label: "race-ts-4" });
    const manifestR5 = await fetchManifest(ts.base);
    checker.check("R5: manifest serves the republished launch asset",
      manifestR5.json?.launchAsset?.hash === r5Target.launchHash,
      `hash ${manifestR5.json?.launchAsset?.hash} expected ${r5Target.launchHash}`);

    const finalList = await updatesList(ts.base);
    // Rollback rows carry the sentinel updateUUID "Rollback to
    // embedded" (eoas filters on it); they are not torn duplicates.
    const realUpdates = finalList.filter((u) => u.updateUUID !== "Rollback to embedded");
    const finalUuids = new Set(realUpdates.map((u) => u.updateUUID));
    checker.check("final: updates list UUIDs are unique (no torn duplicates)",
      finalUuids.size === realUpdates.length,
      `${realUpdates.length} update rows, ${finalUuids.size} distinct, ${finalList.length - realUpdates.length} rollback rows`);
    console.log(`  INFO final updates: ${finalList.length} (baseline ${baseline.length})`);
  } catch (error) {
    checker.check("mixed-race completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await ts?.stop();
    await go?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
    if (process.env.CONFORMANCE_KEEP_WORKDIR) console.log(`  INFO workdir kept: ${workDir}`);
    else removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
