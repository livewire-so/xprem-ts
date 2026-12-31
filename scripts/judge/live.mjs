// Live judge: stage-1 remaining gates 1 and 2 (unauthorized-publish
// sequence) against real Go servers.
//
// Gate 1 (seeded Go-vs-Go black-box): two independently seeded databases
// and bucket directories (scripts/judge/seed, fixture signing keys
// main+secondary, fixed object timestamps, fixed public BASE_URL, isolated
// per-process caches), two server processes, the frozen blackbox sequence
// with its absolute protocol/invariant assertions. The whole cycle runs
// twice from fresh state and the results must be identical per case
// (verdict, HTTP status, boundary-normalized body digest per side).
//
// Gate 2 sequence 3 (unauthorized publish, zero side effects): against one
// seeded server, snapshot every DB table and every bucket object, fire
// publish attempts with no/wrong/revoked/cross-app credentials at every
// publish route, snapshot again and require zero differences. An
// authorized publish then proves the snapshot can see changes (negative
// control), and mutated black-box expectations prove the runner goes red
// (negative control). Sequences 1-2 live in scripts/judge/stateful.
//
// Usage:
//   JUDGE_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/judge_admin \
//     node scripts/judge/live.mjs [--gate1] [--seq3]
//   JUDGE_SERVER_BIN=/path/api JUDGE_SEED_BIN=/path/seed node scripts/judge/live.mjs
//
// Without prebuilt binaries it builds ./cmd/api and ./scripts/judge/seed
// with the Go toolchain on PATH (or $JUDGE_GO). Exit codes: 0 pass,
// 1 failures, 2 NOT RUN (missing configuration; never a pass).

import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { loadCases, runBlackbox } from "./blackbox.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Must match scripts/judge/livekit/livekit.go (seed identity + test keys).
const APP_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_APP_ID = "00000000-0000-4000-8000-000000000002";
const SEEDED_IOS_UPDATE_ID = "17672256000001";
const API_KEYS = {
  valid: "eoo_" + "1".repeat(64),
  revoked: "eoo_" + "2".repeat(64),
  otherApp: "eoo_" + "3".repeat(64),
  wrong: "eoo_" + "9".repeat(64),
};
// Shared test-only server environment. BASE_URL is the fixed public URL
// both sides serve asset links under; it intentionally does not resolve,
// which also proves nothing in the sequence depends on reaching it.
const SERVER_ENV = {
  BASE_URL: "http://judge.invalid:3000",
  JWT_SECRET: "judge-jwt-secret-test-only",
  DB_KEYS_MASTER_KEY_B64: "anVkZ2UtbWFzdGVyLWtleS0zMi1ieXRlcy10ZXN0ISE=",
  ADMIN_EMAIL: "judge-admin@example.com",
  ADMIN_PASSWORD: "Judge-Admin-Password-1!",
  STORAGE_MODE: "local",
  BIND_TO_ADDRESS: "127.0.0.1",
  DISABLE_TELEMETRY: "true",
  DISABLE_DEVICE_TELEMETRY: "true",
  SKIP_LEGACY_APP_ID_FALLBACK: "true",
  DB_MAX_CONNS: "10",
  DB_MIN_CONNS: "1",
};

const failures = [];
function check(label, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
  if (!ok) failures.push(label + (detail ? ": " + detail : ""));
  return ok;
}

function execFileP(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: repoRoot, maxBuffer: 64 << 20, ...options },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
        } else resolve({ stdout, stderr });
      });
  });
}

async function seedTool(seedBin, args) {
  const { stdout } = await execFileP(seedBin, args, {
    env: { ...process.env, ...SERVER_ENV },
  });
  return JSON.parse(stdout);
}

function dbURL(adminURL, name) {
  const url = new URL(adminURL);
  url.pathname = "/" + name;
  return url.toString();
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startServer(serverBin, { port, databaseURL, bucketDir, workDir, label }) {
  const env = { ...process.env, ...SERVER_ENV };
  // Nothing inherited may leak a second configuration into the judge:
  // no legacy app fallback, no shared cache, no telemetry backend.
  for (const key of Object.keys(env)) {
    if (/^(EXPO_|REDIS_|CLICKHOUSE_|PROMETHEUS_|AWS_|GCS_|AZURE_|S3_|CDN_|CLOUDFRONT_)/.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    PORT: String(port),
    DB_URL: databaseURL,
    LOCAL_BUCKET_BASE_PATH: bucketDir,
  });
  const logPath = join(workDir, `server-${label}.log`);
  const logStream = createWriteStream(logPath);
  const proc = spawn(serverBin, [], { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.pipe(logStream);
  proc.stderr.pipe(logStream);
  let exited = null;
  proc.once("exit", (code, signal) => { exited = { code, signal }; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`server ${label} exited during boot (${JSON.stringify(exited)}); log tail:\n${tail(logPath)}`);
    }
    try {
      const response = await fetch(base + "/ready", { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) {
        return { proc, base, logPath, label };
      }
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  proc.kill("SIGKILL");
  throw new Error(`server ${label} did not become ready in 90s; log tail:\n${tail(logPath)}`);
}

function tail(path, lines = 40) {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "<no log>";
  }
}

async function stopServer(server) {
  if (!server || server.proc.exitCode !== null) return;
  server.proc.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => server.proc.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  if (server.proc.exitCode === null) server.proc.kill("SIGKILL");
}

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

// Row/object-level diff between two snapshots from the seed tool. Returns
// one string per changed table/object; empty means identical.
function diffSnapshots(before, after, kind) {
  const diffs = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...keys].sort()) {
    if (canonical(before[key]) !== canonical(after[key])) {
      const count = (v) => Array.isArray(v) ? `${v.length} rows` : v ? "present" : "absent";
      diffs.push(`${kind} ${key}: ${count(before[key])} -> ${count(after[key])}`);
    }
  }
  return diffs;
}

function keyRegistry() {
  const fixture = JSON.parse(readFileSync(
    join(repoRoot, "scripts/judge/fixtures/signing.json"), "utf8"));
  return fixture.keys.map((key) => ({
    appId: APP_ID, keyid: key.keyId, publicKeyPem: key.publicSpkiPem,
  }));
}

// One full gate-1 cycle: fresh DBs + buckets, seed both sides, prove the
// seeds themselves match (normalized DB rows, exact bucket objects), boot
// both servers, run the frozen sequence. Returns the per-case result
// fingerprint for the run-over-run identity comparison.
async function gate1Cycle(ctx, runIndex, { negativeControls = false } = {}) {
  const suffix = `${process.pid}_${runIndex}`;
  const sides = ["a", "b"].map((side) => ({
    side,
    dbName: `judge_${side}_${suffix}`,
    bucketDir: join(ctx.workDir, `run${runIndex}-${side}-bucket`),
  }));
  const servers = [];
  try {
    for (const side of sides) {
      await seedTool(ctx.seedBin, ["ensure-db", "--admin-url", ctx.adminURL, "--name", side.dbName]);
      side.dbURL = dbURL(ctx.adminURL, side.dbName);
      side.summary = await seedTool(ctx.seedBin,
        ["seed", "--db-url", side.dbURL, "--bucket", side.bucketDir]);
    }
    check(`gate1 run${runIndex}: seed summaries identical`,
      canonical(sides[0].summary) === canonical(sides[1].summary),
      JSON.stringify(sides[0].summary));
    const [dbA, dbB] = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-db", "--db-url", side.dbURL, "--normalize-seed"])));
    const dbDiffs = diffSnapshots(dbA, dbB, "table");
    check(`gate1 run${runIndex}: seeded DB rows identical (normalized)`,
      dbDiffs.length === 0, dbDiffs.join("; "));
    const [bucketA, bucketB] = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", side.bucketDir])));
    const bucketDiffs = diffSnapshots(bucketA, bucketB, "object");
    check(`gate1 run${runIndex}: seeded bucket objects identical`,
      bucketDiffs.length === 0,
      `${Object.keys(bucketA).length} objects` + (bucketDiffs.length ? "; " + bucketDiffs.join("; ") : ""));

    for (const side of sides) {
      const port = await freePort();
      servers.push(await startServer(ctx.serverBin, {
        port, databaseURL: side.dbURL, bucketDir: side.bucketDir,
        workDir: ctx.workDir, label: `run${runIndex}${side.side}`,
      }));
    }
    const cases = loadCases();
    const outcome = await runBlackbox({
      aUrl: servers[0].base, bUrl: servers[1].base,
      cases, keyRegistry: keyRegistry(),
    });
    for (const result of outcome.results) {
      if (result.status !== "pass") {
        console.log(`    ${result.id}: ${result.status} HTTP=${JSON.stringify(result.httpStatus)}`);
        for (const diff of result.diffs ?? []) {
          console.log(`      [${diff.category}] ${diff.message}`);
        }
      }
    }
    check(`gate1 run${runIndex}: Go-vs-Go blackbox ${outcome.summary?.pass}/${outcome.summary?.total}`,
      outcome.status === "pass",
      outcome.status === "pass" ? "" : JSON.stringify(outcome.summary ?? outcome.reason));

    if (negativeControls) {
      await blackboxNegativeControls(servers, cases);
    }
    return outcome.results.map((result) => ({
      id: result.id, status: result.status,
      httpStatus: result.httpStatus, bodySha256: result.bodySha256,
    }));
  } finally {
    for (const server of servers) await stopServer(server);
    for (const side of sides) {
      await seedTool(ctx.seedBin, ["drop-db", "--admin-url", ctx.adminURL, "--name", side.dbName])
        .catch((error) => console.log(`  cleanup: drop ${side.dbName} failed: ${error.message}`));
    }
  }
}

// Negative controls for the black-box layer: intentionally broken
// expectations and a swapped key registry must turn the runner red in the
// right category. A judge that cannot go red proves nothing.
async function blackboxNegativeControls(servers, cases) {
  const mutated = structuredClone(cases.filter((c) =>
    ["hc", "manifest-v1-ios", "manifest-v1-expect-signature"].includes(c.id)));
  mutated[0].expectStatus = 201;
  mutated[0].expect.status = 201;
  mutated[1].expect.headers["cache-control"] = "public, max-age=3600";
  const outcome = await runBlackbox({
    aUrl: servers[0].base, bUrl: servers[1].base, cases: mutated,
    keyRegistry: keyRegistry(), requireCompleteCases: false,
  });
  check("negative control: broken absolute expectations go red (protocol)",
    outcome.status === "diff" && outcome.summary.diffCounts.protocol > 0,
    JSON.stringify(outcome.summary));

  const swapped = keyRegistry().map((entry) => ({
    ...entry, keyid: entry.keyid === "main" ? "secondary" : "main",
  }));
  const signedOnly = cases.filter((c) => c.id === "manifest-v1-expect-signature");
  const swappedOutcome = await runBlackbox({
    aUrl: servers[0].base, bUrl: servers[1].base, cases: signedOnly,
    keyRegistry: swapped, requireCompleteCases: false,
  });
  check("negative control: swapped signing keys go red (invariant)",
    swappedOutcome.status === "diff" && swappedOutcome.summary.diffCounts.invariant > 0,
    JSON.stringify(swappedOutcome.summary));
}

// ---------------------------------------------------------------------------
// Gate 2 sequence 3: unauthorized publish leaves zero side effects.

function blobHash(content) {
  return createHash("sha256").update(content).digest("base64url");
}
function manifestKey(content) {
  return createHash("md5").update(content).digest("hex");
}

// The file list a CLI publish of new iOS content would announce.
function publishFiles(bundleContent) {
  const assetContent = Buffer.from("judge-asset-png-bytes\x89PNG\r\n", "latin1");
  const metadata = Buffer.from(JSON.stringify({
    version: 0, bundler: "metro",
    fileMetadata: {
      ios: {
        bundle: `bundles/ios-${manifestKey(bundleContent)}.js`,
        assets: [{ path: `assets/${manifestKey(assetContent)}`, ext: "png" }],
      },
      android: { bundle: "", assets: [] },
    },
  }));
  const expoConfig = Buffer.from(JSON.stringify({
    name: "judge-app", slug: "judge-app", version: "1.0.0", runtimeVersion: "1.0.0",
  }));
  const files = [
    { path: `bundles/ios-${manifestKey(bundleContent)}.js`, content: bundleContent, role: "launch", ext: "js" },
    { path: `assets/${manifestKey(assetContent)}`, content: assetContent, role: "asset", ext: "png" },
    { path: "metadata.json", content: metadata, role: "config" },
    { path: "expoConfig.json", content: expoConfig, role: "config" },
  ];
  return files.map((file) => ({
    ...file,
    hash: blobHash(file.content),
    key: file.role === "config" ? undefined : manifestKey(file.content),
  }));
}

function requestUploadBody(files) {
  return {
    files: files.map((file) => ({
      path: file.path, hash: file.hash, role: file.role,
      ...(file.key ? { key: file.key, ext: file.ext } : {}),
    })),
    message: "judge live publish",
  };
}

async function publishAttempt(base, { appId = APP_ID, apiKey = null, files }) {
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const response = await fetch(
    `${base}/${appId}/requestUploadUrl/main?platform=ios&runtimeVersion=1.0.0&commitHash=judgelive`,
    { method: "POST", headers, body: JSON.stringify(requestUploadBody(files)) });
  return { status: response.status, body: await response.text() };
}

async function seq3(ctx) {
  const dbName = `judge_seq3_${process.pid}`;
  const bucketDir = join(ctx.workDir, "seq3-bucket");
  let server = null;
  try {
    await seedTool(ctx.seedBin, ["ensure-db", "--admin-url", ctx.adminURL, "--name", dbName]);
    const databaseURL = dbURL(ctx.adminURL, dbName);
    await seedTool(ctx.seedBin, ["seed", "--db-url", databaseURL, "--bucket", bucketDir]);
    server = await startServer(ctx.serverBin, {
      port: await freePort(), databaseURL, bucketDir,
      workDir: ctx.workDir, label: "seq3",
    });
    const snapshot = async () => ({
      db: await seedTool(ctx.seedBin, ["snapshot-db", "--db-url", databaseURL]),
      bucket: await seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", bucketDir]),
    });
    const diffAll = (before, after) => [
      ...diffSnapshots(before.db, after.db, "table"),
      ...diffSnapshots(before.bucket, after.bucket, "object"),
    ];

    const files = publishFiles(Buffer.from("// judge unauthorized bundle\n"));
    const before = await snapshot();
    const attempts = [
      ["requestUploadUrl, no credential", () => publishAttempt(server.base, { files })],
      ["requestUploadUrl, wrong key", () => publishAttempt(server.base, { apiKey: API_KEYS.wrong, files })],
      ["requestUploadUrl, revoked key", () => publishAttempt(server.base, { apiKey: API_KEYS.revoked, files })],
      ["requestUploadUrl, other app's key", () => publishAttempt(server.base, { apiKey: API_KEYS.otherApp, files })],
      ["requestUploadUrl, valid key on other app path",
        () => publishAttempt(server.base, { appId: OTHER_APP_ID, apiKey: API_KEYS.valid, files })],
      ["markUpdateAsUploaded, no credential", async () => {
        const r = await fetch(`${server.base}/${APP_ID}/markUpdateAsUploaded/main` +
          `?platform=ios&runtimeVersion=1.0.0&updateId=${SEEDED_IOS_UPDATE_ID}`, { method: "POST" });
        return { status: r.status, body: await r.text() };
      }],
      ["rollback, no credential", async () => {
        const r = await fetch(`${server.base}/${APP_ID}/rollback/main` +
          `?platform=ios&runtimeVersion=1.0.0&commitHash=judgelive`, { method: "POST" });
        return { status: r.status, body: await r.text() };
      }],
      ["republish, no credential", async () => {
        const r = await fetch(`${server.base}/${APP_ID}/republish/main` +
          `?platform=ios&runtimeVersion=1.0.0&updateId=${SEEDED_IOS_UPDATE_ID}`, { method: "POST" });
        return { status: r.status, body: await r.text() };
      }],
      ["uploadLocalFile, no credential, garbage token", async () => {
        const form = new FormData();
        form.append("file", new Blob(["judge unauthorized bytes"]), "bundle.js");
        const r = await fetch(`${server.base}/${APP_ID}/uploadLocalFile`, {
          method: "PUT", body: form, headers: { "local-upload-token": "garbage" },
        });
        return { status: r.status, body: await r.text() };
      }],
    ];
    for (const [label, attempt] of attempts) {
      const result = await attempt();
      check(`seq3 unauthorized: ${label} -> 401`, result.status === 401,
        `got ${result.status} ${result.body.slice(0, 120)}`);
    }
    const afterUnauthorized = await snapshot();
    const unauthorizedDiffs = diffAll(before, afterUnauthorized);
    check("seq3 unauthorized: zero DB/bucket side effects",
      unauthorizedDiffs.length === 0, unauthorizedDiffs.join("; "));

    // A valid credential with a garbage upload token never reaches the
    // handler: the route guard resolves the branch from the token, an
    // unreadable token resolves to no branch, and the access policy
    // denies it (403, verified against the live server 2026-12-31). The
    // only state change is the auth touch on the key row itself.
    const form = new FormData();
    form.append("file", new Blob(["judge unauthorized bytes"]), "bundle.js");
    const tokenAttempt = await fetch(`${server.base}/${APP_ID}/uploadLocalFile`, {
      method: "PUT", body: form,
      headers: {
        authorization: `Bearer ${API_KEYS.valid}`,
        "local-upload-token": "garbage",
      },
    });
    const tokenBody = await tokenAttempt.text();
    check("seq3: valid key + garbage upload token -> 403",
      tokenAttempt.status === 403,
      `got ${tokenAttempt.status} ${tokenBody.slice(0, 120)}`);
    const afterToken = await snapshot();
    const tokenDiffs = diffAll(afterUnauthorized, afterToken);
    check("seq3: garbage-token attempt changes only api_keys auth touch",
      tokenDiffs.length === 1 && tokenDiffs[0].startsWith("table api_keys"),
      tokenDiffs.join("; ") || "no diffs");

    // Negative control + authorized control: the same publish with the
    // valid key MUST change state (snapshot sensitivity), complete, and
    // become the served manifest.
    const liveFiles = publishFiles(Buffer.from("// judge authorized bundle v2\n"));
    const granted = await publishAttempt(server.base, { apiKey: API_KEYS.valid, files: liveFiles });
    check("seq3 authorized control: requestUploadUrl -> 200", granted.status === 200,
      `got ${granted.status} ${granted.body.slice(0, 200)}`);
    const grantedBody = JSON.parse(granted.body);
    const afterGrant = await snapshot();
    const grantDiffs = diffAll(afterToken, afterGrant);
    check("negative control: authorized publish is visible to the snapshot (judge can go red)",
      grantDiffs.length > 0, grantDiffs.join("; "));

    const byPath = new Map(liveFiles.map((file) => [file.path, file]));
    for (const request of grantedBody.uploadRequests) {
      const file = byPath.get(request.filePath);
      if (!file) throw new Error(`upload request for unknown file ${request.filePath}`);
      const uploadForm = new FormData();
      uploadForm.append("file", new Blob([file.content]), request.fileName);
      // Upload URLs are minted under the fixed public BASE_URL; the judge
      // server listens on loopback, so only the origin is rewritten.
      const url = new URL(request.requestUploadUrl);
      const target = server.base + url.pathname + url.search;
      const upload = await fetch(target, {
        method: "PUT", body: uploadForm,
        headers: { authorization: `Bearer ${API_KEYS.valid}`, ...request.headers },
      });
      check(`seq3 authorized control: upload ${request.filePath} -> 200`,
        upload.status === 200, `got ${upload.status} ${(await upload.text()).slice(0, 120)}`);
    }
    const mark = await fetch(`${server.base}/${APP_ID}/markUpdateAsUploaded/main` +
      `?platform=ios&runtimeVersion=1.0.0&updateId=${grantedBody.updateId}`, {
      method: "POST", headers: { authorization: `Bearer ${API_KEYS.valid}` },
    });
    const markBody = await mark.text();
    check("seq3 authorized control: markUpdateAsUploaded -> 200",
      mark.status === 200, `got ${mark.status} ${markBody.slice(0, 200)}`);

    const manifest = await fetch(server.base + "/manifest", {
      headers: {
        "expo-app-id": APP_ID, "expo-channel-name": "production",
        "expo-platform": "ios", "expo-protocol-version": "1",
        "expo-runtime-version": "1.0.0",
      },
    });
    const manifestBody = await manifest.text();
    const updateUUID = JSON.parse(markBody).updateUUID;
    check("seq3 authorized control: manifest serves the new update",
      manifest.status === 200 && manifestBody.includes(updateUUID),
      `status ${manifest.status}, updateUUID ${updateUUID}`);
  } finally {
    await stopServer(server);
    await seedTool(ctx.seedBin, ["drop-db", "--admin-url", ctx.adminURL, "--name", dbName])
      .catch((error) => console.log(`  cleanup: drop ${dbName} failed: ${error.message}`));
  }
}

async function buildBinaries(workDir) {
  const go = process.env.JUDGE_GO ?? "go";
  const serverBin = process.env.JUDGE_SERVER_BIN ?? join(workDir, "api");
  const seedBin = process.env.JUDGE_SEED_BIN ?? join(workDir, "seed");
  if (!process.env.JUDGE_SERVER_BIN) {
    console.log("live-judge: building ./cmd/api");
    await execFileP(go, ["build", "-o", serverBin, "./cmd/api"]);
  }
  if (!process.env.JUDGE_SEED_BIN) {
    console.log("live-judge: building ./scripts/judge/seed");
    await execFileP(go, ["build", "-o", seedBin, "./scripts/judge/seed"]);
  }
  return { serverBin, seedBin };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const runGate1 = !args.size || args.has("--gate1");
  const runSeq3 = !args.size || args.has("--seq3");
  const adminURL = process.env.JUDGE_PG_ADMIN_URL;
  if (!adminURL) {
    console.log("live-judge: NOT RUN - JUDGE_PG_ADMIN_URL is not set " +
      "(point it at a Postgres maintenance database, e.g. " +
      "postgres://postgres:postgres@localhost:5432/judge_admin?sslmode=disable)");
    process.exit(2);
  }
  const workDir = mkdtempSync(join(tmpdir(), "judge-live-"));
  console.log(`live-judge: work dir ${workDir}`);
  try {
    const { serverBin, seedBin } = await buildBinaries(workDir);
    const ctx = { adminURL, serverBin, seedBin, workDir };
    if (runGate1) {
      const first = await gate1Cycle(ctx, 1, { negativeControls: true });
      const second = await gate1Cycle(ctx, 2);
      check("gate1: two fresh cycles produce identical results",
        canonical(first) === canonical(second),
        first.length + " cases compared");
    }
    if (runSeq3) {
      await seq3(ctx);
    }
  } catch (error) {
    console.error("live-judge: ERROR " + (error.stack ?? error));
    failures.push("harness error: " + error.message);
  } finally {
    if (process.env.JUDGE_KEEP) {
      console.log(`live-judge: keeping work dir ${workDir}`);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  if (failures.length) {
    console.log(`live-judge: FAIL (${failures.length})`);
    for (const failure of failures) console.log("  - " + failure);
    process.exit(1);
  }
  console.log("live-judge: PASS");
}

await main();
