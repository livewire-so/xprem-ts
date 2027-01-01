// Shared composition root for every entry point in this directory:
// the Go startup sequence (cmd/api/main.go init + main, then
// internal/router/wire.go InitDependencies) expressed once, with
// the platform pieces injected by each entry point. Entry points
// stay thin: they supply the environment, the dotenv loader, the
// Postgres driver factory, the Redis socket adapter (or its
// absence, which is the D-18 refusal), filesystem seams, and the
// jobs host shape; everything else — config validation order,
// metrics, bucket migrations under their lock, database vs
// stateless selection, object store, cache, key store, services,
// router, cleanup — is wired here in Go's order.
//
// Failure semantics mirror Go: config fatals exit through the
// injected exit (Node/Bun) or throw FatalExitError (edge, where
// readiness never flips and /hc stays 200); bucket-migration and
// dependency failures reject the composition promise, which the
// Node/Bun entries turn into the Go log.Fatalf exit and the edge
// entries log once per isolate while staying in the boot probe
// shape. Nothing here claims readiness early: the router is built
// last and the boot handler swaps only when this resolves.

import { listAppIds, loadAppsFromFlatEnv } from "../../config/apps.ts";
import {
  configLogger,
  getDbUrl,
  getEnv,
  isBundleDiffingCdnRedirect,
  initConfigDefaults,
  isConfigInitialized,
  isDeviceTelemetryDisabled,
  isServerTelemetryDisabled,
  isTestMode,
  loadConfig,
  validateMasterKey,
  type ConfigLogger,
} from "../../config/config.ts";
import {
  bytesReader,
  initBucketDeps,
  requireBucket,
  requireObjectStore,
  requireReader,
  type Bucket,
  type MigrationFs,
} from "../../internal/bucket/bucket.ts";
import { moveRootEntriesUnder } from "../../internal/bucket/v2_migration.ts";
import type { Bucket as MigrationBucket } from "../../internal/bucketmigration/migration.ts";
import { openSourcemapStore } from "../../internal/bucket/sourcemaps.ts";
import { ensureMigrations, initBucketMigration } from "../../internal/bucketmigration/runner.ts";
import { registerBucketMigrations } from "../../internal/bucketmigrations/migrations.ts";
import {
  getCache,
  initCache,
  resolveCacheType,
  type Cache,
} from "../../internal/cache/cache.ts";
import { createRedisClientFactory, type RedisConnect } from "../../internal/cache/redisWire.ts";
import { initCdn, resolvedType as cdnResolvedType, supportsPatchRedirect } from "../../internal/cdn/cdn.ts";
import {
  initPostgresDriver,
  isValidDbUrl,
  loadDbConfigFromEnv,
  newPostgresEngine,
  type Engine,
  type PostgresDriverFactory,
} from "../../internal/database/database.ts";
import { setEngine } from "../../internal/database/postgres/migrations/engine.ts";
import { migrateRiverSchema, newClient as newJobsClient, type Client as JobsClient } from "../../internal/jobs/client.ts";
import { checkDbKeysMasterKey, initKeyStoreDeps } from "../../internal/keyStore/keyStore.ts";
import { initMetrics } from "../../internal/metrics/metrics.ts";
import { initObjectStore } from "../../internal/objectstore/store.ts";
import type { LocalFileSystem } from "../../internal/objectstore/local.ts";
import { initAwsProvider } from "../../internal/providers/aws/aws.ts";
import { initAzureProvider } from "../../internal/providers/azure/azure.ts";
import { initExpoProvider } from "../../internal/providers/expo/expo_cache.ts";
import { initGcpProvider } from "../../internal/providers/gcp/gcp.ts";
import { initSecretManager } from "../../internal/providers/gcp/secretmanager.ts";
import {
  newBucketAppRepository,
} from "../../internal/repository/app_bucket.ts";
import { newPostgresAppRepository } from "../../internal/repository/app_postgres.ts";
import { newBucketAuthRepository } from "../../internal/repository/auth_bucket.ts";
import { newPostgresAuthRepository } from "../../internal/repository/auth_postgres.ts";
import { newBucketBlobRepository } from "../../internal/repository/blob_bucket.ts";
import { newPostgresBlobRepository } from "../../internal/repository/blob_postgres.ts";
import { newBucketBranchRepository } from "../../internal/repository/branch_bucket.ts";
import { newPostgresBranchRepository } from "../../internal/repository/branch_postgres.ts";
import { newPostgresBundlePatchRepository } from "../../internal/repository/bundle_patch_postgres.ts";
import { newBucketChannelRepository } from "../../internal/repository/channel_bucket.ts";
import { newPostgresChannelRepository } from "../../internal/repository/channel_postgres.ts";
import { newPostgresOAuthClientRepository } from "../../internal/repository/oauth_client_postgres.ts";
import { newPostgresOAuthCodeRepository } from "../../internal/repository/oauth_code_postgres.ts";
import { newPostgresRefreshTokenRepository } from "../../internal/repository/refresh_token_postgres.ts";
import { newPostgresRolloutRepository } from "../../internal/repository/rollout_postgres.ts";
import { newBucketServerInstanceRepository } from "../../internal/repository/server_instance_bucket.ts";
import { newPostgresServerInstanceRepository } from "../../internal/repository/server_instance_postgres.ts";
import { newBucketUpdateRepository } from "../../internal/repository/update_bucket.ts";
import { newPostgresUpdateRepository } from "../../internal/repository/update_postgres.ts";
import { newPostgresUserRepository } from "../../internal/repository/user_postgres.ts";
import { newRouter, scopeFromEntryContext } from "../../internal/router/router.ts";
import type { DashboardAssetsDeps } from "../../internal/router/routes_dashboard_assets.ts";
import {
  communityApiKeyAccessPolicy,
  initDependencies,
  statelessApiKeyAccessPolicy,
  type InitDependenciesDeps,
} from "../../internal/router/wire.ts";
import { initServicesDeps } from "../../internal/services/request_context.ts";
import { systemClock, type Clock } from "../../internal/types/clock.ts";
import { PortError } from "../../internal/types/errors.ts";
import { initVersion, version as buildVersion } from "../../internal/version/version.ts";
import type { CompositionRoot, FetchHandler } from "./boot.ts";

export interface ComposeDeps {
  // Live environment lookup (process env, Workers bindings, Deno
  // env). Read after dotenv loading for every config key.
  env: (key: string) => string;
  // Environment as captured before .env loading; Go computes its
  // defaults table (including the BASE_URL default) from it at
  // package initialization. Absent means env already is the
  // pre-dotenv environment (edge bindings, Bun's auto-loaded .env —
  // the recorded Bun divergence).
  preDotenvEnv?: Record<string, string | undefined>;
  // godotenv step: load .env without overriding real env values.
  // Returns false when no .env file exists (Go logs that line).
  // Edge entries return true: there is no file concept to miss.
  loadDotenv: () => boolean;
  // Process exit for config fatals (Node/Bun). Absent on edge:
  // fatals throw and readiness never flips (D-18 refusal shape).
  exit?: (code: number) => void;
  clock?: Clock;
  // Build version stamp (entry points resolve it from
  // XPREM_VERSION via versionFromEnv); absent keeps the
  // "development" default.
  version?: string;
  // Redis socket adapter. Absent refuses CACHE_MODE=redis and
  // redis-sentinel at composition init (D-18: Workers and Supabase
  // Edge are local-only; never a silent local fallback).
  redisConnect?: RedisConnect;
  // Sentinel additionally needs long-lived connections: Node/Bun
  // only (D-18). Vercel wires redisConnect with this false.
  redisSentinelAllowed?: boolean;
  // Postgres driver factory (D-4). Null/absent fails DB mode
  // closed at engine construction.
  postgresDriverFactory?: PostgresDriverFactory | null;
  // Schema + River migrations at boot (Node/Bun server runtimes,
  // Go parity). Absent on Vercel/edge: migrations are the single
  // release job's step (D-5/D-10) and boot assumes them applied.
  runDbMigrations?: (ctx: AbortSignal, engine: Engine) => Promise<void>;
  // Jobs execution host: in-process poll loop (Node/Bun) or
  // enqueue-only with pollOnce dispatched by platform cron (D-10).
  jobsHost: "in-process" | "enqueue-only";
  // Filesystem seams; absent on runtimes without a persistent FS,
  // where local storage mode then refuses instead of emulating.
  localFs?: LocalFileSystem;
  migrationFs?: MigrationFs;
  readFile?: (path: string) => Promise<Uint8Array>;
  readFileOrNull?: (
    path: string,
    signal: AbortSignal,
  ) => Promise<string | Uint8Array | null>;
  adcFilePath?: string;
  cwd?: () => string;
  dashboardAssets?: DashboardAssetsDeps;
}

// VERSION_ENV_KEY is the runtime environment variable carrying the
// build version stamp into every entry point. The Docker image sets
// it from the VERSION build arg (the git tag in release CI); hosted
// runtimes set it in project settings / bindings. It is deployment
// surface, not app config: config/config.ts never reads it, so it
// does not enter the Go config defaults table.
export const VERSION_ENV_KEY = "XPREM_VERSION";

// versionFromEnv resolves the deps.version stamp from an entry
// point's environment lookup. Absent or blank keeps the
// "development" default (initVersion is never called), which the
// local-cache bypass and cache keys branch on; a stamped release
// must therefore always carry a non-empty value.
export function versionFromEnv(
  lookup: (key: string) => string,
): string | undefined {
  const value = lookup(VERSION_ENV_KEY).trim();
  return value === "" ? undefined : value;
}

// dashboardDistPath derives the dashboard build directory from the
// entry point module's own URL: cmd/api/<entry>.ts ->
// <root>/apps/dashboard/dist. The Go derivation
// (routes_dashboard_assets.getDashboardPath) keys off the binary
// path, which for a TypeScript entry point is the Node/Bun
// interpreter, not the application root, so it would point inside
// the interpreter's install prefix in the Docker image. The module
// URL gives the same layout in a repo checkout and in the image
// (/app/cmd/api/main.ts -> /app/apps/dashboard/dist).
export function dashboardDistPath(moduleUrl: string): string {
  return decodeURIComponent(
    new URL("../../apps/dashboard/dist", moduleUrl).pathname,
  );
}

let configPhaseDone = false;

// initConfigPhase is Go's init(): capture defaults from the
// pre-dotenv environment, load .env, validate config, register
// metrics. Synchronous and fail-fast; Node/Bun entries call it
// before binding so an invalid config never binds the port, as in
// Go. composeApp calls it when the entry point did not (edge).
export function initConfigPhase(deps: ComposeDeps): void {
  // The stamp applies even when the config phase already ran: the
  // Node entry point runs this phase before .env loading (Go init
  // order), when an XPREM_VERSION that only exists in .env is not
  // visible yet, and composeApp re-enters here with the post-dotenv
  // deps before constructing any version consumer (cache, Expo
  // provider, dashboard). A real environment value (the Docker
  // image) is visible on the first call already.
  if (deps.version !== undefined) initVersion(deps.version);
  if (configPhaseDone) return;
  if (!isConfigInitialized()) {
    const preDotenv = deps.preDotenvEnv;
    let dotenvLoaded = false;
    const lookup = (key: string): string => {
      if (!dotenvLoaded && preDotenv !== undefined) {
        return preDotenv[key] ?? "";
      }
      return deps.env(key);
    };
    initConfigDefaults(lookup, {
      exit: deps.exit,
      clock: deps.clock,
    });
    loadConfig(() => {
      const loaded = deps.loadDotenv();
      dotenvLoaded = true;
      return loaded;
    });
  }
  initMetrics();
  configPhaseDone = true;
}

// resetComposeForTest returns the config-phase latch to its
// pre-init state; the package singletons have their own resets.
export function resetComposeForTest(): void {
  configPhaseDone = false;
}

function fatal(message: string): never {
  return configLogger().fatalf("%s", message);
}

// redactDbUrlForLog masks the credential parts of a database URL
// before it reaches a log line: userinfo, password query parameters,
// and keyword/value DSN password fields. Go logs the raw DB_URL on
// the invalid-URL fatal; a mistyped URL still carries the real
// password, and boot logs are routinely shipped off-box, so this is
// a deliberate hardening divergence (same direction as the BASE_URL
// userinfo redaction in internal/bucket/upload.ts).
export function redactDbUrlForLog(raw: string): string {
  return raw
    .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#]*@/u, "$1***@")
    .replace(/([?&](?:password|passwd|pwd)=)[^&#]*/giu, "$1***")
    .replace(/(^|\s)(password\s*=\s*)('[^']*'|\S+)/giu, "$1$2***");
}

// scrubDbUrl removes any verbatim copy of the configured DB URL
// from a driver error message before it is logged, replacing it
// with the redacted form.
function scrubDbUrl(message: string, dbUrl: string): string {
  if (dbUrl === "") return message;
  return message.split(dbUrl).join(redactDbUrlForLog(dbUrl));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// apiKeyProbeAllows interprets the getApiKeyAccess rows for the
// F-1 community policy: the LEFT JOIN yields one row per branch
// rule, or a single NULL-pattern row when the key has none. The
// key is allowed only when at least one row exists (zero rows is
// an unknown or revoked key) and every row proves no restriction:
// allowed_ips unset/empty and no branch-rule pattern. Any
// restriction row refuses the whole key, because this build
// cannot enforce restrictions.
export function apiKeyProbeAllows(
  rows: ReadonlyArray<{
    allowedIps: ReadonlyArray<string | null> | null;
    pattern: string | null;
  }>,
): boolean {
  if (rows.length === 0) {
    return false;
  }
  return rows.every(
    (row) =>
      (row.allowedIps === null || row.allowedIps.length === 0) &&
      row.pattern === null,
  );
}

// composeApp runs the full Go sequence after the config phase:
// seams, cache (real Redis connection when configured), bucket
// migrations under their lock, database/stateless dependencies,
// services and handlers, jobs, router. The returned handler is
// the real router; cleanup releases in reverse acquisition order.
export async function composeApp(
  deps: ComposeDeps,
): Promise<CompositionRoot> {
  initConfigPhase(deps);
  const clock = deps.clock ?? systemClock;
  const logger: ConfigLogger = configLogger();
  const ctx = new AbortController().signal;
  const cleanups: Array<() => Promise<void>> = [];
  const addCleanup = (release: () => Promise<void>): void => {
    cleanups.push(release);
  };
  const runCleanups = async (): Promise<void> => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]().catch(() => undefined);
    }
  };

  try {
    return await compose(deps, clock, logger, ctx, addCleanup, runCleanups);
  } catch (err) {
    // Go log.Fatalf runs no deferred cleanup; the exit path owns
    // the process. A rejected composition on edge must not leak a
    // pool or a jobs loop into the next invocation, so release
    // what was acquired before rethrowing.
    await runCleanups();
    throw err;
  }
}

async function compose(
  deps: ComposeDeps,
  clock: Clock,
  logger: ConfigLogger,
  ctx: AbortSignal,
  addCleanup: (release: () => Promise<void>) => void,
  runCleanups: () => Promise<void>,
): Promise<CompositionRoot> {
  // --- Composition seams (explicit init, PORTING.md section 1) ---
  initServicesDeps({ clock });
  initBucketDeps({ clock, migrationFs: deps.migrationFs });
  initObjectStore({
    clock,
    localFs: deps.localFs,
    cwd: deps.cwd,
    readFile: deps.readFileOrNull,
    adcFilePath: deps.adcFilePath,
  });
  initKeyStoreDeps({ readFile: deps.readFile });
  initCdn({ clock });
  initAwsProvider({ clock, readFile: deps.readFileOrNull });
  initAzureProvider({ clock });
  initGcpProvider({
    clock,
    readFile: deps.readFileOrNull,
    adcFilePath: deps.adcFilePath,
  });
  initSecretManager({
    clock,
    readFile: deps.readFileOrNull,
    adcFilePath: deps.adcFilePath,
  });
  initExpoProvider({ clock, version: buildVersion });
  initPostgresDriver(deps.postgresDriverFactory ?? null);

  // --- Cache: real Redis connection when configured (D-18) ---
  const cacheType = resolveCacheType();
  if (cacheType !== "local") {
    if (deps.redisConnect === undefined) {
      throw new PortError(
        `CACHE_MODE=${cacheType} is not supported on this runtime ` +
          "(D-18: local cache only here); refusing to fall back to local",
      );
    }
    if (cacheType === "redis-sentinel" && !deps.redisSentinelAllowed) {
      throw new PortError(
        "CACHE_MODE=redis-sentinel is not supported on this runtime " +
          "(D-18: Sentinel needs long-lived connections); refusing to fall back to local",
      );
    }
  }
  initCache({
    clock,
    version: buildVersion,
    redisClientFactory:
      deps.redisConnect === undefined
        ? undefined
        : createRedisClientFactory(deps.redisConnect, { clock }),
  });
  const cache: Cache | null = await getCache();
  if (cache === null) {
    throw new PortError("cache construction failed; refusing to boot");
  }
  // Acquired first, released last (cleanups run in reverse): Redis
  // connections close after jobs and the engine have drained.
  addCleanup(async () => {
    await cache.close?.();
  });

  // --- Bucket + migrations (Go main, before InitDependencies) ---
  if (getEnv("STORAGE_MODE") === "local" && deps.localFs === undefined) {
    throw new PortError(
      "STORAGE_MODE=local requires a filesystem, which this runtime " +
        "does not provide; configure s3/gcs/azure storage instead",
    );
  }
  const bucket: Bucket = requireBucket();
  registerBucketMigrations();
  initBucketMigration({ getBucket: () => migrationBucket(bucket) });
  await ensureMigrations();

  // --- Dependencies (Go wire.go InitDependencies) ---
  const telemetryEnabled = !isServerTelemetryDisabled() && !isTestMode();
  let instanceId = "";
  let wireDeps: InitDependenciesDeps;
  let jobsClient: JobsClient | null = null;
  let engineRef: Engine | null = null;
  const dbUrl = getDbUrl();

  const blobStore = bucket.blobStore;
  const updateStore = bucket.updateStore;
  const patchStore = bucket.patchStore;
  const instanceStore = bucket.instanceStore;
  if (
    blobStore === null ||
    updateStore === null ||
    patchStore === null ||
    instanceStore === null
  ) {
    throw new PortError("bucket stores are not configured");
  }

  if (dbUrl !== "") {
    if (!isValidDbUrl(dbUrl)) {
      fatal(`Invalid database URL: ${redactDbUrlForLog(dbUrl)}`);
    }
    try {
      validateMasterKey();
    } catch (err) {
      fatal(`Invalid master key configuration: ${errorMessage(err)}`);
    }
    try {
      await checkDbKeysMasterKey();
    } catch (err) {
      fatal(`The database master key cannot be read: ${errorMessage(err)}`);
    }
    logger.printf("⚙️  [CONTROL] Initializing Control Plane (DB Mode)..");
    let engine: Engine;
    try {
      engine = await newPostgresEngine(ctx, loadDbConfigFromEnv());
    } catch (err) {
      return fatal(
        `Database initialization failed: ${scrubDbUrl(errorMessage(err), dbUrl)}`,
      );
    }
    engineRef = engine;
    addCleanup(() => engine.close());
    setEngine(engine);
    if (deps.runDbMigrations !== undefined) {
      await deps.runDbMigrations(ctx, engine);
    } else {
      logger.printf(
        "🔧 [DATABASE] Schema migrations are a release-job step on this runtime (D-5); assuming them applied.",
      );
    }

    try {
      jobsClient = newJobsClient(engine, { clock });
    } catch (err) {
      return fatal(`Job system initialization failed: ${errorMessage(err)}`);
    }

    // Resolved even when telemetry is off: licensing needs the
    // instance id (the ee licensing surface itself is stubbed).
    let seedInstanceId = "";
    try {
      seedInstanceId = await instanceStore.id(ctx);
    } catch {
      seedInstanceId = "";
    }
    try {
      instanceId =
        await newPostgresServerInstanceRepository(engine).getOrCreateInstanceId(
          ctx,
          seedInstanceId,
        );
    } catch (err) {
      logger.printf(
        "⚠️  [INSTANCE] Could not resolve the server instance id, license activation and heartbeats are unavailable this run: %s",
        errorMessage(err),
      );
    }

    if (isDeviceTelemetryDisabled()) {
      logger.printf(
        "🔕 [TELEMETRY] DISABLE_DEVICE_TELEMETRY is set; nothing is recorded about a device: manifest check-ins, identity ops and telemetry batches are all dropped, and no ClickHouse connection is opened.(CLICKHOUSE_URL is ignored.)",
      );
    } else if (getEnv("CLICKHOUSE_URL") !== "") {
      // Observe/identity are ee surfaces with fail-closed stubs in
      // this build; their routes answer not-supported rather than
      // acknowledging telemetry into a void.
      logger.printf(
        "⚙️  [OBSERVE] CLICKHOUSE_URL is set, but Observe ingestion is not supported in this deployment; telemetry routes refuse explicitly.",
      );
    } else {
      logger.printf(
        "⚙️  [OBSERVE] CLICKHOUSE_URL is not set; telemetry ingestion (metrics/logs) stays disabled",
      );
    }

    // Explicit single-tenant assertion for DB mode
    // (SINGLE_TENANT_DASHBOARD=true): the operator states this
    // database serves one tenant and roles are not enforced, so
    // the dashboard may see every app and route fallbacks judge
    // principals (admin_only / any_member). Without it DB mode
    // stays fail-closed (F-2): a shared database may be
    // multi-tenant and this build cannot prove membership.
    const singleTenantDashboard =
      getEnv("SINGLE_TENANT_DASHBOARD") === "true";
    wireDeps = {
      authRepo: newPostgresAuthRepository(engine),
      blobRepo: newPostgresBlobRepository(engine),
      appRepo: newPostgresAppRepository(engine),
      userRepo: newPostgresUserRepository(engine),
      refreshTokenRepo: newPostgresRefreshTokenRepository(engine),
      oauthClientRepo: newPostgresOAuthClientRepository(engine),
      oauthCodeRepo: newPostgresOAuthCodeRepository(engine),
      branchRepo: newPostgresBranchRepository(engine),
      channelRepo: newPostgresChannelRepository(engine),
      updateRepo: newPostgresUpdateRepository(engine),
      rolloutRepo: newPostgresRolloutRepository(engine),
      bundlePatchRepo: newPostgresBundlePatchRepository(engine),
      blobStore,
      updateStore,
      patchStore,
      cache,
      jobsClient,
      dashboardAssets: deps.dashboardAssets,
      // F-1 explicit operator decision, logged below: community
      // policy. A keyed credential is allowed only when the
      // database proves no restriction rows exist for the key --
      // api_keys.allowed_ips (20260718000000) unset/empty and no
      // api_key_branch_rules rows (20260729120000); branches.protected
      // no longer authorizes keys (that migration narrowed it to a
      // delete guard), so it is not part of the proof. Zero rows
      // (unknown or revoked key) and any lookup failure refuse.
      // The read is the existing generated enforcement query; no
      // SQL is added or changed. App binding is already proven:
      // authentication resolved this key for the route's app and
      // access_cli.ts re-checks it before the policy runs.
      apiKeyAccessPolicy: communityApiKeyAccessPolicy(
        async (scope, req) => {
          const rows = await engine.queries.getApiKeyAccess(
            scope.signal,
            req.apiKeyId,
          );
          return apiKeyProbeAllows(rows);
        },
      ),
      // No appVisibility/visibleApps seam in DB mode unless the
      // operator asserts single-tenancy (above): the RBAC stub
      // stays fail-closed for dashboard principals (F-2). A shared
      // database may be multi-tenant, and this build cannot prove
      // per-app membership, so AnyViewer routes refuse dashboard
      // sessions here rather than vouching for every app.
      ...(singleTenantDashboard
        ? {
            appVisibility: async () => true,
            visibleApps: async () => ({
              restricted: false,
              visible: new Map<string, boolean>(),
            }),
            rbacSingleTenantFallbacks: true,
          }
        : {}),
    };
    logger.printf(
      "🔐 [ACCESS] API-key policy: community -- a keyed credential is allowed only when no restriction rows exist for the key; restricted keys and lookup failures are refused.",
    );
    if (singleTenantDashboard) {
      logger.printf(
        "⚠️  [ACCESS] Single-tenant assertion: SINGLE_TENANT_DASHBOARD=true vouches dashboard app visibility for every app in this database to any signed-in account, and route fallbacks apply (admin_only / any_member). This asserts the deployment serves one tenant with roles unenforced; never set it against a shared multi-tenant database.",
      );
    } else {
      logger.printf(
        "🔐 [ACCESS] Dashboard app visibility: fail-closed in DB mode (no single-tenant assertion); permission-gated dashboard actions are unavailable in community mode. Set SINGLE_TENANT_DASHBOARD=true only if this database serves one tenant.",
      );
    }
  } else {
    logger.printf("⚙️  [STATELESS] Initializing Stateless Mode (Flat-Env Mode)...");
    try {
      loadAppsFromFlatEnv();
    } catch (err) {
      fatal(
        `Invalid apps config: ${errorMessage(err)}\nSee https://mercure-technologies.gitbook.io/xprem/stateless-mode/getting-started for the stateless (flat-env) config format.`,
      );
    }
    if (telemetryEnabled) {
      try {
        instanceId = await newBucketServerInstanceRepository(
          instanceStore,
          cache,
        ).getOrCreateInstanceId(ctx);
      } catch (err) {
        logger.printf(
          "⚠️  [TELEMETRY] Could not resolve the server instance id, heartbeats stay off for this run: %s",
          errorMessage(err),
        );
      }
    }
    wireDeps = {
      authRepo: newBucketAuthRepository(),
      appRepo: newBucketAppRepository(),
      branchRepo: newBucketBranchRepository(updateStore),
      channelRepo: newBucketChannelRepository(),
      updateRepo: newBucketUpdateRepository(updateStore),
      blobRepo: newBucketBlobRepository(blobStore),
      blobStore,
      updateStore,
      patchStore,
      cache,
      jobsClient: null,
      dashboardAssets: deps.dashboardAssets,
      // Single-tenant composition: the configured app(s) are the
      // visibility evidence the fail-closed RBAC stub requires.
      // This is the explicit single-tenancy assertion F-2 requires;
      // the startup warning below names it so it is never silent.
      appVisibility: async (_scope, appId) => listAppIds().includes(appId),
      visibleApps: async () => ({
        restricted: true,
        visible: new Map(listAppIds().map((id) => [id, true])),
      }),
      // F-1 stateless arm: no database, so no restriction rows can
      // exist; the flat-env app configuration is the whole policy
      // surface and authentication is already scoped to one
      // configured app. The policy still refuses any app outside
      // the configured set (see statelessApiKeyAccessPolicy).
      apiKeyAccessPolicy: statelessApiKeyAccessPolicy((appId) =>
        listAppIds().includes(appId),
      ),
    };
    logger.printf(
      "⚠️  [ACCESS] Single-tenant assertion: stateless mode vouches dashboard app visibility for the configured app(s) to any signed-in account. This asserts the deployment serves only its configured app(s); never point it at a shared multi-tenant database. Permission-gated dashboard actions stay refused in community mode.",
    );
    logger.printf(
      "🔐 [ACCESS] API-key policy: stateless -- no restriction rows exist without a database; credentials are scoped to the configured app(s).",
    );
  }

  if (telemetryEnabled && instanceId !== "") {
    // The ee telemetry heartbeat has no clean-room implementation;
    // say so instead of logging Go's "ping enabled" line for a
    // ping that never happens.
    logger.printf(
      "📡 [TELEMETRY] Server telemetry heartbeat is not supported in this deployment; no usage ping is sent.",
    );
  }

  // --- Source maps + bundle-diffing CDN checks (Go wire.go) ---
  let sourcemapStore = null;
  try {
    sourcemapStore = await openSourcemapStore();
  } catch (err) {
    return fatal(`UPLOAD_SOURCEMAPS is enabled but ${errorMessage(err)}`);
  }
  if (sourcemapStore !== null) {
    if (sourcemapStore.sharesUpdatesLocation() && cdnResolvedType() === "generic") {
      fatal(
        "UPLOAD_SOURCEMAPS: source maps cannot share the updates bucket when CDN_BASE_URL serves it; point them at a dedicated bucket",
      );
    }
    wireDeps.sourcemapStore = sourcemapStore;
  }
  if (isBundleDiffingCdnRedirect() && !supportsPatchRedirect()) {
    fatal(
      `BUNDLE_DIFFING_CDN_REDIRECT needs a CDN with an edge that can add response headers (CloudFront or CDN_BASE_URL); resolved CDN: "${cdnResolvedType()}"`,
    );
  }

  // --- Service/handler graph + router ---
  const [container] = initDependencies(wireDeps);
  const router = newRouter(container);

  // --- Jobs host ---
  if (jobsClient !== null) {
    const client = jobsClient;
    addCleanup(() => client.stop());
    try {
      if (deps.jobsHost === "in-process") {
        if (deps.runDbMigrations !== undefined && engineRef?.db) {
          // Go jobs.Start migrates the River schema under its lock;
          // on server runtimes boot is that release step (D-10).
          await migrateRiverSchema(ctx, engineRef.db);
        }
        await client.start(ctx);
      } else {
        client.startEnqueueOnly(ctx);
      }
    } catch (err) {
      return fatal(`Job system startup failed: ${errorMessage(err)}`);
    }
  }

  const handler: FetchHandler = async (request, context) => {
    const scope = scopeFromEntryContext(request, context, {
      clock,
      logger,
      getenv: getEnv,
      waitUntil: context.waitUntil ?? null,
      cache,
    });
    return router.serve(request, scope);
  };

  return {
    handler,
    cleanup: runCleanups,
    scheduled:
      jobsClient === null
        ? undefined
        : async () => {
            // External runner: the platform invocation is what keeps
            // the isolate alive, so the cycle must not resolve until
            // the jobs it started have finished (H-1).
            await (jobsClient as JobsClient).pollOnce(
              new AbortController().signal,
              { waitForJobs: true },
            );
          },
  };
}

// migrationBucket adapts the bucket port to the bucketmigration
// package's narrower Bucket shape (history object + v2 re-path).
// The history reader is re-exposed as an async iterable with an
// explicit close, matching the migration package's BucketFile.
function migrationBucket(bucket: Bucket): MigrationBucket {
  const store = requireObjectStore(bucket);
  return {
    objectStore: {
      async get(signal, key) {
        const file = await store.get(signal, key);
        if (file === null) {
          return null;
        }
        const reader = requireReader(file);
        return {
          reader: {
            async *[Symbol.asyncIterator]() {
              const streamReader = reader.getReader();
              try {
                for (;;) {
                  const { done, value } = await streamReader.read();
                  if (done) {
                    return;
                  }
                  yield value;
                }
              } finally {
                streamReader.releaseLock();
              }
            },
            close: () => file.close(),
          },
          createdAt: file.createdAt,
        };
      },
      async put(signal, key, body) {
        await store.put(signal, key, bytesReader(body));
      },
    },
    moveRootEntriesUnder: (signal, appId) =>
      moveRootEntriesUnder(bucket, signal, appId),
  };
}
