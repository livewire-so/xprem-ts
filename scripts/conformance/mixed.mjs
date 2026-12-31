// Go <-> TS mixed operation on one Postgres database and bucket.
//
// The cutover question this answers: can the Go server and the TS
// server share one database/bucket (same schema, no migration, no
// restore), publish and roll back through each other, and can the
// deployment return to Go alone -- reading data the TS server wrote --
// without restoring a backup?
//
// Phases (one owned seeded database + bucket throughout; nothing is
// ever restored or re-seeded between phases):
//   A  Go alone: publish v2 through Go, manifest serves v2.
//   B  Go + TS concurrently on the same DB/bucket: both healthy,
//      TS manifest serves the Go-published v2, publish v3 through
//      TS, TS manifest serves v3, rollback through TS, TS manifest
//      is the directive.
//   C  TS stopped, Go restarted alone (process restart only, to drop
//      its in-process cache; the database and bucket are untouched):
//      Go manifest is the TS-written rollback directive, republish
//      v3 through Go, Go manifest serves v3's launch asset, publish
//      v4 through Go, manifest serves v4.
//
// Cache note: both servers run CACHE_MODE=local, so a manifest
// envelope cached by one process is not invalidated by the other's
// publish. Phase B therefore never asserts Go's manifest after a TS
// publish while Go has been running since before it, and phase C
// restarts Go before asserting. A real mixed deployment that needs
// cross-process invalidation runs the shared Redis cache (proven
// separately by redis.ts); this harness proves DB/bucket interop,
// which is the part that cannot be fixed by configuration.
//
// Periodic jobs are not judged here: during mixed operation periodic
// firing is owned by one side only (D-10, internal/jobs/client.ts),
// and TS periodic single-fire has its own harness (periodic.ts).
//
// Requires:
//   CONFORMANCE_PG_ADMIN_URL  maintenance-database URL
//   CONFORMANCE_SEED_BIN      prebuilt scripts/judge/seed binary
//   CONFORMANCE_GO_BIN        prebuilt Go reference server binary
//                             (CI builds it from the pinned upstream
//                             in a separate job, as in judge.yml;
//                             this harness never builds server source)
// Optional: CONFORMANCE_TS_RUNTIME=node|bun (default node).
// CONFORMANCE_MIXED_TS_KIND=go substitutes a second Go process for
// the TS side: harness self-validation only (the judge's Go-vs-Go
// precedent), proving phases B/C logic before the TS composition
// root exists. CI never sets it; a pass with it set is not mixed
// operation evidence and the harness says so in its output.

import {
  Checker,
  createSeeded,
  dropSeeded,
  fetchManifest,
  kindGuard,
  makeWorkDir,
  notRun,
  parseArgs,
  publishUpdate,
  removeWorkDir,
  republish,
  rollback,
  selfTestGuard,
  startSeededServer,
} from "./lib.mjs";

async function expectReady(checker, server, label) {
  const ok = server.readyStatus === 200;
  return checker.check(`${label}: /ready reached 200`, ok,
    ok ? "" : `last /ready ${server.readyStatus}; log tail:\n${server.logTail()}`);
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  const goBin = process.env.CONFORMANCE_GO_BIN;
  const tsRuntime = process.env.CONFORMANCE_TS_RUNTIME ?? "node";
  const tsKind = process.env.CONFORMANCE_MIXED_TS_KIND ?? tsRuntime;
  const badRuntime = kindGuard(
    "mixed",
    "CONFORMANCE_TS_RUNTIME",
    tsRuntime,
    ["node", "bun"],
  );
  if (badRuntime !== null) return badRuntime;
  const badKind = kindGuard(
    "mixed",
    "CONFORMANCE_MIXED_TS_KIND",
    tsKind,
    ["node", "bun", "go"],
  );
  if (badKind !== null) return badKind;
  if (tsKind === "go") {
    const refused = selfTestGuard("mixed", "CONFORMANCE_MIXED_TS_KIND=go");
    if (refused !== null) return refused;
    console.log("mixed: SELF-TEST MODE — Go substituted for TS; not mixed-operation evidence");
  }
  if (!adminURL || !seedBin || !goBin) {
    return notRun(
      "mixed",
      "CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN and CONFORMANCE_GO_BIN are required",
    );
  }

  const workDir = makeWorkDir("mixed");
  const checker = new Checker("mixed go<->ts");
  let seeded = null;
  let go = null;
  let ts = null;
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "mixed" });

    // Phase A: Go alone.
    go = await startSeededServer({
      kind: "go", goBin, seeded, workDir, label: "mixed-go-a",
    });
    if (!(await expectReady(checker, go, "phase A go"))) return checker.finish();
    const v2 = await publishUpdate(go.base, { label: "mixed-v2-go" });
    const manifestA = await fetchManifest(go.base);
    checker.check("phase A: Go manifest serves the Go-published update",
      manifestA.json?.id === v2.updateUUID &&
        manifestA.json?.launchAsset?.hash === v2.launchHash,
      `id ${manifestA.json?.id} expected ${v2.updateUUID}`);

    // Phase B: TS joins the same database/bucket while Go keeps
    // running.
    ts = await startSeededServer({
      kind: tsKind, goBin, seeded, workDir, label: "mixed-ts-b",
    });
    if (!(await expectReady(checker, ts, "phase B ts"))) return checker.finish();
    const goHealth = await fetch(go.base + "/ready").then((r) => r.status);
    checker.check("phase B: Go still ready alongside TS", goHealth === 200,
      `got ${goHealth}`);
    const manifestB0 = await fetchManifest(ts.base);
    checker.check("phase B: TS manifest serves the Go-published update (shared DB/bucket)",
      manifestB0.json?.id === v2.updateUUID &&
        manifestB0.json?.launchAsset?.hash === v2.launchHash,
      `id ${manifestB0.json?.id} expected ${v2.updateUUID}`);

    const v3 = await publishUpdate(ts.base, { label: "mixed-v3-ts" });
    const manifestB1 = await fetchManifest(ts.base);
    checker.check("phase B: TS manifest serves the TS-published update",
      manifestB1.json?.id === v3.updateUUID &&
        manifestB1.json?.launchAsset?.hash === v3.launchHash,
      `id ${manifestB1.json?.id} expected ${v3.updateUUID}`);

    const rolled = await rollback(ts.base);
    checker.check("phase B: rollback through TS -> 200", rolled.status === 200,
      `got ${rolled.status} ${rolled.body.slice(0, 120)}`);
    const manifestB2 = await fetchManifest(ts.base, { currentUpdateId: v3.updateUUID });
    checker.check("phase B: TS manifest is the rollback directive",
      manifestB2.partName === "directive" &&
        manifestB2.json?.type === "rollBackToEmbedded",
      `part ${manifestB2.partName} type ${manifestB2.json?.type}`);

    // Phase C: return to Go alone, no restore. TS stops; Go
    // restarts (cache drop only) against the same DB/bucket.
    await ts.stop();
    ts = null;
    await go.stop();
    go = await startSeededServer({
      kind: "go", goBin, seeded, workDir, label: "mixed-go-c",
    });
    if (!(await expectReady(checker, go, "phase C go"))) return checker.finish();
    const manifestC0 = await fetchManifest(go.base, { currentUpdateId: v3.updateUUID });
    checker.check(
      "phase C: Go reads the TS-written rollback directive without restore",
      manifestC0.partName === "directive" &&
        manifestC0.json?.type === "rollBackToEmbedded" &&
        manifestC0.json?.parameters?.commitTime ===
          manifestB2.json?.parameters?.commitTime,
      `part ${manifestC0.partName} type ${manifestC0.json?.type} commitTime ${manifestC0.json?.parameters?.commitTime} vs ${manifestB2.json?.parameters?.commitTime}`,
    );

    const republished = await republish(go.base, v3.updateId);
    checker.check("phase C: Go republishes the TS-created update -> 200",
      republished.status === 200,
      `got ${republished.status} ${republished.body.slice(0, 120)}`);
    const manifestC1 = await fetchManifest(go.base);
    checker.check(
      "phase C: Go manifest serves the TS-created launch asset after republish",
      manifestC1.partName === "manifest" &&
        manifestC1.json?.launchAsset?.hash === v3.launchHash &&
        manifestC1.json?.launchAsset?.key === v3.launchKey,
      `id ${manifestC1.json?.id} launchHash ${manifestC1.json?.launchAsset?.hash}`,
    );

    const v4 = await publishUpdate(go.base, { label: "mixed-v4-go" });
    const manifestC2 = await fetchManifest(go.base);
    checker.check("phase C: Go publish still works after the round trip",
      manifestC2.json?.id === v4.updateUUID,
      `id ${manifestC2.json?.id} expected ${v4.updateUUID}`);
  } catch (error) {
    checker.check("mixed completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await ts?.stop();
    await go?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
