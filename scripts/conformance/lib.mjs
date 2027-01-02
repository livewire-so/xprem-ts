// Shared helpers for the stage-6 conformance harnesses.
//
// Every harness in this directory treats the server as a black box:
// it spawns a public entry point (node cmd/api/main.ts, bun
// cmd/api/bun.ts, a prebuilt Go binary, an emulator wrapping an edge
// entry) or attaches to a base URL, and judges only wire behaviour
// plus the state a second server can observe through the same
// Postgres database and bucket directory. Nothing here imports the
// composition root, so these harnesses keep working while cmd/api
// wiring changes underneath them.
//
// Exit-code contract shared by every harness CLI:
//   0  every executed check passed
//   1  at least one check failed
//   2  NOT RUN (required configuration missing; never a pass)

import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMultipartStrict } from "../judge/blackbox.mjs";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The eoas CLI is not carried in this repo. Harnesses drive the
// upstream npm package at the tracked upstream release (UPSTREAM.md)
// -- the exact CLI users run. EOAS_BIN overrides the binary (CI
// installs eoas@<tracked> into /tmp and points here); without it,
// npx fetches the same pinned version.
export function eoasCommand() {
  if (process.env.EOAS_BIN) return { command: process.env.EOAS_BIN, prefix: [] };
  const upstream = readFileSync(join(repoRoot, "UPSTREAM.md"), "utf8");
  const m = /Tracked upstream release: `v([^`]+)`/.exec(upstream);
  if (!m) throw new Error("UPSTREAM.md has no tracked upstream release");
  return { command: "npx", prefix: ["--yes", `eoas@${m[1]}`] };
}

// Seed identity. Must match scripts/judge/livekit/livekit.go and
// scripts/judge/live.mjs: the seed tool creates this app/channel/
// branch/runtime, the fixture signing keys (main + secondary), and
// API keys with these test-only plaintexts.
export const APP_ID = "00000000-0000-4000-8000-000000000001";
export const OTHER_APP_ID = "00000000-0000-4000-8000-000000000002";
export const CHANNEL = "production";
export const BRANCH = "main";
export const RUNTIME = "1.0.0";
export const SEEDED_IOS_UPDATE_UUID = "11111111-1111-4111-8111-111111111111";
export const API_KEYS = {
  valid: "eoo_" + "1".repeat(64),
  revoked: "eoo_" + "2".repeat(64),
  otherApp: "eoo_" + "3".repeat(64),
  wrong: "eoo_" + "9".repeat(64),
};

// Test-only server environment, mirroring scripts/judge/live.mjs so a
// database seeded for the judge is interchangeable with one seeded
// here, including the fixed public BASE_URL the frozen black-box
// fixture pins asset URLs to. Upload URLs are minted under it; the
// publish flow rewrites only their origin to the listening socket,
// exactly as the judge does.
export const SERVER_ENV = {
  JWT_SECRET: "judge-jwt-secret-test-only",
  DB_KEYS_MASTER_KEY_B64: "anVkZ2UtbWFzdGVyLWtleS0zMi1ieXRlcy10ZXN0ISE=",
  ADMIN_EMAIL: "judge-admin@example.com",
  // Must satisfy the dashboard password policy the first-admin
  // migration enforces (upper, lower, digit, special, >= 8).
  ADMIN_PASSWORD: "Judge-admin-password-1!",
  STORAGE_MODE: "local",
  CACHE_MODE: "local",
  BIND_TO_ADDRESS: "127.0.0.1",
  DISABLE_TELEMETRY: "true",
  DISABLE_DEVICE_TELEMETRY: "true",
  SKIP_LEGACY_APP_ID_FALLBACK: "true",
  DB_MAX_CONNS: "10",
  DB_MIN_CONNS: "1",
};

export class Checker {
  constructor(label) {
    this.label = label;
    this.failures = [];
    this.count = 0;
  }

  check(name, ok, detail = "") {
    this.count++;
    console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) this.failures.push(name + (detail ? ": " + detail : ""));
    return ok;
  }

  // Returns the process exit code for the harness.
  finish() {
    if (this.failures.length) {
      console.log(
        `${this.label}: FAILED ${this.failures.length}/${this.count} checks: ` +
          this.failures.join("; "),
      );
      return 1;
    }
    console.log(`${this.label}: passed (${this.count} checks)`);
    return 0;
  }
}

export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      args[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      args[arg.slice(2)] = argv[++i];
    } else {
      args[arg.slice(2)] = "true";
    }
  }
  return args;
}

export function notRun(label, reason) {
  console.log(`${label}: NOT RUN — ${reason}`);
  console.log(`${label}: this is not a pass.`);
  return 2;
}

// Self-test knobs (CONFORMANCE_READY_KIND=go,
// CONFORMANCE_MIXED_TS_KIND=go, eoas-e2e --runtime go) substitute
// the Go oracle for the TS server to validate a harness. They are
// local-only: under CI a substituted run would be indistinguishable
// from TS evidence in a green check, so the harness refuses
// (exit 2, the NOT RUN code) instead of running. Returns the exit
// code to return, or null when the knob may proceed.
export function selfTestGuard(label, knob) {
  const ci = process.env.CI;
  if (ci !== undefined && ci !== "" && ci !== "false") {
    console.log(
      `${label}: REFUSED — ${knob} is a local self-test knob and CI is set; ` +
        "a Go-substituted run must never stand as TS evidence.",
    );
    return 2;
  }
  return null;
}

// An unknown server kind is a configuration error, never a silent
// fall back to node: a typo'd knob would otherwise run a different
// server than the operator asked for and report it as that run.
// Returns the exit code to return, or null when the kind is valid.
export function kindGuard(label, knob, kind, allowed) {
  if (!allowed.includes(kind)) {
    console.log(
      `${label}: REFUSED — ${knob} must be ${allowed.join("|")}, got ${kind}.`,
    );
    return 2;
  }
  return null;
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function fetchBounded(url, options = {}) {
  return fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
    ...options,
  });
}

// Inherited deployment configuration must never leak into a harness
// server: a stray CACHE_MODE=redis or EXPO_APP_ID from the caller's
// shell would silently change what is being judged.
const SCRUB_PREFIXES =
  /^(EXPO_|REDIS_|CACHE_|CLICKHOUSE_|PROMETHEUS_|AWS_|GCS_|AZURE_|S3_|CDN_|CLOUDFRONT_|DB_|LOCAL_BUCKET_|BASE_URL$|JWT_SECRET$|ADMIN_)/;

export function serverEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (SCRUB_PREFIXES.test(key)) delete env[key];
  }
  return { ...env, ...SERVER_ENV, ...extra };
}

function tail(path, lines = 40) {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "<no log>";
  }
}

// Spawn a long-lived process with output to a log file. stop() sends
// SIGTERM, waits, then SIGKILLs; the log tail is attached to boot
// failures so a red CI job is diagnosable without artifacts.
export function spawnManaged(command, args, { cwd = repoRoot, env, label, workDir }) {
  const logPath = join(workDir, `${label}.log`);
  const logStream = createWriteStream(logPath);
  const proc = spawn(command, args, {
    cwd,
    env: env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  proc.stdout.pipe(logStream);
  proc.stderr.pipe(logStream);
  let exited = null;
  proc.once("exit", (code, signal) => {
    exited = { code, signal };
  });
  return {
    proc,
    logPath,
    label,
    exited: () => exited,
    logTail: () => tail(logPath),
    async stop() {
      if (exited) return;
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        proc.kill("SIGTERM");
      }
      await Promise.race([
        new Promise((resolve) => proc.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 8_000)),
      ]);
      if (!exited) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          proc.kill("SIGKILL");
        }
        await new Promise((resolve) => proc.once("exit", resolve));
      }
    },
  };
}

// Poll a probe path until it answers with the wanted status, the
// process dies, or the deadline passes. Returns the last status seen
// (null when nothing ever answered).
export async function waitForStatus(managed, base, path, wanted, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (managed?.exited()) {
      throw new Error(
        `${managed.label} exited during boot (${JSON.stringify(managed.exited())}); log tail:\n${managed.logTail()}`,
      );
    }
    try {
      const response = await fetchBounded(base + path, {
        signal: AbortSignal.timeout(2_000),
      });
      last = response.status;
      await response.arrayBuffer().catch(() => undefined);
      if (last === wanted) return last;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return last;
}

export function makeWorkDir(label) {
  return mkdtempSync(join(tmpdir(), `conformance-${label}-`));
}

export function removeWorkDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

// --- Seeded database lifecycle (judge seed tool) -------------------
//
// The seed tool is this repo's own fixture code (scripts/judge/seed).
// Databases are created exclusively by the harness run and dropped
// only with the ownership token from creation, exactly as in
// scripts/judge/live.mjs: a harness can never seed into or destroy a
// database it did not create.

export function validateAdminURL(adminURL) {
  let url;
  try {
    url = new URL(adminURL);
  } catch {
    return "admin URL is not a valid URL";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return "admin URL scheme must be postgres";
  }
  for (const key of url.searchParams.keys()) {
    if (/^(dbname|database)$/i.test(key)) {
      return `admin URL carries a ${key} query parameter, which would override the path database; refusing ambiguous target`;
    }
  }
  if (!url.pathname || url.pathname === "/") {
    return "admin URL must name a maintenance database in its path";
  }
  return null;
}

export function dbURLFor(adminURL, name) {
  const url = new URL(adminURL);
  url.pathname = "/" + name;
  return url.toString();
}

function execFileP(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd: repoRoot, maxBuffer: 64 << 20, ...options },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
        } else resolve({ stdout, stderr });
      },
    );
  });
}

export { execFileP };

export async function seedTool(seedBin, args) {
  const { stdout } = await execFileP(seedBin, args, {
    env: { ...process.env, ...SERVER_ENV, BASE_URL: "http://judge.invalid:3000" },
  });
  return JSON.parse(stdout);
}

// Create + seed one owned database and bucket directory. The caller
// owns cleanup via dropSeeded().
export async function createSeeded({ seedBin, adminURL, workDir, label }) {
  const problem = validateAdminURL(adminURL);
  if (problem) throw new Error(problem);
  const dbName =
    `conformance_${label.replace(/[^a-z0-9_]/gi, "_")}_${process.pid}_` +
    randomBytes(4).toString("hex");
  const bucketDir = join(workDir, `${label}-bucket`);
  const created = await seedTool(seedBin, [
    "create-db",
    "--admin-url",
    adminURL,
    "--name",
    dbName,
  ]);
  const databaseURL = dbURLFor(adminURL, dbName);
  try {
    await seedTool(seedBin, [
      "seed",
      "--db-url",
      databaseURL,
      "--expect-db",
      dbName,
      "--bucket",
      bucketDir,
    ]);
  } catch (error) {
    await seedTool(seedBin, [
      "drop-db",
      "--admin-url",
      adminURL,
      "--name",
      dbName,
      "--token",
      created.token,
    ]).catch(() => undefined);
    throw error;
  }
  return { dbName, databaseURL, bucketDir, token: created.token };
}

export async function dropSeeded({ seedBin, adminURL }, seeded) {
  if (!seeded) return;
  await seedTool(seedBin, [
    "drop-db",
    "--admin-url",
    adminURL,
    "--name",
    seeded.dbName,
    "--token",
    seeded.token,
  ]).catch((error) =>
    console.log(`  cleanup: drop ${seeded.dbName} failed: ${error.message}`),
  );
}

// --- Server processes ----------------------------------------------

// Start one server process against a seeded database/bucket and wait
// for /ready. kind: "node" | "bun" | "go". The Go binary is supplied
// prebuilt by the caller (CI builds it from the pinned upstream in a
// separate job, as in judge.yml); this harness never builds server
// source. Returns null fields plus lastReadyStatus when the server
// stays in the boot state, so callers can record that fact instead of
// hanging: a TS entry whose composition root is not wired yet
// answers /hc 200 and /ready 503 forever, by design.
export async function startSeededServer({
  kind,
  goBin,
  seeded,
  workDir,
  label,
  readyTimeoutMs = 90_000,
  extraEnv = {},
  // The default BASE_URL is the judge's fixed invalid host (frozen
  // black-box fixture). Harnesses driving a real client that
  // validates upload URLs (eoas publish refuses non-HTTPS
  // non-loopback upload origins) need the server to mint URLs under
  // its own loopback origin instead.
  selfBaseURL = false,
}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = serverEnv({
    PORT: String(port),
    BASE_URL: selfBaseURL ? base : "http://judge.invalid:3000",
    DB_URL: seeded.databaseURL,
    LOCAL_BUCKET_BASE_PATH: seeded.bucketDir,
    ...extraEnv,
  });
  if (kind !== "go" && kind !== "bun" && kind !== "node") {
    throw new Error(`unknown seeded server kind: ${kind}`);
  }
  const command =
    kind === "go"
      ? [goBin, []]
      : kind === "bun"
        ? ["bun", ["cmd/api/bun.ts"]]
        : ["node", ["cmd/api/main.ts"]];
  const managed = spawnManaged(command[0], command[1], {
    env,
    label,
    workDir,
  });
  const hcStatus = await waitForStatus(managed, base, "/hc", 200, 30_000);
  const readyStatus =
    hcStatus === 200
      ? await waitForStatus(managed, base, "/ready", 200, readyTimeoutMs)
      : null;
  return { ...managed, base, port, hcStatus, readyStatus };
}

// --- Publish / manifest / rollback wire flow -----------------------
//
// The same request sequence the eoas CLI drives (requestUploadUrl ->
// PUT each upload -> markUpdateAsUploaded), with file shapes copied
// from the judge's authorized-publish control. Content is unique per
// call so a stale cache or a previous run can never satisfy the
// identity assertions by accident.

function blobHash(content) {
  return createHash("sha256").update(content).digest("base64url");
}

function manifestKey(content) {
  return createHash("md5").update(content).digest("hex");
}

export function publishFiles(bundleContent) {
  const assetContent = Buffer.from("conformance-asset-png-bytes\x89PNG\r\n", "latin1");
  const metadata = Buffer.from(
    JSON.stringify({
      version: 0,
      bundler: "metro",
      fileMetadata: {
        ios: {
          bundle: `bundles/ios-${manifestKey(bundleContent)}.js`,
          assets: [{ path: `assets/${manifestKey(assetContent)}`, ext: "png" }],
        },
        android: { bundle: "", assets: [] },
      },
    }),
  );
  const expoConfig = Buffer.from(
    JSON.stringify({
      name: "conformance-app",
      slug: "conformance-app",
      version: "1.0.0",
      runtimeVersion: RUNTIME,
    }),
  );
  const files = [
    {
      path: `bundles/ios-${manifestKey(bundleContent)}.js`,
      content: bundleContent,
      role: "launch",
      ext: "js",
    },
    {
      path: `assets/${manifestKey(assetContent)}`,
      content: assetContent,
      role: "asset",
      ext: "png",
    },
    { path: "metadata.json", content: metadata, role: "config" },
    { path: "expoConfig.json", content: expoConfig, role: "config" },
  ];
  return files.map((file) => ({
    ...file,
    hash: blobHash(file.content),
    key: file.role === "config" ? undefined : manifestKey(file.content),
  }));
}

export async function publishUpdate(base, { apiKey = API_KEYS.valid, label }) {
  const bundleContent = Buffer.from(
    `// conformance bundle ${label} ${randomBytes(8).toString("hex")}\n`,
  );
  const files = publishFiles(bundleContent);
  const auth = { authorization: `Bearer ${apiKey}` };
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
  if (grant.status !== 200) {
    throw new Error(`requestUploadUrl -> ${grant.status} ${grantBody.slice(0, 200)}`);
  }
  const granted = JSON.parse(grantBody);
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const request of granted.uploadRequests) {
    const file = byPath.get(request.filePath);
    if (!file) throw new Error(`upload request for unknown file ${request.filePath}`);
    const form = new FormData();
    form.append("file", new Blob([file.content]), request.fileName);
    // Upload URLs are minted under BASE_URL; rewrite only the origin
    // so the harness also works against a server whose public URL is
    // not its loopback socket (the judge's fixed invalid host).
    const url = new URL(request.requestUploadUrl);
    const upload = await fetchBounded(base + url.pathname + url.search, {
      method: "PUT",
      body: form,
      headers: { ...auth, ...request.headers },
    });
    if (upload.status !== 200) {
      throw new Error(
        `upload ${request.filePath} -> ${upload.status} ${(await upload.text()).slice(0, 200)}`,
      );
    }
    await upload.arrayBuffer().catch(() => undefined);
  }
  const mark = await fetchBounded(
    `${base}/${APP_ID}/markUpdateAsUploaded/${BRANCH}?platform=ios&runtimeVersion=${RUNTIME}&updateId=${granted.updateId}`,
    { method: "POST", headers: auth },
  );
  const markBody = await mark.text();
  if (mark.status !== 200) {
    throw new Error(`markUpdateAsUploaded -> ${mark.status} ${markBody.slice(0, 200)}`);
  }
  return {
    updateId: granted.updateId,
    updateUUID: JSON.parse(markBody).updateUUID,
    launchHash: blobHash(bundleContent),
    launchKey: manifestKey(bundleContent),
  };
}

// Fetch the iOS manifest for the seeded channel and classify the
// single multipart part: an update manifest, a directive, or
// something else. Parsing is the judge's strict parser, so framing
// defects surface here too.
// A rollback directive is only served to a client that reports an
// embedded update id and a current update id different from it
// (otherwise the answer is noUpdateAvailable, and without the
// embedded id it is a 400). Callers asserting a directive pass the
// UUID of the update being rolled back from as currentUpdateId.
export const EMBEDDED_UPDATE_UUID = "22222222-2222-4222-8222-222222222222";

export async function fetchManifest(base, { currentUpdateId } = {}) {
  const response = await fetchBounded(base + "/manifest", {
    headers: {
      "expo-app-id": APP_ID,
      "expo-channel-name": CHANNEL,
      "expo-platform": "ios",
      "expo-protocol-version": "1",
      "expo-runtime-version": RUNTIME,
      "expo-embedded-update-id": EMBEDDED_UPDATE_UUID,
      "expo-current-update-id": currentUpdateId ?? EMBEDDED_UPDATE_UUID,
    },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const { parts, errors } = parseMultipartStrict(
    bytes,
    response.headers.get("content-type") ?? "",
  );
  let json = null;
  if (parts?.length === 1) {
    try {
      json = JSON.parse(parts[0].body.toString("utf8"));
    } catch {
      json = null;
    }
  }
  return {
    status: response.status,
    partName: parts?.length === 1 ? parts[0].name : null,
    framingErrors: errors,
    json,
  };
}

export async function rollback(base, { apiKey = API_KEYS.valid } = {}) {
  const response = await fetchBounded(
    `${base}/${APP_ID}/rollback/${BRANCH}?platform=ios&runtimeVersion=${RUNTIME}&commitHash=conformance`,
    { method: "POST", headers: { authorization: `Bearer ${apiKey}` } },
  );
  return { status: response.status, body: await response.text() };
}

export async function republish(base, updateId, { apiKey = API_KEYS.valid } = {}) {
  const response = await fetchBounded(
    `${base}/${APP_ID}/republish/${BRANCH}?platform=ios&runtimeVersion=${RUNTIME}&updateId=${updateId}`,
    { method: "POST", headers: { authorization: `Bearer ${apiKey}` } },
  );
  return { status: response.status, body: await response.text() };
}

// Key registry for the judge black-box sequence, from the fixture
// signing keys (test-only, public by design).
export function fixtureKeyRegistry() {
  const fixture = JSON.parse(
    readFileSync(join(repoRoot, "scripts/judge/fixtures/signing.json"), "utf8"),
  );
  return fixture.keys.map((key) => ({
    appId: APP_ID,
    keyid: key.keyId,
    publicKeyPem: key.publicSpkiPem,
  }));
}
