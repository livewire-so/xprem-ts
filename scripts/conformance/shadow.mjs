// Shadow read parallel, local form (stage6.md gate 14).
//
// Go primary and TS shadow run against the same seeded database and
// bucket. Identical read requests go to both; responses are compared
// part by part (multipart framing parsed strictly, signed/hashed
// bytes compared exactly -- RSA PKCS#1 v1.5 is deterministic, so a
// signature diff is a defect, not noise). Shadow responses are never
// served to a client; this harness only diffs them.
//
// What local shadow cannot prove: production-shaped data volume and
// topology, CDN/proxy in path, shared-cache namespace isolation
// (here each process has CACHE_MODE=local, so namespaces are
// process-private by construction), and device verification. Those
// stay release-gate items (stage6-hosting.md section 6).
//
// One behaviour is measured rather than assumed: after a publish
// through the primary, the shadow's local manifest cache may serve
// the previous envelope until its TTL expires. The harness polls the
// shadow until it converges and reports the lag; a deployment that
// needs instant cross-process invalidation runs shared Redis
// (redis.ts proves that client).
//
// Requires CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN,
// CONFORMANCE_GO_BIN (prebuilt oracle; never built here).

import { createHash } from "node:crypto";
import { parseMultipartStrict } from "../judge/blackbox.mjs";
import {
  API_KEYS,
  APP_ID,
  BRANCH,
  CHANNEL,
  Checker,
  EMBEDDED_UPDATE_UUID,
  RUNTIME,
  createSeeded,
  dropSeeded,
  makeWorkDir,
  notRun,
  parseArgs,
  publishUpdate,
  removeWorkDir,
  rollback,
  startSeededServer,
} from "./lib.mjs";

function manifestHeaders(extra = {}) {
  return {
    "expo-app-id": APP_ID,
    "expo-channel-name": CHANNEL,
    "expo-platform": "ios",
    "expo-protocol-version": "1",
    "expo-runtime-version": RUNTIME,
    "expo-embedded-update-id": EMBEDDED_UPDATE_UUID,
    "expo-current-update-id": EMBEDDED_UPDATE_UUID,
    ...extra,
  };
}

async function raw(base, path, { headers = {}, method = "GET" } = {}) {
  const response = await fetch(base + path, {
    method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, bytes };
}

// Normalize a manifest response for comparison: status plus the
// ordered multipart parts (name, part headers minus boundary noise,
// body bytes). Asset URLs inside the manifest JSON are minted under
// the fixed BASE_URL both servers share, so bodies are comparable
// byte for byte.
function normalizeManifest(result) {
  const { parts, errors } = parseMultipartStrict(
    result.bytes,
    result.headers.get("content-type") ?? "",
  );
  if (!parts) return { status: result.status, framingErrors: errors, parts: null };
  return {
    status: result.status,
    framingErrors: errors,
    parts: parts.map((part) => ({
      name: part.name,
      headers: Object.fromEntries(
        Object.entries(part.headers ?? {})
          .map(([k, v]) => [k.toLowerCase(), String(v).trim()])
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
      bodySha256: createHash("sha256").update(part.body).digest("hex"),
      body: part.body,
    })),
  };
}

function diffManifests(a, b) {
  const diffs = [];
  if (a.status !== b.status) diffs.push(`status ${a.status} vs ${b.status}`);
  if (!a.parts || !b.parts) {
    if (Boolean(a.parts) !== Boolean(b.parts)) diffs.push("one side unparseable");
    return diffs;
  }
  if (a.parts.length !== b.parts.length) {
    diffs.push(`part count ${a.parts.length} vs ${b.parts.length}`);
    return diffs;
  }
  for (let i = 0; i < a.parts.length; i++) {
    const pa = a.parts[i];
    const pb = b.parts[i];
    if (pa.name !== pb.name) diffs.push(`part ${i} name ${pa.name} vs ${pb.name}`);
    if (pa.bodySha256 !== pb.bodySha256) {
      diffs.push(
        `part ${i} (${pa.name}) body sha256 ${pa.bodySha256.slice(0, 12)} vs ${pb.bodySha256.slice(0, 12)}`,
      );
    }
    const ha = JSON.stringify(pa.headers);
    const hb = JSON.stringify(pb.headers);
    if (ha !== hb) diffs.push(`part ${i} (${pa.name}) headers ${ha} vs ${hb}`);
  }
  return diffs;
}

async function compareManifest(checker, label, go, ts, headers) {
  const [goResult, tsResult] = await Promise.all([
    raw(go.base, "/manifest", { headers }),
    raw(ts.base, "/manifest", { headers }),
  ]);
  const diffs = diffManifests(normalizeManifest(goResult), normalizeManifest(tsResult));
  checker.check(`shadow manifest identical: ${label}`, diffs.length === 0, diffs.join("; "));
  return normalizeManifest(tsResult);
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  const goBin = process.env.CONFORMANCE_GO_BIN;
  if (!adminURL || !seedBin || !goBin) {
    return notRun(
      "shadow",
      "CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN and CONFORMANCE_GO_BIN are required",
    );
  }
  const workDir = makeWorkDir("shadow");
  const checker = new Checker("shadow go-primary/ts-shadow");
  let seeded = null;
  let go = null;
  let ts = null;
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "shadow" });
    go = await startSeededServer({ kind: "go", goBin, seeded, workDir, label: "shadow-go" });
    ts = await startSeededServer({ kind: "node", goBin, seeded, workDir, label: "shadow-ts" });
    checker.check("both servers ready", go.readyStatus === 200 && ts.readyStatus === 200,
      `go ${go.readyStatus} ts ${ts.readyStatus}`);

    // Dataset: seeded update plus one publish through each server, so
    // the shadow reads rows written by both implementations.
    const v2 = await publishUpdate(go.base, { label: "shadow-v2-go" });
    const v3 = await publishUpdate(ts.base, { label: "shadow-v3-ts" });

    // Restart both to drop local manifest caches: the comparison
    // below is then about response construction, not cache age.
    // Cache-age behaviour is measured separately at the end.
    await ts.stop();
    await go.stop();
    go = await startSeededServer({ kind: "go", goBin, seeded, workDir, label: "shadow-go-2" });
    ts = await startSeededServer({ kind: "node", goBin, seeded, workDir, label: "shadow-ts-2" });
    checker.check("both servers ready after restart",
      go.readyStatus === 200 && ts.readyStatus === 200,
      `go ${go.readyStatus} ts ${ts.readyStatus}`);

    await compareManifest(checker, "ios unsigned, outdated client", go, ts, manifestHeaders());
    await compareManifest(checker, "ios signed (expect-signature)", go, ts,
      manifestHeaders({ "expo-expect-signature": 'sig, keyid="main", alg="rsa-v1_5-sha256"' }));
    await compareManifest(checker, "ios signed, secondary keyid", go, ts,
      manifestHeaders({ "expo-expect-signature": 'sig, keyid="secondary", alg="rsa-v1_5-sha256"' }));
    await compareManifest(checker, "ios up-to-date client (noUpdateAvailable)", go, ts,
      manifestHeaders({ "expo-current-update-id": v3.updateUUID }));
    await compareManifest(checker, "android unsigned", go, ts,
      manifestHeaders({ "expo-platform": "android" }));
    await compareManifest(checker, "unknown runtime version", go, ts,
      manifestHeaders({ "expo-runtime-version": "9.9.9" }));
    await compareManifest(checker, "unknown channel", go, ts,
      manifestHeaders({ "expo-channel-name": "no-such-channel" }));
    await compareManifest(checker, "fixed device id (rollout bucketing input)", go, ts,
      manifestHeaders({ "eas-client-id": "00000000-0000-4000-8000-0000000000aa" }));

    // branch_lists read path.
    const [blGo, blTs] = await Promise.all([
      raw(go.base, "/branch_lists", { headers: manifestHeaders() }),
      raw(ts.base, "/branch_lists", { headers: manifestHeaders() }),
    ]);
    checker.check("shadow branch_lists identical",
      blGo.status === blTs.status && blGo.bytes.equals(blTs.bytes),
      `status ${blGo.status}/${blTs.status} bytes ${blGo.bytes.length}/${blTs.bytes.length}`);

    // Asset bytes for the current launch asset, fetched from each
    // server's own /assets route (origin rewritten to the socket).
    const manifest = await compareManifest(checker, "ios unsigned (asset source)", go, ts, manifestHeaders());
    const manifestJson = JSON.parse(manifest.parts[0].body.toString("utf8"));
    const assetUrl = new URL(manifestJson.launchAsset.url);
    const assetPath = assetUrl.pathname + assetUrl.search;
    const assetHeaders = { "expo-app-id": APP_ID };
    const [assetGo, assetTs] = await Promise.all([
      raw(go.base, assetPath, { headers: assetHeaders }),
      raw(ts.base, assetPath, { headers: assetHeaders }),
    ]);
    checker.check("shadow launch asset bytes identical",
      assetGo.status === 200 && assetTs.status === 200 && assetGo.bytes.equals(assetTs.bytes),
      `status ${assetGo.status}/${assetTs.status} bytes ${assetGo.bytes.length}/${assetTs.bytes.length} path ${assetPath} body ${assetTs.bytes.toString("utf8").slice(0, 120)}`);

    // CLI read models with the API key.
    for (const [label, path] of [
      ["runtimeVersions", `/api/apps/${APP_ID}/branch/${BRANCH}/runtimeVersions`],
      ["updates list", `/api/apps/${APP_ID}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/updates?limit=20`],
      ["publish-groups", `/api/apps/${APP_ID}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/publish-groups?limit=20`],
    ]) {
      const headers = { authorization: `Bearer ${API_KEYS.valid}`, "use-cli-auth": "true" };
      const [a, b] = await Promise.all([
        raw(go.base, path, { headers }),
        raw(ts.base, path, { headers }),
      ]);
      checker.check(`shadow ${label}: status identical`, a.status === b.status,
        `go ${a.status} ts ${b.status}`);
      if (a.status === 200 && b.status === 200) {
        // JSON key order is not part of the contract; compare parsed.
        const ja = JSON.parse(a.bytes.toString("utf8"));
        const jb = JSON.parse(b.bytes.toString("utf8"));
        checker.check(`shadow ${label}: JSON identical`,
          JSON.stringify(ja) === JSON.stringify(jb),
          JSON.stringify(ja) === JSON.stringify(jb) ? "" : "parsed JSON differs");
      }
    }

    // Rollback through the primary, then the directive comparison.
    // The shadow may hold a cached envelope; poll for convergence
    // and report the lag instead of hiding it.
    const rolled = await rollback(go.base);
    checker.check("primary rollback -> 200", rolled.status === 200, `got ${rolled.status}`);
    const directiveHeaders = manifestHeaders({ "expo-current-update-id": v3.updateUUID });
    const goDirective = normalizeManifest(await raw(go.base, "/manifest", { headers: directiveHeaders }));
    const started = Date.now();
    let lagMs = null;
    let lastDiffs = [];
    while (Date.now() - started < 120_000) {
      const tsDirective = normalizeManifest(await raw(ts.base, "/manifest", { headers: directiveHeaders }));
      lastDiffs = diffManifests(goDirective, tsDirective);
      if (lastDiffs.length === 0) {
        lagMs = Date.now() - started;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    checker.check("shadow converges to rollback directive byte-identically",
      lagMs !== null,
      lagMs !== null
        ? `converged after ${lagMs}ms (local-cache TTL lag, primary publish path)`
        : `no convergence in 120s; last diffs: ${lastDiffs.join("; ")}`);
    console.log(`  INFO shadow convergence lag after primary rollback: ${lagMs}ms`);
    void v2;
  } catch (error) {
    checker.check("shadow completed without harness error", false,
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
