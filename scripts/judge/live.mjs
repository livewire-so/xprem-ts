// Live judge: stage-1 remaining gates 1 and 2 (unauthorized-publish
// sequence) against real Go servers.
//
// Gate 1 (seeded Go-vs-Go black-box): two independently seeded databases
// (created exclusively, dropped only with the ownership token) and bucket
// directories (scripts/judge/seed, fixture signing keys main+secondary
// compared by decrypted digest, fixed object timestamps, fixed public
// BASE_URL, isolated per-process caches), two server processes, seed and
// post-boot state proven identical, then the frozen blackbox sequence
// with its absolute protocol/invariant assertions. The whole cycle runs
// twice from fresh state and the results must be identical per case
// (verdict, HTTP status, response fingerprint per side).
//
// Gate 2 sequence 3 (unauthorized publish, zero side effects): against one
// seeded server, every publish route crossed with every bad credential,
// each attempt bracketed by its own DB+bucket snapshot requiring zero
// differences; the 403 garbage-token attempt may touch only the key's own
// last_used_at. An authorized publish then proves the snapshot sees
// exactly the expected changes (negative control), and each mutated
// black-box expectation proves the runner goes red individually.
// Sequences 1-2 live in scripts/judge/stateful.
//
// Usage:
//   JUDGE_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/judge_admin \
//     node scripts/judge/live.mjs [--gate1] [--seq3]
//   JUDGE_SERVER_BIN=/path/api JUDGE_SEED_BIN=/path/seed node scripts/judge/live.mjs
//
// Unknown options are NOT RUN (exit 2), never a pass with no gate run.
// Without prebuilt binaries it builds the reference oracle from
// $JUDGE_UPSTREAM_DIR (pinned upstream checkout; clean-room, see README)
// or, announced, from this tree, plus ./scripts/judge/seed, with the Go
// toolchain on PATH (or $JUDGE_GO). Exit codes: 0 pass, 1 failures,
// 2 NOT RUN (missing configuration; never a pass).

import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { loadCases, parseMultipartStrict, runBlackbox } from "./blackbox.mjs";
import { validateBlackboxFixture } from "./lib/fixture-integrity.mjs";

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
  CACHE_MODE: "local",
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
    if (/^(EXPO_|REDIS_|CACHE_|CLICKHOUSE_|PROMETHEUS_|AWS_|GCS_|AZURE_|S3_|CDN_|CLOUDFRONT_)/.test(key)) {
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

// Row-level detail behind diffSnapshots: for DB tables, the exact rows
// removed/added (canonical JSON, multiset semantics); for bucket maps,
// the exact objects created/deleted/changed.
function diffDetails(before, after) {
  const details = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...keys].sort()) {
    if (canonical(before[key]) === canonical(after[key])) continue;
    if (Array.isArray(before[key]) || Array.isArray(after[key])) {
      const tally = (rows) => {
        const map = new Map();
        for (const row of rows ?? []) {
          const text = canonical(row);
          map.set(text, (map.get(text) ?? 0) + 1);
        }
        return map;
      };
      const beforeRows = tally(before[key]);
      const afterRows = tally(after[key]);
      const removed = [];
      const added = [];
      for (const [text, count] of beforeRows) {
        for (let i = 0; i < count - (afterRows.get(text) ?? 0); i++) removed.push(JSON.parse(text));
      }
      for (const [text, count] of afterRows) {
        for (let i = 0; i < count - (beforeRows.get(text) ?? 0); i++) added.push(JSON.parse(text));
      }
      details.push({ key, removed, added });
    } else {
      details.push({ key, before: before[key] ?? null, after: after[key] ?? null });
    }
  }
  return details;
}

// The only state change an authenticated-but-denied attempt may make:
// exactly one api_keys row, the presented key's own row, and within it
// only last_used_at moving to a fresh timestamp. Any other row or field
// change (e.g. another key's revoked_at cleared) fails.
function authTouchOnly(before, after, keyName) {
  const dbDetails = diffDetails(before.db, after.db);
  const bucketDetails = diffDetails(before.bucket, after.bucket);
  if (bucketDetails.length) return "bucket changed: " + bucketDetails.map((d) => d.key).join(",");
  if (dbDetails.length !== 1 || dbDetails[0].key !== "api_keys") {
    return "tables changed: " + (dbDetails.map((d) => d.key).join(",") || "none");
  }
  const { removed, added } = dbDetails[0];
  if (removed.length !== 1 || added.length !== 1) {
    return `api_keys rows removed=${removed.length} added=${added.length}`;
  }
  const [oldRow] = removed;
  const [newRow] = added;
  if (oldRow.name !== keyName || newRow.name !== keyName) {
    return `auth touch on wrong key row: ${oldRow.name} -> ${newRow.name}`;
  }
  const changedFields = Object.keys({ ...oldRow, ...newRow })
    .filter((field) => canonical(oldRow[field]) !== canonical(newRow[field]));
  if (changedFields.length !== 1 || changedFields[0] !== "last_used_at") {
    return "api_keys fields changed: " + changedFields.join(",");
  }
  if (typeof newRow.last_used_at !== "string" ||
      (oldRow.last_used_at !== null && newRow.last_used_at < oldRow.last_used_at)) {
    return `last_used_at ${oldRow.last_used_at} -> ${newRow.last_used_at}`;
  }
  return null;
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
  const suffix = `${process.pid}_${runIndex}_${randomBytes(4).toString("hex")}`;
  const sides = ["a", "b"].map((side) => ({
    side,
    dbName: `judge_${side}_${suffix}`,
    bucketDir: join(ctx.workDir, `run${runIndex}-${side}-bucket`),
    dbToken: null,
  }));
  const servers = [];
  try {
    for (const side of sides) {
      // Exclusive creation: an existing database (whoever made it) is a
      // hard failure, and only the returned token may drop it later.
      const created = await seedTool(ctx.seedBin,
        ["create-db", "--admin-url", ctx.adminURL, "--name", side.dbName]);
      side.dbToken = created.token;
      side.dbURL = dbURL(ctx.adminURL, side.dbName);
      side.summary = await seedTool(ctx.seedBin,
        ["seed", "--db-url", side.dbURL, "--bucket", side.bucketDir]);
    }
    check(`gate1 run${runIndex}: seed summaries identical`,
      canonical(sides[0].summary) === canonical(sides[1].summary),
      JSON.stringify(sides[0].summary));
    const seedDb = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-db", "--db-url", side.dbURL, "--normalize-seed"])));
    const dbDiffs = diffSnapshots(seedDb[0], seedDb[1], "table");
    check(`gate1 run${runIndex}: seeded DB rows identical (sealed keys by decrypted digest)`,
      dbDiffs.length === 0, dbDiffs.join("; "));
    checkSealedKeyDigests(`gate1 run${runIndex}`, seedDb[0]);
    const seedBucket = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", side.bucketDir])));
    const bucketDiffs = diffSnapshots(seedBucket[0], seedBucket[1], "object");
    check(`gate1 run${runIndex}: seeded bucket objects identical`,
      bucketDiffs.length === 0,
      `${Object.keys(seedBucket[0]).length} objects` + (bucketDiffs.length ? "; " + bucketDiffs.join("; ") : ""));

    for (const side of sides) {
      const port = await freePort();
      servers.push(await startServer(ctx.serverBin, {
        port, databaseURL: side.dbURL, bucketDir: side.bucketDir,
        workDir: ctx.workDir, label: `run${runIndex}${side.side}`,
      }));
    }
    // Boot itself must not diverge the two sides: snapshot again after
    // both servers are ready, before any judged request.
    const bootDb = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-db", "--db-url", side.dbURL, "--normalize-seed"])));
    const bootDbDiffs = diffSnapshots(bootDb[0], bootDb[1], "table");
    check(`gate1 run${runIndex}: post-boot DB rows identical`,
      bootDbDiffs.length === 0, bootDbDiffs.join("; "));
    const bootBucket = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", side.bucketDir])));
    const bootBucketDiffs = diffSnapshots(bootBucket[0], bootBucket[1], "object");
    check(`gate1 run${runIndex}: post-boot bucket objects identical`,
      bootBucketDiffs.length === 0, bootBucketDiffs.join("; "));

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
      httpStatus: result.httpStatus, fingerprint: result.fingerprint,
    }));
  } finally {
    for (const server of servers) await stopServer(server);
    for (const side of sides) {
      if (!side.dbToken) continue;
      await seedTool(ctx.seedBin, ["drop-db", "--admin-url", ctx.adminURL,
        "--name", side.dbName, "--token", side.dbToken])
        .catch((error) => console.log(`  cleanup: drop ${side.dbName} failed: ${error.message}`));
    }
  }
}

// The normalized snapshot carries SHA-256 digests of the decrypted signing
// PEMs; pin them to the fixture keys so "both sides sealed the same wrong
// key" cannot pass.
function checkSealedKeyDigests(label, snapshot) {
  const fixture = JSON.parse(readFileSync(
    join(repoRoot, "scripts/judge/fixtures/signing.json"), "utf8"));
  const digest = (pem) => "sha256:" + createHash("sha256").update(pem).digest("hex");
  const byKeyId = Object.fromEntries(fixture.keys.map((key) => [key.keyId, key]));
  const apps = Object.fromEntries((snapshot.apps ?? []).map((row) => [row.id, row]));
  const main = apps[APP_ID];
  const other = apps[OTHER_APP_ID];
  const secondary = main?.additional_signing_keys?.secondary?.keys;
  const expectations = [
    ["main public", main?.sealed_public_key, digest(byKeyId.main.publicSpkiPem)],
    ["main private", main?.sealed_private_key, digest(byKeyId.main.privatePkcs1Pem)],
    ["secondary public", secondary?.sealedPublicKey, digest(byKeyId.secondary.publicSpkiPem)],
    ["secondary private", secondary?.sealedPrivateKey, digest(byKeyId.secondary.privatePkcs1Pem)],
    ["other-app main public", other?.sealed_public_key, digest(byKeyId.main.publicSpkiPem)],
    ["other-app main private", other?.sealed_private_key, digest(byKeyId.main.privatePkcs1Pem)],
  ];
  const wrong = expectations.filter(([, actual, expected]) => actual !== expected)
    .map(([name, actual]) => `${name}=${actual}`);
  check(`${label}: sealed keys decrypt to the fixture keys`,
    wrong.length === 0, wrong.join("; "));
}

// Negative controls for the black-box layer: intentionally broken
// expectations and a swapped key registry must turn the runner red in the
// right category. A judge that cannot go red proves nothing.
async function blackboxNegativeControls(servers, cases) {
  // Each mutation runs alone and must be detected alone: a combined
  // control that passes when only one of two mutations is caught proves
  // nothing about the other.
  const pick = (id) => structuredClone(cases.filter((c) => c.id === id));
  const mutations = [
    ["broken absolute status expectation", "hc", (mutated) => {
      mutated[0].expectStatus = 201;
      mutated[0].expect.status = 201;
    }, "protocol"],
    ["broken absolute header expectation", "manifest-v1-ios", (mutated) => {
      mutated[0].expect.headers["cache-control"] = "public, max-age=3600";
    }, "protocol"],
    ["broken seeded-identity expectation", "manifest-v1-ios", (mutated) => {
      mutated[0].expect.body.parts[0].json.fields.id.exact =
        "22222222-2222-4222-8222-222222222222";
    }, "protocol"],
  ];
  for (const [label, caseId, mutate, category] of mutations) {
    const mutated = pick(caseId);
    mutate(mutated);
    const outcome = await runBlackbox({
      aUrl: servers[0].base, bUrl: servers[1].base, cases: mutated,
      keyRegistry: keyRegistry(), requireCompleteCases: false,
    });
    check(`negative control: ${label} goes red (${category})`,
      outcome.status === "diff" && outcome.summary.diffCounts[category] > 0,
      JSON.stringify(outcome.summary));
  }

  const swapped = keyRegistry().map((entry) => ({
    ...entry, keyid: entry.keyid === "main" ? "secondary" : "main",
  }));
  const swappedOutcome = await runBlackbox({
    aUrl: servers[0].base, bUrl: servers[1].base,
    cases: pick("manifest-v1-expect-signature"),
    keyRegistry: swapped, requireCompleteCases: false,
  });
  check("negative control: swapped signing keys go red (invariant)",
    swappedOutcome.status === "diff" && swappedOutcome.summary.diffCounts.invariant > 0,
    JSON.stringify(swappedOutcome.summary));

  // Coverage-loss control: a required case replaced by the health check
  // under its own ID must be rejected by fixture integrity.
  const rawFixture = JSON.parse(readFileSync(
    join(repoRoot, "scripts/judge/fixtures/blackbox-cases.json"), "utf8"));
  const hc = rawFixture.cases.find((c) => c.id === "hc");
  const at = rawFixture.cases.findIndex((c) => c.id === "manifest-v1-android");
  rawFixture.cases[at] = { ...structuredClone(hc), id: "manifest-v1-android" };
  const integrityErrors = validateBlackboxFixture(rawFixture);
  check("negative control: case swapped for health check is rejected",
    integrityErrors.length > 0, integrityErrors[0] ?? "");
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
  const dbName = `judge_seq3_${process.pid}_${randomBytes(4).toString("hex")}`;
  const bucketDir = join(ctx.workDir, "seq3-bucket");
  let server = null;
  let dbToken = null;
  try {
    const created = await seedTool(ctx.seedBin,
      ["create-db", "--admin-url", ctx.adminURL, "--name", dbName]);
    dbToken = created.token;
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
    // Every publish route x every bad credential, each attempt bracketed
    // by its own snapshot: compensating side effects across attempts
    // cannot cancel out, and no route is exercised only with no key.
    const routes = [
      ["requestUploadUrl", (appId, apiKey) =>
        publishAttempt(server.base, { appId, apiKey, files })],
      ["markUpdateAsUploaded", async (appId, apiKey) => {
        const r = await fetch(`${server.base}/${appId}/markUpdateAsUploaded/main` +
          `?platform=ios&runtimeVersion=1.0.0&updateId=${SEEDED_IOS_UPDATE_ID}`,
          { method: "POST", headers: authHeaders(apiKey) });
        return { status: r.status, body: await r.text() };
      }],
      ["rollback", async (appId, apiKey) => {
        const r = await fetch(`${server.base}/${appId}/rollback/main` +
          `?platform=ios&runtimeVersion=1.0.0&commitHash=judgelive`,
          { method: "POST", headers: authHeaders(apiKey) });
        return { status: r.status, body: await r.text() };
      }],
      ["republish", async (appId, apiKey) => {
        const r = await fetch(`${server.base}/${appId}/republish/main` +
          `?platform=ios&runtimeVersion=1.0.0&updateId=${SEEDED_IOS_UPDATE_ID}`,
          { method: "POST", headers: authHeaders(apiKey) });
        return { status: r.status, body: await r.text() };
      }],
      ["uploadLocalFile (garbage token)", async (appId, apiKey) => {
        const form = new FormData();
        form.append("file", new Blob(["judge unauthorized bytes"]), "bundle.js");
        const r = await fetch(`${server.base}/${appId}/uploadLocalFile`, {
          method: "PUT", body: form,
          headers: { ...authHeaders(apiKey), "local-upload-token": "garbage" },
        });
        return { status: r.status, body: await r.text() };
      }],
    ];
    const badCredentials = [
      ["no credential", APP_ID, null],
      ["wrong key", APP_ID, API_KEYS.wrong],
      ["revoked key", APP_ID, API_KEYS.revoked],
      ["other app's key", APP_ID, API_KEYS.otherApp],
      ["valid key on other app path", OTHER_APP_ID, API_KEYS.valid],
    ];
    let current = await snapshot();
    for (const [routeName, attempt] of routes) {
      for (const [credentialName, appId, apiKey] of badCredentials) {
        const result = await attempt(appId, apiKey);
        const after = await snapshot();
        const diffs = diffAll(current, after);
        check(`seq3 unauthorized: ${routeName}, ${credentialName} -> 401, zero side effects`,
          result.status === 401 && diffs.length === 0,
          `got ${result.status} ${result.body.slice(0, 80)}` +
            (diffs.length ? "; diffs: " + diffs.join("; ") : ""));
        current = after;
      }
    }

    // A valid credential with a garbage upload token never reaches the
    // handler: the route guard resolves the branch from the token, an
    // unreadable token resolves to no branch, and the access policy
    // denies it (403, verified against the live server 2026-12-31). The
    // only state change allowed is the auth touch on the key's own row,
    // checked field by field.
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
    const touchProblem = authTouchOnly(current, afterToken, "judge-valid");
    check("seq3: garbage-token attempt changes only the valid key's last_used_at",
      touchProblem === null, touchProblem ?? "");
    current = afterToken;

    // Comparator negative controls (in-memory mutations of the real
    // snapshot): clearing another key's revoked_at, or changing one
    // bucket object, must be detected -- the exact mutations the old
    // table-name-only assertion let through.
    const mutatedDb = structuredClone(current);
    const revokedRow = mutatedDb.db.api_keys.find((row) => row.name === "judge-revoked");
    revokedRow.revoked_at = null;
    check("negative control: cleared revoked_at is detected and rejected as auth touch",
      diffAll(current, mutatedDb).length > 0 &&
        authTouchOnly(current, mutatedDb, "judge-valid") !== null);
    const mutatedBucket = structuredClone(current);
    const someObject = Object.keys(mutatedBucket.bucket)[0];
    mutatedBucket.bucket[someObject] = {
      ...mutatedBucket.bucket[someObject], sha256: "0".repeat(64),
    };
    check("negative control: mutated bucket object is detected",
      diffAll(current, mutatedBucket).length > 0 &&
        authTouchOnly(current, mutatedBucket, "judge-valid") !== null);

    // Authorized control: the same publish with the valid key MUST change
    // exactly the expected state, complete, and become the served
    // manifest with a fresh identity. An auth touch alone cannot pass
    // any of these checks.
    const bundleContent = Buffer.from("// judge authorized bundle v2\n");
    const liveFiles = publishFiles(bundleContent);
    const granted = await publishAttempt(server.base, { apiKey: API_KEYS.valid, files: liveFiles });
    check("seq3 authorized control: requestUploadUrl -> 200", granted.status === 200,
      `got ${granted.status} ${granted.body.slice(0, 200)}`);
    const grantedBody = JSON.parse(granted.body);
    check("seq3 authorized control: fresh update id",
      Number.isInteger(grantedBody.updateId) &&
        String(grantedBody.updateId) !== SEEDED_IOS_UPDATE_ID,
      `updateId ${grantedBody.updateId}`);
    const afterGrant = await snapshot();
    const grantDb = diffDetails(current.db, afterGrant.db);
    const grantBucket = diffDetails(current.bucket, afterGrant.bucket);
    const grantUpdates = grantDb.find((d) => d.key === "updates");
    const grantOthers = grantDb.filter((d) => d.key !== "updates" && d.key !== "api_keys");
    check("negative control: authorized publish creates exactly the new unchecked update row",
      grantBucket.length === 0 && grantOthers.length === 0 &&
        grantUpdates?.removed.length === 0 && grantUpdates?.added.length === 1 &&
        grantUpdates.added[0].id === grantedBody.updateId &&
        grantUpdates.added[0].platform === "ios" &&
        grantUpdates.added[0].checked_at === null,
      JSON.stringify(grantDb.map((d) => d.key)) +
        (grantBucket.length ? "; bucket: " + grantBucket.map((d) => d.key).join(",") : ""));
    current = afterGrant;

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
    const afterUploads = await snapshot();
    const uploadBucket = diffDetails(current.bucket, afterUploads.bucket);
    // Exactly: the launch blob promoted into CAS under its content hash
    // (the asset blob already exists from the seed), and the two config
    // files staged under .uploads until verification accepts them.
    const expectedCreated = [
      `${APP_ID}/cas/${blobHash(bundleContent)}`,
      `${APP_ID}/main/1.0.0/${grantedBody.updateId}/.uploads/expoConfig.json`,
      `${APP_ID}/main/1.0.0/${grantedBody.updateId}/.uploads/metadata.json`,
    ].sort();
    const actualCreated = uploadBucket
      .filter((d) => d.before === null && d.after !== null)
      .map((d) => d.key).sort();
    check("seq3 authorized control: uploads create exactly the CAS blob + staged config objects",
      uploadBucket.length === expectedCreated.length &&
        canonical(actualCreated) === canonical(expectedCreated),
      uploadBucket.map((d) => d.key).join(", "));
    current = afterUploads;

    const mark = await fetch(`${server.base}/${APP_ID}/markUpdateAsUploaded/main` +
      `?platform=ios&runtimeVersion=1.0.0&updateId=${grantedBody.updateId}`, {
      method: "POST", headers: { authorization: `Bearer ${API_KEYS.valid}` },
    });
    const markBody = await mark.text();
    check("seq3 authorized control: markUpdateAsUploaded -> 200",
      mark.status === 200, `got ${mark.status} ${markBody.slice(0, 200)}`);
    const updateUUID = JSON.parse(markBody).updateUUID;
    const afterMark = await snapshot();
    const markedRow = afterMark.db.updates.find((row) => row.id === grantedBody.updateId);
    check("seq3 authorized control: update row checked with the returned UUID",
      markedRow?.checked_at !== null && markedRow?.checked_at !== undefined &&
        markedRow?.update_uuid === updateUUID &&
        updateUUID !== "11111111-1111-4111-8111-111111111111",
      JSON.stringify(markedRow ?? null).slice(0, 200));
    const updatePrefix = `${APP_ID}/main/1.0.0/${grantedBody.updateId}/`;
    const finalObjects = Object.keys(afterMark.bucket)
      .filter((key) => key.startsWith(updatePrefix));
    const launchHash = blobHash(bundleContent);
    check("seq3 authorized control: final config + CAS blob present, staged objects discarded",
      finalObjects.includes(updatePrefix + "metadata.json") &&
        finalObjects.includes(updatePrefix + "expoConfig.json") &&
        !finalObjects.some((key) => key.includes("/.uploads/")) &&
        afterMark.bucket[`${APP_ID}/cas/${launchHash}`]?.sha256 ===
          createHash("sha256").update(bundleContent).digest("hex"),
      finalObjects.join(", "));
    current = afterMark;

    const manifest = await fetch(server.base + "/manifest", {
      headers: {
        "expo-app-id": APP_ID, "expo-channel-name": "production",
        "expo-platform": "ios", "expo-protocol-version": "1",
        "expo-runtime-version": "1.0.0",
      },
    });
    const manifestBytes = Buffer.from(await manifest.arrayBuffer());
    const { parts, errors } = parseMultipartStrict(
      manifestBytes, manifest.headers.get("content-type") ?? "");
    let served = null;
    try {
      served = parts?.length === 1 ? JSON.parse(parts[0].body.toString("utf8")) : null;
    } catch { served = null; }
    check("seq3 authorized control: manifest serves exactly the new update identity",
      manifest.status === 200 && errors.length === 0 && served !== null &&
        served.id === updateUUID &&
        served.launchAsset?.hash === launchHash &&
        served.launchAsset?.key === manifestKey(bundleContent) &&
        served.extra?.branch === "main",
      `status ${manifest.status}, served id ${served?.id}, updateUUID ${updateUUID}`);
  } finally {
    await stopServer(server);
    if (dbToken) {
      await seedTool(ctx.seedBin, ["drop-db", "--admin-url", ctx.adminURL,
        "--name", dbName, "--token", dbToken])
        .catch((error) => console.log(`  cleanup: drop ${dbName} failed: ${error.message}`));
    }
  }
}

function authHeaders(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

async function buildBinaries(workDir) {
  const go = process.env.JUDGE_GO ?? "go";
  const serverBin = process.env.JUDGE_SERVER_BIN ?? join(workDir, "api");
  const seedBin = process.env.JUDGE_SEED_BIN ?? join(workDir, "seed");
  if (!process.env.JUDGE_SERVER_BIN) {
    // Clean-room oracle: the reference Go server is the unmodified
    // upstream pin, built from a separate checkout when
    // JUDGE_UPSTREAM_DIR names one (CI does this; see judge.yml). It is
    // a test oracle only, never a distribution artifact. Building from
    // this tree is a local-development fallback and is announced as such.
    const upstreamDir = process.env.JUDGE_UPSTREAM_DIR;
    if (upstreamDir) {
      console.log(`live-judge: building reference oracle ./cmd/api from upstream checkout ${upstreamDir}`);
      await execFileP(go, ["build", "-o", serverBin, "./cmd/api"], { cwd: upstreamDir });
    } else {
      console.log("live-judge: WARNING building ./cmd/api from this tree " +
        "(set JUDGE_UPSTREAM_DIR to a pinned upstream checkout for the clean-room oracle)");
      await execFileP(go, ["build", "-o", serverBin, "./cmd/api"]);
    }
  }
  if (!process.env.JUDGE_SEED_BIN) {
    console.log("live-judge: building ./scripts/judge/seed");
    await execFileP(go, ["build", "-o", seedBin, "./scripts/judge/seed"]);
  }
  return { serverBin, seedBin };
}

async function main() {
  const argv = process.argv.slice(2);
  const known = new Set(["--gate1", "--seq3"]);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length) {
    console.log("live-judge: NOT RUN - unknown option(s): " + unknown.join(" ") +
      " (known: --gate1, --seq3; no option runs both)");
    process.exit(2);
  }
  const args = new Set(argv);
  const runGate1 = !args.size || args.has("--gate1");
  const runSeq3 = !args.size || args.has("--seq3");
  if (!runGate1 && !runSeq3) {
    console.log("live-judge: NOT RUN - no gate selected");
    process.exit(2);
  }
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
