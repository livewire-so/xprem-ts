// Live judge: stage-1 remaining gates 1 and 2 (unauthorized-publish
// sequence) against real servers, plus the stage-11 port gates: the
// same frozen 32-case black-box sequence as a Go-vs-TS differential,
// sequence 3 against the TS server, and stateful fault sequences
// against the port (staged-publish failure retention over HTTP and
// channel-rollout promotion rollback at the service level, the
// equivalents of stateful/ sequences 2 and 1).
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
//   JUDGE_ORACLE_BIN=/path/to/reference-api \
//     node scripts/judge/live.mjs [--gate1] [--gate1-ts] [--seq3] [--seq3-ts] [--fault-ts]
//
// No option runs everything. The TS server is this repo's own entry
// point (node cmd/api/main.ts; JUDGE_NODE_BIN overrides the node
// binary) and needs the pinned pg driver installed (npm ci).
//
// Clean-room oracle contract: the reference server is supplied as a
// prebuilt binary (JUDGE_ORACLE_BIN, or its alias JUDGE_SERVER_BIN),
// built by a separate job/step from the pinned upstream commit and
// handed over as an artifact. This harness never checks out, reads, or
// compiles upstream (or local-tree) server source: without an oracle
// binary it is NOT RUN. JUDGE_UPSTREAM_DIR is accepted only as the
// explicit name of a directory containing a prebuilt `api` binary --
// it is never built from. The seed tool is this repo's own fixture code
// and may be built here (JUDGE_SEED_BIN or ./scripts/judge/seed).
//
// Unknown options are NOT RUN (exit 2), never a pass with no gate run.
// Exit codes: 0 pass, 1 failures, 2 NOT RUN (missing configuration;
// never a pass).

import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

// The admin URL must not carry a database override: pgx applies query
// settings after the path, so ?dbname=other / ?database=other would
// create the owned database in one place while seed writes land in
// another. Ambiguity is refused before anything connects.
function validateAdminURL(adminURL) {
  let url;
  try {
    url = new URL(adminURL);
  } catch {
    return "JUDGE_PG_ADMIN_URL is not a valid URL";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return "JUDGE_PG_ADMIN_URL scheme must be postgres";
  }
  for (const key of url.searchParams.keys()) {
    if (/^(dbname|database)$/i.test(key)) {
      return "JUDGE_PG_ADMIN_URL carries a " + key +
        " query parameter, which would override the path database; refusing ambiguous target";
    }
  }
  if (!url.pathname || url.pathname === "/") {
    return "JUDGE_PG_ADMIN_URL must name a maintenance database in its path";
  }
  return null;
}

function dbURL(adminURL, name) {
  const problem = validateAdminURL(adminURL);
  if (problem) throw new Error(problem);
  const url = new URL(adminURL);
  url.pathname = "/" + name;
  return url.toString();
}

// Bounded fetch with manual redirect handling: a redirect is a response
// to judge, never something to follow into a different route's verdict
// (a 302 to a 401 endpoint must not satisfy a 401 assertion), and every
// request carries an absolute timeout.
const FETCH_TIMEOUT_MS = 15000;
function judgeFetch(url, options = {}) {
  return fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    ...options,
  });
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

// kind "go" boots the prebuilt oracle binary; kind "ts" boots this
// repo's TypeScript entry point. Both get the identical environment
// so the only variable is the implementation.
async function startServer(ctx, kind, { port, databaseURL, bucketDir, workDir, label, extraEnv = {} }) {
  // Strip inherited configuration FIRST, then apply the judge's own:
  // applying SERVER_ENV first and stripping CACHE_* after deleted the
  // judge's own CACHE_MODE=local, leaving cache isolation to a server
  // default. The forced values below are what the process actually gets.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(EXPO_|REDIS_|CACHE_|CLICKHOUSE_|PROMETHEUS_|AWS_|GCS_|AZURE_|S3_|CDN_|CLOUDFRONT_)/.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, SERVER_ENV, {
    PORT: String(port),
    DB_URL: databaseURL,
    LOCAL_BUCKET_BASE_PATH: bucketDir,
  }, extraEnv);
  const logPath = join(workDir, `server-${label}.log`);
  const logStream = createWriteStream(logPath);
  const command = kind === "ts"
    ? [process.env.JUDGE_NODE_BIN ?? "node", [join(repoRoot, "cmd/api/main.ts")], repoRoot]
    : [ctx.serverBin, [], workDir];
  const proc = spawn(command[0], command[1], { cwd: command[2], env, stdio: ["ignore", "pipe", "pipe"] });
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
      const response = await judgeFetch(base + "/ready", { signal: AbortSignal.timeout(2000) });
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUUID(value) {
  return typeof value === "string" && UUID_RE.test(value) &&
    value !== "00000000-0000-0000-0000-000000000000";
}

// A fresh timestamp: finite, parseable, not before the old value, not in
// the future beyond clock slack. Postgres spells infinity as the string
// "infinity", which naive string comparison accepts as fresh.
function parseFiniteTs(value) {
  if (typeof value !== "string") return null;
  if (/^[+-]?infinity$/i.test(value.trim())) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function isFreshTs(newValue, oldValue) {
  const newTs = parseFiniteTs(newValue);
  if (newTs === null || newTs > Date.now() + 60_000) return false;
  if (oldValue === null || oldValue === undefined) return true;
  const oldTs = parseFiniteTs(oldValue);
  return oldTs !== null && newTs >= oldTs;
}

// The api_keys part of a phase diff: either no change at all, or exactly
// the named key's own row with only last_used_at moving fresh. Returns a
// problem string or null. Every authorized phase is constrained by this
// -- an unconstrained api_keys diff once let unrelated key changes ride
// along with a publish.
function apiKeysTouchProblem(beforeDb, afterDb, keyName) {
  const details = diffDetails(
    { api_keys: beforeDb.api_keys }, { api_keys: afterDb.api_keys });
  if (details.length === 0) return null;
  const { removed, added } = details[0];
  if (removed.length !== 1 || added.length !== 1) {
    return `api_keys rows removed=${removed.length} added=${added.length}`;
  }
  const [oldRow] = removed;
  const [newRow] = added;
  if (oldRow.name !== keyName || newRow.name !== keyName) {
    return `api_keys touch on wrong key row: ${oldRow.name} -> ${newRow.name}`;
  }
  const changedFields = Object.keys({ ...oldRow, ...newRow })
    .filter((field) => canonical(oldRow[field]) !== canonical(newRow[field]));
  if (changedFields.length !== 1 || changedFields[0] !== "last_used_at") {
    return "api_keys fields changed: " + changedFields.join(",");
  }
  if (!isFreshTs(newRow.last_used_at, oldRow.last_used_at)) {
    return `last_used_at ${oldRow.last_used_at} -> ${newRow.last_used_at} (not a fresh finite timestamp)`;
  }
  return null;
}

// Authorized-publish identity: the DB row, the mark response, and the
// served manifest must all carry the same non-null UUID, the manifest
// part must be named "manifest", and the launch asset must be the new
// content. Null UUIDs once satisfied every equality here (null === null).
function authorizedIdentityProblem({ markedRow, updateUUID, partName, served, launchHash, bundleContent }) {
  if (!isUUID(updateUUID)) return `mark updateUUID is not a non-null UUID: ${JSON.stringify(updateUUID)}`;
  if (!markedRow) return "marked update row missing";
  if (!isUUID(markedRow.update_uuid)) {
    return `DB update_uuid is not a non-null UUID: ${JSON.stringify(markedRow.update_uuid)}`;
  }
  if (markedRow.update_uuid !== updateUUID) {
    return `DB update_uuid ${markedRow.update_uuid} != mark updateUUID ${updateUUID}`;
  }
  if (!isFreshTs(markedRow.checked_at, null)) {
    return `checked_at is not a fresh finite timestamp: ${JSON.stringify(markedRow.checked_at)}`;
  }
  if (partName !== "manifest") return `manifest part name is ${JSON.stringify(partName)}, expected "manifest"`;
  if (!served || typeof served !== "object") return "served manifest is not a JSON object";
  if (!isUUID(served.id)) return `served manifest id is not a non-null UUID: ${JSON.stringify(served.id)}`;
  if (served.id !== updateUUID) return `served id ${served.id} != updateUUID ${updateUUID}`;
  if (served.launchAsset?.hash !== launchHash) return "served launchAsset hash mismatch";
  if (served.launchAsset?.key !== manifestKey(bundleContent)) return "served launchAsset key mismatch";
  if (served.extra?.branch !== "main") return "served extra.branch mismatch";
  return null;
}

// The only state change an authenticated-but-denied attempt may make:
// exactly one api_keys row, the presented key's own row, and within it
// only last_used_at moving to a fresh timestamp. Any other row or field
// change (e.g. another key's revoked_at cleared) fails.
function authTouchOnly(before, after, keyName) {
  const bucketDetails = diffDetails(before.bucket, after.bucket);
  if (bucketDetails.length) return "bucket changed: " + bucketDetails.map((d) => d.key).join(",");
  const dbDetails = diffDetails(before.db, after.db);
  if (dbDetails.length !== 1 || dbDetails[0].key !== "api_keys") {
    return "tables changed: " + (dbDetails.map((d) => d.key).join(",") || "none");
  }
  return apiKeysTouchProblem(before.db, after.db, keyName);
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
async function gate1Cycle(ctx, runIndex, { negativeControls = false, kinds = ["go", "go"] } = {}) {
  const pair = kinds.map((kind) => kind === "ts" ? "TS" : "Go").join("-vs-");
  const suffix = `${process.pid}_${runIndex}_${kinds.join("")}_${randomBytes(4).toString("hex")}`;
  const sides = ["a", "b"].map((side, index) => ({
    side,
    kind: kinds[index],
    dbName: `judge_${side}_${suffix}`,
    bucketDir: join(ctx.workDir, `run${runIndex}-${kinds.join("-")}-${side}-bucket`),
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
        ["seed", "--db-url", side.dbURL, "--expect-db", side.dbName, "--bucket", side.bucketDir]);
    }
    check(`gate1 ${pair} run${runIndex}: seed summaries identical`,
      canonical(sides[0].summary) === canonical(sides[1].summary),
      JSON.stringify(sides[0].summary));
    const seedDb = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-db", "--db-url", side.dbURL, "--normalize-seed"])));
    const dbDiffs = diffSnapshots(seedDb[0], seedDb[1], "table");
    check(`gate1 ${pair} run${runIndex}: seeded DB rows identical (sealed keys by decrypted digest)`,
      dbDiffs.length === 0, dbDiffs.join("; "));
    checkSealedKeyDigests(`gate1 ${pair} run${runIndex}`, seedDb[0]);
    const seedBucket = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", side.bucketDir])));
    const bucketDiffs = diffSnapshots(seedBucket[0], seedBucket[1], "object");
    check(`gate1 ${pair} run${runIndex}: seeded bucket objects identical`,
      bucketDiffs.length === 0,
      `${Object.keys(seedBucket[0]).length} objects` + (bucketDiffs.length ? "; " + bucketDiffs.join("; ") : ""));

    for (const side of sides) {
      const port = await freePort();
      servers.push(await startServer(ctx, side.kind, {
        port, databaseURL: side.dbURL, bucketDir: side.bucketDir,
        workDir: ctx.workDir, label: `run${runIndex}${side.kind}${side.side}`,
      }));
    }
    // Boot itself must not diverge the two sides: snapshot again after
    // both servers are ready, before any judged request.
    const bootDb = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-db", "--db-url", side.dbURL, "--normalize-seed"])));
    const bootDbDiffs = diffSnapshots(bootDb[0], bootDb[1], "table");
    if (kinds[0] === kinds[1]) {
      check(`gate1 ${pair} run${runIndex}: post-boot DB rows identical`,
        bootDbDiffs.length === 0, bootDbDiffs.join("; "));
    } else {
      // The one legitimate post-boot divergence: the Go server's
      // River job queue writes leader/queue bookkeeping rows at
      // boot; the port's periodic jobs do not use River tables.
      // That is implementation-internal state, not wire or seeded
      // state, so it is excluded -- but shape-checked, not ignored:
      // every other table must be identical, and the river tables
      // must be exactly Go-side rows vs TS-side empty.
      const riverTables = ["river_leader", "river_queue"];
      const otherDiffs = bootDbDiffs.filter(
        (diff) => !riverTables.some((table) => diff.startsWith("table " + table + ":")));
      check(`gate1 ${pair} run${runIndex}: post-boot DB rows identical outside River bookkeeping`,
        otherDiffs.length === 0, otherDiffs.join("; "));
      const goSide = kinds.indexOf("go");
      const tsSide = kinds.indexOf("ts");
      const riverShapeOk = riverTables.every((table) =>
        (bootDb[goSide][table]?.length ?? 0) > 0 &&
        (bootDb[tsSide][table]?.length ?? 0) === 0);
      check(`gate1 ${pair} run${runIndex}: River bookkeeping is Go-boot-only (leader/queue rows, TS empty)`,
        riverShapeOk,
        riverTables.map((table) =>
          table + ": go=" + (bootDb[goSide][table]?.length ?? 0) +
          " ts=" + (bootDb[tsSide][table]?.length ?? 0)).join("; "));
    }
    const bootBucket = await Promise.all(sides.map((side) =>
      seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", side.bucketDir])));
    const bootBucketDiffs = diffSnapshots(bootBucket[0], bootBucket[1], "object");
    check(`gate1 ${pair} run${runIndex}: post-boot bucket objects identical`,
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
    check(`gate1 ${pair} run${runIndex}: blackbox ${outcome.summary?.pass}/${outcome.summary?.total}`,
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
      keyRegistry: keyRegistry(), testOnlyMutatedCases: true,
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
    keyRegistry: swapped, testOnlyMutatedCases: true,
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
  const response = await judgeFetch(
    `${base}/${appId}/requestUploadUrl/main?platform=ios&runtimeVersion=1.0.0&commitHash=judgelive`,
    { method: "POST", headers, body: JSON.stringify(requestUploadBody(files)) });
  return { status: response.status, body: await response.text() };
}

async function seq3(ctx, kind = "go") {
  const L = kind === "ts" ? "seq3-ts" : "seq3";
  const checkSeq = (label, ok, detail = "") => check(`${L}: ${label}`, ok, detail);
  const dbName = `judge_${L.replace("-", "")}_${process.pid}_${randomBytes(4).toString("hex")}`;
  const bucketDir = join(ctx.workDir, `${L}-bucket`);
  let server = null;
  let dbToken = null;
  try {
    const created = await seedTool(ctx.seedBin,
      ["create-db", "--admin-url", ctx.adminURL, "--name", dbName]);
    dbToken = created.token;
    const databaseURL = dbURL(ctx.adminURL, dbName);
    await seedTool(ctx.seedBin, ["seed", "--db-url", databaseURL, "--expect-db", dbName, "--bucket", bucketDir]);
    server = await startServer(ctx, kind, {
      port: await freePort(), databaseURL, bucketDir,
      workDir: ctx.workDir, label: L,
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
        const r = await judgeFetch(`${server.base}/${appId}/markUpdateAsUploaded/main` +
          `?platform=ios&runtimeVersion=1.0.0&updateId=${SEEDED_IOS_UPDATE_ID}`,
          { method: "POST", headers: authHeaders(apiKey) });
        return { status: r.status, body: await r.text() };
      }],
      ["rollback", async (appId, apiKey) => {
        const r = await judgeFetch(`${server.base}/${appId}/rollback/main` +
          `?platform=ios&runtimeVersion=1.0.0&commitHash=judgelive`,
          { method: "POST", headers: authHeaders(apiKey) });
        return { status: r.status, body: await r.text() };
      }],
      ["republish", async (appId, apiKey) => {
        const r = await judgeFetch(`${server.base}/${appId}/republish/main` +
          `?platform=ios&runtimeVersion=1.0.0&updateId=${SEEDED_IOS_UPDATE_ID}`,
          { method: "POST", headers: authHeaders(apiKey) });
        return { status: r.status, body: await r.text() };
      }],
      ["uploadLocalFile (garbage token)", async (appId, apiKey) => {
        const form = new FormData();
        form.append("file", new Blob(["judge unauthorized bytes"]), "bundle.js");
        const r = await judgeFetch(`${server.base}/${appId}/uploadLocalFile`, {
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
        checkSeq(`unauthorized: ${routeName}, ${credentialName} -> 401, zero side effects`,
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
    const tokenAttempt = await judgeFetch(`${server.base}/${APP_ID}/uploadLocalFile`, {
      method: "PUT", body: form,
      headers: {
        authorization: `Bearer ${API_KEYS.valid}`,
        "local-upload-token": "garbage",
      },
    });
    const tokenBody = await tokenAttempt.text();
    checkSeq("valid key + garbage upload token -> 403",
      tokenAttempt.status === 403,
      `got ${tokenAttempt.status} ${tokenBody.slice(0, 120)}`);
    const afterToken = await snapshot();
    const touchProblem = authTouchOnly(current, afterToken, "judge-valid");
    checkSeq("garbage-token attempt changes only the valid key's last_used_at",
      touchProblem === null, touchProblem ?? "");
    current = afterToken;

    // Comparator negative controls (in-memory mutations of the real
    // snapshot): clearing another key's revoked_at, or changing one
    // bucket object, must be detected -- the exact mutations the old
    // table-name-only assertion let through.
    const mutatedDb = structuredClone(current);
    const revokedRow = mutatedDb.db.api_keys.find((row) => row.name === "judge-revoked");
    revokedRow.revoked_at = null;
    checkSeq("negative control: cleared revoked_at is detected and rejected as auth touch",
      diffAll(current, mutatedDb).length > 0 &&
        authTouchOnly(current, mutatedDb, "judge-valid") !== null);
    const mutatedBucket = structuredClone(current);
    const someObject = Object.keys(mutatedBucket.bucket)[0];
    mutatedBucket.bucket[someObject] = {
      ...mutatedBucket.bucket[someObject], sha256: "0".repeat(64),
    };
    checkSeq("negative control: mutated bucket object is detected",
      diffAll(current, mutatedBucket).length > 0 &&
        authTouchOnly(current, mutatedBucket, "judge-valid") !== null);
    const infinityTouch = structuredClone(current);
    infinityTouch.db.api_keys.find((row) => row.name === "judge-valid")
      .last_used_at = "infinity";
    checkSeq("negative control: last_used_at \"infinity\" is rejected as auth touch",
      authTouchOnly(current, infinityTouch, "judge-valid") !== null,
      authTouchOnly(current, infinityTouch, "judge-valid") ?? "");

    // Authorized control: the same publish with the valid key MUST change
    // exactly the expected state, complete, and become the served
    // manifest with a fresh identity. An auth touch alone cannot pass
    // any of these checks.
    const bundleContent = Buffer.from("// judge authorized bundle v2\n");
    const liveFiles = publishFiles(bundleContent);
    const granted = await publishAttempt(server.base, { apiKey: API_KEYS.valid, files: liveFiles });
    checkSeq("authorized control: requestUploadUrl -> 200", granted.status === 200,
      `got ${granted.status} ${granted.body.slice(0, 200)}`);
    const grantedBody = JSON.parse(granted.body);
    checkSeq("authorized control: fresh update id",
      Number.isInteger(grantedBody.updateId) &&
        String(grantedBody.updateId) !== SEEDED_IOS_UPDATE_ID,
      `updateId ${grantedBody.updateId}`);
    const afterGrant = await snapshot();
    const grantDb = diffDetails(current.db, afterGrant.db);
    const grantBucket = diffDetails(current.bucket, afterGrant.bucket);
    const grantUpdates = grantDb.find((d) => d.key === "updates");
    const grantOthers = grantDb.filter((d) => d.key !== "updates" && d.key !== "api_keys");
    const grantKeysProblem = apiKeysTouchProblem(current.db, afterGrant.db, "judge-valid");
    checkSeq("negative control: authorized publish creates exactly the new unchecked update row",
      grantBucket.length === 0 && grantOthers.length === 0 &&
        grantKeysProblem === null &&
        grantUpdates?.removed.length === 0 && grantUpdates?.added.length === 1 &&
        grantUpdates.added[0].id === grantedBody.updateId &&
        grantUpdates.added[0].platform === "ios" &&
        grantUpdates.added[0].checked_at === null &&
        grantUpdates.added[0].update_uuid === null,
      JSON.stringify(grantDb.map((d) => d.key)) +
        (grantKeysProblem ? "; " + grantKeysProblem : "") +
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
      const upload = await judgeFetch(target, {
        method: "PUT", body: uploadForm,
        headers: { authorization: `Bearer ${API_KEYS.valid}`, ...request.headers },
      });
      checkSeq(`authorized control: upload ${request.filePath} -> 200`,
        upload.status === 200, `got ${upload.status} ${(await upload.text()).slice(0, 120)}`);
    }
    const afterUploads = await snapshot();
    const uploadDb = diffDetails(current.db, afterUploads.db);
    const uploadKeysProblem = apiKeysTouchProblem(current.db, afterUploads.db, "judge-valid");
    checkSeq("authorized control: uploads change no DB state beyond the key touch",
      uploadDb.every((d) => d.key === "api_keys") && uploadKeysProblem === null,
      JSON.stringify(uploadDb.map((d) => d.key)) +
        (uploadKeysProblem ? "; " + uploadKeysProblem : ""));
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
    checkSeq("authorized control: uploads create exactly the CAS blob + staged config objects",
      uploadBucket.length === expectedCreated.length &&
        canonical(actualCreated) === canonical(expectedCreated),
      uploadBucket.map((d) => d.key).join(", "));
    current = afterUploads;

    const mark = await judgeFetch(`${server.base}/${APP_ID}/markUpdateAsUploaded/main` +
      `?platform=ios&runtimeVersion=1.0.0&updateId=${grantedBody.updateId}`, {
      method: "POST", headers: { authorization: `Bearer ${API_KEYS.valid}` },
    });
    const markBody = await mark.text();
    checkSeq("authorized control: markUpdateAsUploaded -> 200",
      mark.status === 200, `got ${mark.status} ${markBody.slice(0, 200)}`);
    const updateUUID = JSON.parse(markBody).updateUUID;
    const afterMark = await snapshot();
    const markedRow = afterMark.db.updates.find((row) => row.id === grantedBody.updateId);
    const updatePrefix = `${APP_ID}/main/1.0.0/${grantedBody.updateId}/`;
    const launchHash = blobHash(bundleContent);
    // Mark phase DB diff, exactly: the one update row gains checked_at +
    // update_uuid and nothing else anywhere changes (runtime upsert may
    // touch only updated_at; api_keys only the key's own last_used_at).
    const markDb = diffDetails(current.db, afterMark.db);
    const markUpdates = markDb.find((d) => d.key === "updates");
    const markOthers = markDb.filter((d) =>
      d.key !== "updates" && d.key !== "api_keys" && d.key !== "runtime_versions");
    const markKeysProblem = apiKeysTouchProblem(current.db, afterMark.db, "judge-valid");
    const runtimeTouchOnly = (() => {
      const detail = markDb.find((d) => d.key === "runtime_versions");
      if (!detail) return true;
      if (detail.removed.length !== detail.added.length) return false;
      return detail.removed.every((oldRow, i) =>
        Object.keys({ ...oldRow, ...detail.added[i] }).every((field) =>
          field === "updated_at" ||
          canonical(oldRow[field]) === canonical(detail.added[i][field])));
    })();
    const markedFields = markUpdates?.removed.length === 1 && markUpdates?.added.length === 1
      ? Object.keys({ ...markUpdates.removed[0], ...markUpdates.added[0] })
          .filter((field) => canonical(markUpdates.removed[0][field]) !==
            canonical(markUpdates.added[0][field])).sort()
      : null;
    checkSeq("authorized control: mark changes exactly checked_at + update_uuid on the new row",
      markOthers.length === 0 && markKeysProblem === null && runtimeTouchOnly &&
        canonical(markedFields) === canonical(["checked_at", "update_uuid"]) &&
        markUpdates.added[0].id === grantedBody.updateId &&
        isUUID(updateUUID) &&
        updateUUID !== "11111111-1111-4111-8111-111111111111",
      JSON.stringify(markDb.map((d) => d.key)) +
        " fields=" + JSON.stringify(markedFields) +
        (markKeysProblem ? "; " + markKeysProblem : ""));
    // Mark phase bucket diff, exactly: final config pair created, staged
    // config pair discarded, nothing else created/deleted/changed.
    const markBucket = diffDetails(current.bucket, afterMark.bucket);
    const markCreated = markBucket.filter((d) => d.before === null).map((d) => d.key).sort();
    const markDeleted = markBucket.filter((d) => d.after === null).map((d) => d.key).sort();
    const markChanged = markBucket.filter((d) => d.before !== null && d.after !== null);
    checkSeq("authorized control: mark creates final config, discards staged, touches nothing else",
      canonical(markCreated) === canonical([
        updatePrefix + "expoConfig.json", updatePrefix + "metadata.json"]) &&
        canonical(markDeleted) === canonical([
          updatePrefix + ".uploads/expoConfig.json",
          updatePrefix + ".uploads/metadata.json"]) &&
        markChanged.length === 0 &&
        afterMark.bucket[`${APP_ID}/cas/${launchHash}`]?.sha256 ===
          createHash("sha256").update(bundleContent).digest("hex"),
      "created=" + markCreated.join(",") + " deleted=" + markDeleted.join(",") +
        " changed=" + markChanged.map((d) => d.key).join(","));
    current = afterMark;

    const manifest = await judgeFetch(server.base + "/manifest", {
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
    const identityProblem = authorizedIdentityProblem({
      markedRow, updateUUID, partName: parts?.[0]?.name ?? null,
      served, launchHash, bundleContent,
    });
    checkSeq("authorized control: manifest serves exactly the new update identity",
      manifest.status === 200 && errors.length === 0 &&
        (manifest.headers.get("content-type") ?? "").includes("multipart/") &&
        identityProblem === null,
      `status ${manifest.status}, served id ${served?.id}, updateUUID ${updateUUID}` +
        (identityProblem ? "; " + identityProblem : ""));
    // Null-identity mutations: every equality above held for null ===
    // null before; each must now be rejected by the same predicate.
    for (const [label, mutated] of [
      ["null DB update_uuid + null mark UUID + null served id", {
        markedRow: { ...markedRow, update_uuid: null },
        updateUUID: null, partName: "manifest",
        served: { ...served, id: null }, launchHash, bundleContent,
      }],
      ["manifest part named directive", {
        markedRow, updateUUID, partName: "directive",
        served, launchHash, bundleContent,
      }],
      ["served id is a different UUID", {
        markedRow, updateUUID, partName: "manifest",
        served: { ...served, id: "99999999-9999-4999-8999-999999999999" },
        launchHash, bundleContent,
      }],
    ]) {
      checkSeq("negative control: " + label + " is rejected",
        authorizedIdentityProblem(mutated) !== null,
        authorizedIdentityProblem(mutated) ?? "");
    }
  } finally {
    await stopServer(server);
    if (dbToken) {
      await seedTool(ctx.seedBin, ["drop-db", "--admin-url", ctx.adminURL,
        "--name", dbName, "--token", dbToken])
        .catch((error) => console.log(`  cleanup: drop ${dbName} failed: ${error.message}`));
    }
  }
}

// ---------------------------------------------------------------------------
// Stateful fault sequences against the TS server (stage 11).
//
// stateful/ sequences 1-2 drive the Go services directly; these are
// their wire-level equivalents against the port, with the same fault
// points and the same before/after state comparisons:
//
// 1. Staged-publish failure retention (stateful sequence 2, first
//    failure point): uploads are staged, a directory sits where the
//    accepted expoConfig.json belongs, and markUpdateAsUploaded must
//    fail without discarding the staged upload, without checking the
//    update, and without changing the served manifest. Removing the
//    fault and retrying the same mark must publish the same staged
//    upload.
// 2. Channel-rollout promotion rollback (stateful sequence 1): a
//    trigger fails the rollout-row delete after the channel repoint
//    executed inside the promotion transaction; the state must be
//    identical to before (no partial promotion), and the retry after
//    dropping the trigger must promote exactly.
//
// The trigger is installed in the harness-owned database only, scoped
// to the seeded rollout row, and dropped before the retry.

const SEEDED_IOS_UPDATE_UUID = "11111111-1111-4111-8111-111111111111";
const CHANNEL_ROLLOUT_ID = "55555555-5555-4555-8555-555555555555";

async function servedManifest(server) {
  const manifest = await judgeFetch(server.base + "/manifest", {
    headers: {
      "expo-app-id": APP_ID, "expo-channel-name": "production",
      "expo-platform": "ios", "expo-protocol-version": "1",
      "expo-runtime-version": "1.0.0",
    },
  });
  const bytes = Buffer.from(await manifest.arrayBuffer());
  const { parts, errors } = parseMultipartStrict(
    bytes, manifest.headers.get("content-type") ?? "");
  let served = null;
  try {
    served = parts?.length === 1 ? JSON.parse(parts[0].body.toString("utf8")) : null;
  } catch { served = null; }
  return { status: manifest.status, partName: parts?.[0]?.name ?? null, id: served?.id ?? null, errors };
}

async function faultSeqTs(ctx) {
  const L = "fault-ts";
  const checkFault = (label, ok, detail = "") => check(`${L}: ${label}`, ok, detail);
  const dbName = `judge_faultts_${process.pid}_${randomBytes(4).toString("hex")}`;
  const bucketDir = join(ctx.workDir, "fault-ts-bucket");
  let server = null;
  let dbToken = null;
  let pgClient = null;
  try {
    const created = await seedTool(ctx.seedBin,
      ["create-db", "--admin-url", ctx.adminURL, "--name", dbName]);
    dbToken = created.token;
    const databaseURL = dbURL(ctx.adminURL, dbName);
    await seedTool(ctx.seedBin, ["seed", "--db-url", databaseURL, "--expect-db", dbName, "--bucket", bucketDir]);
    server = await startServer(ctx, "ts", {
      port: await freePort(), databaseURL, bucketDir,
      workDir: ctx.workDir, label: L,
    });
    const snapshot = async () => ({
      db: await seedTool(ctx.seedBin, ["snapshot-db", "--db-url", databaseURL]),
      bucket: await seedTool(ctx.seedBin, ["snapshot-bucket", "--bucket", bucketDir]),
    });

    // --- 1. Staged-publish failure retention -------------------------
    const bundleContent = Buffer.from("// judge fault-ts bundle v2\n");
    const files = publishFiles(bundleContent);
    const granted = await publishAttempt(server.base, { apiKey: API_KEYS.valid, files });
    checkFault("staged publish: requestUploadUrl -> 200", granted.status === 200,
      `got ${granted.status} ${granted.body.slice(0, 200)}`);
    const grantedBody = JSON.parse(granted.body);
    const byPath = new Map(files.map((file) => [file.path, file]));
    for (const request of grantedBody.uploadRequests) {
      const file = byPath.get(request.filePath);
      const uploadForm = new FormData();
      uploadForm.append("file", new Blob([file.content]), request.fileName);
      const url = new URL(request.requestUploadUrl);
      const upload = await judgeFetch(server.base + url.pathname + url.search, {
        method: "PUT", body: uploadForm,
        headers: { authorization: `Bearer ${API_KEYS.valid}`, ...request.headers },
      });
      checkFault(`staged publish: upload ${request.filePath} -> 200`,
        upload.status === 200, `got ${upload.status} ${(await upload.text()).slice(0, 120)}`);
    }
    const updatePrefix = `${APP_ID}/main/1.0.0/${grantedBody.updateId}/`;
    const stagedKeys = [
      updatePrefix + ".uploads/expoConfig.json",
      updatePrefix + ".uploads/metadata.json",
    ];
    const beforeFault = await snapshot();
    checkFault("staged publish: config staged under .uploads, nothing final yet",
      stagedKeys.every((key) => beforeFault.bucket[key]) &&
        !beforeFault.bucket[updatePrefix + "expoConfig.json"] &&
        !beforeFault.bucket[updatePrefix + "metadata.json"],
      Object.keys(beforeFault.bucket).filter((key) => key.startsWith(updatePrefix)).join(", "));
    const servedBefore = await servedManifest(server);
    checkFault("staged publish: manifest still serves the seeded update",
      servedBefore.status === 200 && servedBefore.id === SEEDED_IOS_UPDATE_UUID,
      `status ${servedBefore.status}, served id ${servedBefore.id}`);

    // Fault: a directory where the accepted expoConfig.json belongs,
    // so accepting the staged config cannot complete.
    const sabotagePath = join(bucketDir, APP_ID, "main", "1.0.0",
      String(grantedBody.updateId), "expoConfig.json");
    mkdirSync(sabotagePath, { recursive: true });
    const markURL = `${server.base}/${APP_ID}/markUpdateAsUploaded/main` +
      `?platform=ios&runtimeVersion=1.0.0&updateId=${grantedBody.updateId}`;
    const failedMark = await judgeFetch(markURL, {
      method: "POST", headers: { authorization: `Bearer ${API_KEYS.valid}` },
    });
    const failedMarkBody = await failedMark.text();
    checkFault("staged publish: mark with sabotaged config destination fails",
      failedMark.status >= 400,
      `got ${failedMark.status} ${failedMarkBody.slice(0, 160)}`);
    const afterFault = await snapshot();
    const faultRow = afterFault.db.updates.find((row) => row.id === grantedBody.updateId);
    checkFault("staged publish: failed mark leaves the update unchecked",
      faultRow?.checked_at === null && faultRow?.update_uuid === null,
      JSON.stringify(faultRow ?? null));
    checkFault("staged publish: staged objects survive the failure byte-identical",
      stagedKeys.every((key) =>
        canonical(afterFault.bucket[key]) === canonical(beforeFault.bucket[key])),
      stagedKeys.map((key) => key + "=" + (afterFault.bucket[key]?.sha256 ?? "missing")).join(", "));
    const faultDbDiffs = diffDetails(beforeFault.db, afterFault.db)
      .filter((d) => d.key !== "api_keys" && d.key !== "runtime_versions");
    checkFault("staged publish: failed mark changes no DB state beyond key/runtime touches",
      faultDbDiffs.length === 0,
      faultDbDiffs.map((d) => d.key).join(", "));
    const servedAfterFault = await servedManifest(server);
    checkFault("staged publish: manifest unchanged after failed mark",
      servedAfterFault.status === 200 && servedAfterFault.id === SEEDED_IOS_UPDATE_UUID,
      `status ${servedAfterFault.status}, served id ${servedAfterFault.id}`);

    // Retry the same mark with the fault removed: the same staged
    // upload must publish.
    rmSync(sabotagePath, { recursive: true, force: true });
    const retryMark = await judgeFetch(markURL, {
      method: "POST", headers: { authorization: `Bearer ${API_KEYS.valid}` },
    });
    const retryBody = await retryMark.text();
    checkFault("staged publish: retry mark after fault removal -> 200",
      retryMark.status === 200, `got ${retryMark.status} ${retryBody.slice(0, 160)}`);
    const retryUUID = JSON.parse(retryBody).updateUUID;
    const afterRetry = await snapshot();
    const retryRow = afterRetry.db.updates.find((row) => row.id === grantedBody.updateId);
    checkFault("staged publish: retry checks exactly the staged update",
      retryRow?.checked_at !== null && retryRow?.update_uuid === retryUUID &&
        isUUID(retryUUID),
      JSON.stringify(retryRow ?? null));
    checkFault("staged publish: retry creates final config and discards staged",
      Boolean(afterRetry.bucket[updatePrefix + "expoConfig.json"]) &&
        Boolean(afterRetry.bucket[updatePrefix + "metadata.json"]) &&
        stagedKeys.every((key) => !afterRetry.bucket[key]),
      Object.keys(afterRetry.bucket).filter((key) => key.startsWith(updatePrefix)).join(", "));
    const servedAfterRetry = await servedManifest(server);
    checkFault("staged publish: manifest serves the retried update",
      servedAfterRetry.status === 200 && servedAfterRetry.id === retryUUID,
      `status ${servedAfterRetry.status}, served id ${servedAfterRetry.id}, retryUUID ${retryUUID}`);

    // --- 2. Channel-rollout promotion rollback -----------------------
    // Driven at the service level, exactly as stateful/ sequence 1
    // drives the Go service: in DB-mode community deployments the
    // permission-gated dashboard route refuses every principal by
    // design (D-17 fail-closed stub), so the HTTP route cannot reach
    // the promotion transaction. The ported RolloutService over the
    // ported Postgres repository is the same code the route would
    // call in a deployment that can verify the permission.
    const importPort = (path) => import(pathToFileURL(join(repoRoot, path)).href);
    const { initPostgresDriver, newPostgresEngine, Config } =
      await importPort("internal/database/database.ts");
    const { createPgDriverFactory } =
      await importPort("platform/postgres/pg-executor.ts");
    const { newPostgresRolloutRepository } =
      await importPort("internal/repository/rollout_postgres.ts");
    const { newRolloutService } =
      await importPort("internal/services/rollout_service.ts");
    initPostgresDriver(createPgDriverFactory());
    const engine = await newPostgresEngine(new AbortController().signal, new Config({
      connStr: databaseURL, maxConns: 2, minConns: 0,
    }));
    try {
      // endChannelRollout uses only the rollout repository (and the
      // audit recorder, left null = nobody listening, as in the
      // community wiring); the other constructor deps serve the
      // per-update paths and are not touched here.
      const rolloutService = newRolloutService(
        newPostgresRolloutRepository(engine), null, null, null);
      const serviceCtx = { signal: new AbortController().signal };
      const promote = () => rolloutService.endChannelRollout(
        serviceCtx, APP_ID, "rollout", "promote");

      const beforePromote = await snapshot();
      const rolloutRowBefore = (beforePromote.db.channel_rollouts ?? [])
        .find((row) => row.id === CHANNEL_ROLLOUT_ID);
      checkFault("rollout promotion: seeded rollout row present before fault",
        Boolean(rolloutRowBefore), JSON.stringify(rolloutRowBefore ?? null));

      // Fault injection in the harness-owned database: deleting the
      // seeded rollout row raises, after the repoint statement of
      // the same transaction has executed.
      const { default: pg } = await import("pg");
      pgClient = new pg.Client({ connectionString: databaseURL });
      await pgClient.connect();
      await pgClient.query(
        "CREATE OR REPLACE FUNCTION judge_fault_fail_rollout_delete() RETURNS trigger AS $$ " +
        "BEGIN RAISE EXCEPTION 'judge fault: rollout delete'; END; $$ LANGUAGE plpgsql");
      await pgClient.query(
        "CREATE TRIGGER judge_fault_rollout_delete BEFORE DELETE ON channel_rollouts " +
        "FOR EACH ROW WHEN (OLD.id = '" + CHANNEL_ROLLOUT_ID + "') " +
        "EXECUTE FUNCTION judge_fault_fail_rollout_delete()");
      let promoteError = null;
      try {
        await promote();
      } catch (error) {
        promoteError = error;
      }
      checkFault("rollout promotion: promote with failing delete throws the injected fault",
        promoteError !== null &&
          String(promoteError.message ?? promoteError).includes("judge fault"),
        String(promoteError?.message ?? promoteError));
      const afterFailedPromote = await snapshot();
      const promoteDiffs = [
        ...diffSnapshots(beforePromote.db, afterFailedPromote.db, "table"),
        ...diffSnapshots(beforePromote.bucket, afterFailedPromote.bucket, "object"),
      ];
      checkFault("rollout promotion: failed promote leaves state identical (no partial promotion)",
        promoteDiffs.length === 0, promoteDiffs.join("; "));

      await pgClient.query("DROP TRIGGER judge_fault_rollout_delete ON channel_rollouts");
      await pgClient.query("DROP FUNCTION judge_fault_fail_rollout_delete()");
      await pgClient.end();
      pgClient = null;
      let retryError = null;
      try {
        await promote();
      } catch (error) {
        retryError = error;
      }
      checkFault("rollout promotion: retry promote after fault removal succeeds",
        retryError === null, String(retryError?.message ?? retryError ?? ""));
      const afterPromote = await snapshot();
      const rolloutRowAfter = (afterPromote.db.channel_rollouts ?? [])
        .find((row) => row.id === CHANNEL_ROLLOUT_ID);
      const promoteDbDetails = diffDetails(beforePromote.db, afterPromote.db);
      const promoteDbDiffs = promoteDbDetails.map((d) => d.key).sort();
      const channelDetail = promoteDbDetails.find((d) => d.key === "channels");
      const channelFields = channelDetail?.removed.length === 1 &&
          channelDetail?.added.length === 1
        ? Object.keys({ ...channelDetail.removed[0], ...channelDetail.added[0] })
            .filter((field) => canonical(channelDetail.removed[0][field]) !==
              canonical(channelDetail.added[0][field])).sort()
        : null;
      checkFault("rollout promotion: retry deletes the rollout row and repoints the channel only",
        !rolloutRowAfter &&
          canonical(promoteDbDiffs) === canonical(["channel_rollouts", "channels"]) &&
          canonical(channelFields) === canonical(["branch_id"]) &&
          channelDetail.added[0].branch_id === rolloutRowBefore.rollout_branch_id,
        "changed tables: " + promoteDbDiffs.join(", ") +
          ", channel fields: " + JSON.stringify(channelFields));
    } finally {
      await engine.close().catch(() => undefined);
      initPostgresDriver(null);
    }
  } finally {
    if (pgClient) await pgClient.end().catch(() => undefined);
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

// Resolve the reference oracle binary. Clean-room contract: the oracle
// is a prebuilt binary handed to this harness (CI builds it in a
// separate job from the pinned upstream commit and passes it as an
// artifact). This harness never builds server source -- not from an
// upstream checkout, not from this tree. JUDGE_UPSTREAM_DIR, when set,
// names a directory that must already contain a prebuilt `api` binary.
function resolveOracleBin() {
  const candidates = [
    ["JUDGE_ORACLE_BIN", process.env.JUDGE_ORACLE_BIN],
    ["JUDGE_SERVER_BIN", process.env.JUDGE_SERVER_BIN],
    ["JUDGE_UPSTREAM_DIR/api",
      process.env.JUDGE_UPSTREAM_DIR
        ? join(process.env.JUDGE_UPSTREAM_DIR, "api") : null],
  ].filter(([, path]) => path);
  if (candidates.length === 0) return { problem:
    "no reference oracle binary configured: set JUDGE_ORACLE_BIN to a " +
    "prebuilt reference server binary (built separately from the pinned " +
    "upstream commit; this harness does not build server source)" };
  const [source, path] = candidates[0];
  try {
    accessSync(path, constants.X_OK);
  } catch {
    return { problem:
      source + "=" + path + " is not an executable file; the oracle must " +
      "be a prebuilt binary (this harness does not build server source)" };
  }
  console.log(`live-judge: reference oracle binary ${path} (via ${source})`);
  return { serverBin: path };
}

async function buildSeedBin(workDir) {
  // The seed tool is this repo's own test-fixture code; building it here
  // is fine and does not touch server source.
  if (process.env.JUDGE_SEED_BIN) return process.env.JUDGE_SEED_BIN;
  const go = process.env.JUDGE_GO ?? "go";
  const seedBin = join(workDir, "seed");
  console.log("live-judge: building ./scripts/judge/seed (own fixture code)");
  await execFileP(go, ["build", "-o", seedBin, "./scripts/judge/seed"]);
  return seedBin;
}

async function main() {
  const argv = process.argv.slice(2);
  const known = new Set(["--gate1", "--gate1-ts", "--seq3", "--seq3-ts", "--fault-ts"]);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length) {
    console.log("live-judge: NOT RUN - unknown option(s): " + unknown.join(" ") +
      " (known: --gate1, --gate1-ts, --seq3, --seq3-ts, --fault-ts; no option runs all)");
    process.exit(2);
  }
  const args = new Set(argv);
  const runGate1 = !args.size || args.has("--gate1");
  const runGate1Ts = !args.size || args.has("--gate1-ts");
  const runSeq3 = !args.size || args.has("--seq3");
  const runSeq3Ts = !args.size || args.has("--seq3-ts");
  const runFaultTs = !args.size || args.has("--fault-ts");
  if (!runGate1 && !runGate1Ts && !runSeq3 && !runSeq3Ts && !runFaultTs) {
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
  const adminProblem = validateAdminURL(adminURL);
  if (adminProblem) {
    console.log("live-judge: NOT RUN - " + adminProblem);
    process.exit(2);
  }
  const oracle = resolveOracleBin();
  if (oracle.problem) {
    console.log("live-judge: NOT RUN - " + oracle.problem);
    process.exit(2);
  }
  const workDir = mkdtempSync(join(tmpdir(), "judge-live-"));
  console.log(`live-judge: work dir ${workDir}`);
  try {
    const serverBin = oracle.serverBin;
    const seedBin = await buildSeedBin(workDir);
    const ctx = { adminURL, serverBin, seedBin, workDir };
    if (runGate1) {
      const first = await gate1Cycle(ctx, 1, { negativeControls: true });
      const second = await gate1Cycle(ctx, 2);
      check("gate1 Go-vs-Go: two fresh cycles produce identical results",
        canonical(first) === canonical(second),
        first.length + " cases compared");
    }
    if (runGate1Ts) {
      // The 32-case differential with the port as side B. Two fresh
      // cycles, identical per-case results, same as Go-vs-Go: a
      // one-off pass does not prove the sequence is deterministic
      // against the TS server either.
      const first = await gate1Cycle(ctx, 1, { kinds: ["go", "ts"] });
      const second = await gate1Cycle(ctx, 2, { kinds: ["go", "ts"] });
      check("gate1 Go-vs-TS: two fresh cycles produce identical results",
        canonical(first) === canonical(second),
        first.length + " cases compared");
    }
    if (runSeq3) {
      await seq3(ctx, "go");
    }
    if (runSeq3Ts) {
      await seq3(ctx, "ts");
    }
    if (runFaultTs) {
      await faultSeqTs(ctx);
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
