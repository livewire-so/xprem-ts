// Composition-root smoke tests: the shared Go startup sequence
// (cmd/api/compose.ts) against a real local bucket in a temp
// directory, stateless mode, no Postgres and no Redis server.
// Failure cases pin the fail-fast semantics the entry points rely
// on: config fatals throw (edge never-ready shape), CACHE_MODE=
// redis without a socket adapter refuses instead of falling back
// to local (D-18), and local storage without a filesystem refuses.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resetAppsForTest } from "../../config/apps.ts";
import { resetConfigForTest } from "../../config/config.ts";
import {
  resetBucketDepsForTest,
  resetBucketInstance,
} from "../../internal/bucket/bucket.ts";
import { clearRegisteredMigrations } from "../../internal/bucketmigration/registry.ts";
import { resetBucketMigrationForTest } from "../../internal/bucketmigration/runner.ts";
import { resetCacheForTest } from "../../internal/cache/cache.ts";
import {
  resetCdnDepsForTest,
  resetCdnInstance,
} from "../../internal/cdn/cdn.ts";
import { resetKeyStoreDepsForTest } from "../../internal/keyStore/keyStore.ts";
import {
  resetMetricsForTest,
  resetRegistryForTest,
} from "../../internal/metrics/metrics.ts";
import { resetObjectStoreForTest } from "../../internal/objectstore/store.ts";
import { resetServicesDepsForTest } from "../../internal/services/request_context.ts";
import {
  nodeLocalFileSystem,
  nodeMigrationFs,
  nodeReadFile,
  nodeReadFileOrNull,
} from "../../platform/node/localFs.ts";
import {
  initVersion,
  version as buildVersion,
} from "../../internal/version/version.ts";
import { UNKNOWN_REQUEST_CONTEXT, createApp } from "./boot.ts";
import {
  apiKeyProbeAllows,
  composeApp,
  redactDbUrlForLog,
  resetComposeForTest,
  versionFromEnv,
} from "./compose.ts";
import type { ComposeDeps } from "./compose.ts";

// Package singletons are process-global by design (Go package
// state); each composition in this file starts from the pre-init
// state a fresh process would have.
function resetAll(): void {
  resetComposeForTest();
  resetConfigForTest();
  resetAppsForTest();
  resetCacheForTest();
  resetBucketInstance();
  resetBucketDepsForTest();
  resetObjectStoreForTest();
  resetCdnInstance();
  resetCdnDepsForTest();
  resetRegistryForTest();
  resetMetricsForTest();
  resetServicesDepsForTest();
  resetKeyStoreDepsForTest();
  resetBucketMigrationForTest();
  clearRegisteredMigrations();
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicB64 = Buffer.from(
  publicKey.export({ type: "spki", format: "pem" }) as string,
).toString("base64");
const privateB64 = Buffer.from(
  privateKey.export({ type: "pkcs8", format: "pem" }) as string,
).toString("base64");

function statelessEnv(bucketPath: string): Record<string, string> {
  return {
    JWT_SECRET: "test-secret",
    STORAGE_MODE: "local",
    LOCAL_BUCKET_BASE_PATH: bucketPath,
    EXPO_APP_ID: "test-app",
    EXPO_ACCESS_TOKEN: "test-token",
    KEYS_STORAGE_TYPE: "environment",
    PUBLIC_EXPO_KEY_B64: publicB64,
    PRIVATE_EXPO_KEY_B64: privateB64,
  };
}

function deps(env: Record<string, string>): ComposeDeps {
  return {
    env: (key) => env[key] ?? "",
    loadDotenv: () => true,
    jobsHost: "enqueue-only",
    localFs: nodeLocalFileSystem,
    migrationFs: nodeMigrationFs,
    readFile: nodeReadFile,
    readFileOrNull: nodeReadFileOrNull,
    cwd: () => process.cwd(),
  };
}

test("stateless local composition serves /hc and /ready", async () => {
  resetAll();
  const bucketPath = await mkdtemp(join(tmpdir(), "compose-test-"));
  try {
    const env = { ...statelessEnv(bucketPath), USE_DASHBOARD: "true" };
    const app = createApp(() => composeApp(deps(env)));
    await app.ready;
    assert.equal(app.isReady(), true);
    const hc = await app.fetch(
      new Request("http://x/hc"),
      UNKNOWN_REQUEST_CONTEXT,
    );
    assert.equal(hc.status, 200);
    const ready = await app.fetch(
      new Request("http://x/ready"),
      UNKNOWN_REQUEST_CONTEXT,
    );
    assert.equal(ready.status, 200);
    // No dashboardAssets dep is injected: the composition default is
    // the build-time embedded dashboard, the same source every
    // entry point serves. Index and env.js revalidate; the hashed
    // bundle the index references is immutable.
    const index = await app.fetch(
      new Request("http://x/dashboard/"),
      UNKNOWN_REQUEST_CONTEXT,
    );
    assert.equal(index.status, 200);
    assert.equal(index.headers.get("cache-control"), "no-cache");
    const indexHtml = await index.text();
    assert.match(indexHtml, /<base href="\/dashboard\/">/);
    const hashed = indexHtml.match(/assets\/index-[A-Za-z0-9_-]{8}\.js/);
    assert.notEqual(hashed, null);
    const bundle = await app.fetch(
      new Request(`http://x/dashboard/${hashed?.[0]}`),
      UNKNOWN_REQUEST_CONTEXT,
    );
    assert.equal(bundle.status, 200);
    assert.equal(
      bundle.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.ok((await bundle.arrayBuffer()).byteLength > 100_000);
    const envJs = await app.fetch(
      new Request("http://x/dashboard/env.js"),
      UNKNOWN_REQUEST_CONTEXT,
    );
    assert.equal(envJs.status, 200);
    assert.equal(envJs.headers.get("cache-control"), "no-cache");
    assert.match(await envJs.text(), /^window\.env = /);
    await app.shutdown();
  } finally {
    await rm(bucketPath, { recursive: true, force: true });
  }
});

test("versionFromEnv stamps only a non-blank XPREM_VERSION", () => {
  // Absent/blank keeps the "development" default: entry points pass
  // undefined and initVersion is never called.
  assert.equal(versionFromEnv(() => ""), undefined);
  assert.equal(versionFromEnv(() => "   "), undefined);
  const env: Record<string, string> = { XPREM_VERSION: "v1.2.3" };
  assert.equal(versionFromEnv((key) => env[key] ?? ""), "v1.2.3");
  // Only the version key is read, never a lookalike.
  assert.equal(
    versionFromEnv((key) => (key === "VERSION" ? "v9.9.9" : "")),
    undefined,
  );
});

test("compose stamps deps.version into the version module", async () => {
  resetAll();
  const bucketPath = await mkdtemp(join(tmpdir(), "compose-test-"));
  try {
    const stamped = deps(statelessEnv(bucketPath));
    stamped.version = "v9.9.9-test";
    const app = createApp(() => composeApp(stamped));
    await app.ready;
    assert.equal(buildVersion, "v9.9.9-test");
    await app.shutdown();
  } finally {
    initVersion("development");
    await rm(bucketPath, { recursive: true, force: true });
  }
});

test("apiKeyProbeAllows interprets F-1 probe rows fail-closed", () => {
  // Zero rows: unknown or revoked key.
  assert.equal(apiKeyProbeAllows([]), false);
  // The unrestricted LEFT JOIN shape: one NULL-pattern row.
  assert.equal(apiKeyProbeAllows([{ allowedIps: null, pattern: null }]), true);
  assert.equal(apiKeyProbeAllows([{ allowedIps: [], pattern: null }]), true);
  // IP restriction present, with or without a branch rule.
  assert.equal(
    apiKeyProbeAllows([{ allowedIps: ["203.0.113.0/24"], pattern: null }]),
    false,
  );
  // Branch rule present (one row per rule).
  assert.equal(
    apiKeyProbeAllows([{ allowedIps: null, pattern: "release/*" }]),
    false,
  );
  // Mixed rows: one unrestricted-looking row cannot launder a
  // restriction row.
  assert.equal(
    apiKeyProbeAllows([
      { allowedIps: null, pattern: null },
      { allowedIps: null, pattern: "release/*" },
    ]),
    false,
  );
  assert.equal(
    apiKeyProbeAllows([
      { allowedIps: [], pattern: null },
      { allowedIps: ["203.0.113.0/24"], pattern: "release/*" },
    ]),
    false,
  );
});

test("CACHE_MODE=redis without a socket adapter refuses (D-18)", async () => {
  resetAll();
  const bucketPath = await mkdtemp(join(tmpdir(), "compose-test-"));
  try {
    const env = { ...statelessEnv(bucketPath), CACHE_MODE: "redis" };
    await assert.rejects(composeApp(deps(env)), /D-18/);
  } finally {
    await rm(bucketPath, { recursive: true, force: true });
  }
});

test("missing JWT_SECRET is a config fatal before composition", async () => {
  resetAll();
  const bucketPath = await mkdtemp(join(tmpdir(), "compose-test-"));
  try {
    const env = statelessEnv(bucketPath);
    delete env.JWT_SECRET;
    await assert.rejects(composeApp(deps(env)), /JWT_SECRET not set/);
  } finally {
    await rm(bucketPath, { recursive: true, force: true });
  }
});

test("local storage without a filesystem refuses", async () => {
  resetAll();
  const bucketPath = await mkdtemp(join(tmpdir(), "compose-test-"));
  try {
    const noFs = deps(statelessEnv(bucketPath));
    delete noFs.localFs;
    await assert.rejects(composeApp(noFs), /requires a filesystem/);
  } finally {
    await rm(bucketPath, { recursive: true, force: true });
  }
});

test("redactDbUrlForLog masks credentials, keeps the shape", () => {
  assert.equal(
    redactDbUrlForLog("postgres://user:s3cret@db.example.com:5432/app?sslmode=require"),
    "postgres://***@db.example.com:5432/app?sslmode=require",
  );
  assert.equal(
    redactDbUrlForLog("postgres://db.example.com/app?password=s3cret&sslmode=require"),
    "postgres://db.example.com/app?password=***&sslmode=require",
  );
  assert.equal(
    redactDbUrlForLog("host=db.example.com user=app password='s3 cret' dbname=app"),
    "host=db.example.com user=app password=*** dbname=app",
  );
  assert.equal(
    redactDbUrlForLog("postgres://db.example.com/app"),
    "postgres://db.example.com/app",
  );
});
