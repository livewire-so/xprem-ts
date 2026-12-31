// Port of 20260613110419_migrate_infra_to_db.go (goose
// AddMigrationContext: transactional). The registration is the
// exported migrateInfraToDbMigration unit; the composition root
// collects it in filename order instead of Go's init().
//
// The composition root injects bucket repositories, keyStore and
// update check-status reads. defaultMigrateInfraDeps supplies the
// real implementations. An unwired import fails before writing.
//
// Transaction shape: the import runs in the goose transaction it
// is handed, not a second engine transaction. Go opens its own
// engine transaction inside the goose one; under the D-5 runner
// the goose transaction already holds the migration lock on one
// pooled connection, so a second checkout deadlocks a pool of one
// and, regardless of pool size, splits the import from the version row
// that records it. Reusing the goose transaction makes import and
// bookkeeping atomic and needs no injected engine.

import {
  AppConfig,
  KeysConfig,
  keysModeDatabase,
  keysModeEnvironment,
  keysModeLocal,
  loadAppsFromFlatEnv,
  readAppsFromFlatEnv,
} from "../../../../config/apps.ts";
import { configLogger, getenv } from "../../../../config/config.ts";
import { requireBucket, requireUpdateStore } from "../../../bucket/bucket.ts";
import { sealAESGCM, type RandomBytes } from "../../../crypto/crypto.ts";
import { sprintf } from "../../../gostd/fmt.ts";
import { strconvParseInt } from "../../../gostd/strconv.ts";
import { trimSpace, utf8Bytes } from "../../../gostd/strings.ts";
import { parseRFC3339Nano, zeroTime } from "../../../gostd/time.ts";
import { normalizeTimestamp } from "../../../helpers/time.ts";
import { stringOrNil } from "../../../helpers/string.ts";
import {
  appKeyAad,
  mainPrivateKey,
  mainPublicKey,
  readDbKeysMasterKey,
} from "../../../keyStore/keyStore.ts";
import { newBucketBranchRepository } from "../../../repository/branch_bucket.ts";
import { newBucketChannelRepository } from "../../../repository/channel_bucket.ts";
import { newBucketUpdateRepository } from "../../../repository/update_bucket.ts";
import { systemClock, type Clock } from "../../../types/clock.ts";
import { PortError } from "../../../types/errors.ts";
import {
  type BranchMapping,
  type ChannelMapping,
  type RuntimeVersionWithStats,
  Update,
  type UpdateItem,
  type UpdatesPage,
  type UpdateType,
} from "../../../types/types.ts";
import { getUpdateCheckStatus } from "../../../update/updates.ts";
import type { MigrationUnit } from "../migrations.ts";
import { Queries } from "../pgdb/db.ts";
import {
  MigrateLegacyAppParams,
  MigrateLegacyBranchParams,
  MigrateLegacyChannelParams,
  MigrateLegacyRuntimeVersionParams,
  MigrateLegacyUpdateParams,
} from "../pgdb/queries.sql.ts";
import {
  parseUuidCanonical,
  toPgUUID,
  type Executor,
} from "../pgdb/runtime.ts";

export interface MigrateInfraDeps {
  // keyStore reads. mainPublicKey/mainPrivateKey return "" when
  // the key is not configured or cannot be read, as Go does.
  mainPublicKey: (app: AppConfig) => Promise<string>;
  mainPrivateKey: (app: AppConfig) => Promise<string>;
  // The raw 32-byte master key (Go's binary string).
  readDbKeysMasterKey: () => Promise<Uint8Array>;
  appKeyAad: (appId: string, publicKey: boolean) => Uint8Array;
  // Bucket repositories.
  getBranches: (
    ctx: AbortSignal,
    appId: string,
  ) => Promise<BranchMapping[] | null>;
  getRuntimeVersionsWithUpdateStats: (
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ) => Promise<RuntimeVersionWithStats[] | null>;
  getChannels: (
    ctx: AbortSignal,
    appId: string,
  ) => Promise<ChannelMapping[] | null>;
  getUpdatesByRunTimeVersionAndBranchName: (
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: bigint,
  ) => Promise<UpdatesPage>;
  getUpdateType: (ctx: AbortSignal, update: Update) => Promise<UpdateType>;
  // update.GetUpdateCheckStatus: bigint nanoseconds, zeroTime
  // when the update was never checked.
  getUpdateCheckStatus: (
    ctx: AbortSignal,
    update: Update,
  ) => Promise<bigint>;
  clock?: Clock;
  randomBytes?: RandomBytes;
}

function createBucketRepositories() {
  const store = requireUpdateStore(requireBucket());
  return {
    branches: newBucketBranchRepository(store),
    channels: newBucketChannelRepository(),
    updates: newBucketUpdateRepository(store),
  };
}

export function defaultMigrateInfraDeps(): MigrateInfraDeps {
  // A fresh install without EXPO_APP_ID never needs the bucket.
  let cached: ReturnType<typeof createBucketRepositories> | undefined;
  const repositories = () => (cached ??= createBucketRepositories());
  return {
    mainPublicKey,
    mainPrivateKey,
    readDbKeysMasterKey,
    appKeyAad,
    getBranches: async (...args) => repositories().branches.getBranches(...args),
    getRuntimeVersionsWithUpdateStats: async (...args) =>
      repositories().branches.getRuntimeVersionsWithUpdateStats(...args),
    getChannels: async (...args) => repositories().channels.getChannels(...args),
    getUpdatesByRunTimeVersionAndBranchName: async (...args) =>
      repositories().updates.getUpdatesByRunTimeVersionAndBranchName(...args),
    getUpdateType: async (...args) => repositories().updates.getUpdateType(...args),
    getUpdateCheckStatus,
  };
}

let deps: MigrateInfraDeps | null = null;

export function initMigrateInfraToDbMigration(
  injected: MigrateInfraDeps | null,
): void {
  deps = injected;
}

function requireDeps(): MigrateInfraDeps {
  if (deps === null) {
    throw new PortError("migrate infra to db: bucket/keyStore seams are not wired");
  }
  return deps;
}

// toTimestamptz maps the zero time to SQL NULL, every other instant
// to itself (bigint nanoseconds, D-13).
export function toTimestamptz(unixNanos: bigint): bigint | null {
  if (unixNanos === zeroTime) {
    return null;
  }
  return unixNanos;
}

export function parseRfc3339ToTz(str: string, fieldName: string): bigint | null {
  try {
    return toTimestamptz(parseRFC3339Nano(str));
  } catch {
    // Not RFC3339: fall through to the legacy millisecond form.
  }
  let ms: bigint;
  try {
    ms = strconvParseInt(str, 10, 64);
  } catch (err) {
    configLogger().printf(
      "⚠️ Warning: Malformed time string for %s ('%s'), falling back to Now: %v",
      fieldName,
      str,
      err instanceof Error ? err.message : err,
    );
    return toTimestamptz((deps?.clock ?? systemClock).nowWallNs());
  }
  return toTimestamptz(normalizeTimestamp(ms));
}

// sealLegacyKeysIntoDB converts an app whose signing keys live
// outside the database, a PEM file on disk (mode=local) or a
// base64 env var (mode=environment), into mode=database, sealing
// the key material under the master key.
//
// Neither legacy mode survives the move to the control plane
// as-is. The dashboard refuses to create local-mode apps because
// key files cannot be provisioned on every replica, and the apps
// table has no column for an inline b64 key, so an
// environment-mode app would migrate with no key at all and only
// fail at its first signature. Sealing both at migration time
// keeps the DB row self-sufficient.
//
// The existing pair is resealed verbatim, never regenerated:
// expo-updates clients pin the certificate at build time, so a new
// pair would break signature verification on every
// already-installed binary until it is rebuilt and shipped
// through the stores.
//
// aws-secrets-manager is deliberately left alone. Like a key path
// it is only a reference to external custody, but unlike a path it
// stays reachable from every replica and is still creatable from
// the dashboard.
export async function sealLegacyKeysIntoDB(
  app: AppConfig,
  params: MigrateLegacyAppParams,
): Promise<void> {
  if (app.keys.mode !== keysModeLocal && app.keys.mode !== keysModeEnvironment) {
    return;
  }
  const wired = requireDeps();

  // The migration reads the flat env without the full
  // stateless-boot validation, so a control-plane pod whose
  // deployment carries EXPO_APP_ID but not the key vars arrives
  // here as mode=local (the KEYS_STORAGE_TYPE default) with empty
  // paths. Name the real problem, missing env vars, instead of
  // failing later with a generic unreadable-keys error.
  const structurallyEmpty =
    (app.keys.mode === keysModeLocal &&
      (app.keys.publicPath === "" || app.keys.privatePath === "")) ||
    (app.keys.mode === keysModeEnvironment &&
      (app.keys.publicB64 === "" || app.keys.privateB64 === ""));
  if (structurallyEmpty) {
    throw new PortError(
      sprintf(
        "app %q: the flat env resolves to keys mode=%s but its key env vars are empty. " +
          "When upgrading into the control plane, keep the v2 key vars set (KEYS_STORAGE_TYPE and its mode-specific siblings) " +
          "so the legacy app's signing keys can be sealed into the database, then retry the migration",
        app.id,
        app.keys.mode,
      ),
    );
  }

  // Read through keyStore so each legacy mode is resolved the same
  // way the v1 server resolved it (file read, or b64 decode). Both
  // return "" for unreadable keys, which must abort: sealing an empty
  // string would migrate cleanly and then break manifest signing
  // at runtime.
  const publicKey = await wired.mainPublicKey(app);
  const privateKey = await wired.mainPrivateKey(app);
  if (publicKey === "" || privateKey === "") {
    throw new PortError(
      sprintf(
        "app %q: cannot read the existing mode=%s signing keys to seal them into the database. " +
          "Make sure the key files or env vars are readable by this process, then retry the migration",
        app.id,
        app.keys.mode,
      ),
    );
  }

  const masterKey = await wired.readDbKeysMasterKey();
  if (masterKey.length !== 32) {
    throw new PortError(
      sprintf(
        "app %q: migrating mode=%s signing keys into the database needs a 32-byte master key, got %d bytes. " +
          "Set DB_KEYS_MASTER_KEY_B64 (44-char base64) or AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID before migrating",
        app.id,
        app.keys.mode,
        masterKey.length,
      ),
    );
  }

  let sealedPublicKey: string;
  try {
    sealedPublicKey = await sealAESGCM(
      utf8Bytes(publicKey),
      masterKey,
      wired.appKeyAad(app.id, true),
      wired.randomBytes,
    );
  } catch (err) {
    throw new PortError(
      sprintf(
        "app %q: failed to seal public key: %v",
        app.id,
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }
  let sealedPrivateKey: string;
  try {
    sealedPrivateKey = await sealAESGCM(
      utf8Bytes(privateKey),
      masterKey,
      wired.appKeyAad(app.id, false),
      wired.randomBytes,
    );
  } catch (err) {
    throw new PortError(
      sprintf(
        "app %q: failed to seal private key: %v",
        app.id,
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }

  params.keysMode = keysModeDatabase;
  params.sealedPublicKey = sealedPublicKey;
  params.sealedPrivateKey = sealedPrivateKey;
  // Drop the now-stale pointers to the external key material.
  params.pathPublicKey = null;
  params.pathPrivateKey = null;

  configLogger().printf(
    "🔑 [DATABASE] App %s: sealed its mode=%s signing keys into the database (same key pair, now mode=database)",
    app.id,
    app.keys.mode,
  );
}

export async function upMigrateEnvJson(
  ctx: AbortSignal,
  tx: Executor,
): Promise<void> {
  // A fresh control-plane install has nothing to import: apps are
  // created from the dashboard and EXPO_APP_ID is deliberately
  // unset. Bail out before readAppsFromFlatEnv, which reports an
  // absent flat-env config as an error, the runner turns that into
  // a fatal and the server could never boot. Mirrors the guard in
  // the sibling bucket migration (20260422_v2_scope_data_under_appid).
  if (trimSpace(getenv("EXPO_APP_ID")) === "") {
    configLogger().printf(
      "⏭️ [DATABASE] No legacy EXPO_APP_ID set, nothing to migrate from env/bucket.",
    );
    return;
  }

  const wired = requireDeps();
  if (tx === null || tx === undefined) {
    throw new PortError(
      "migrate infra to db: no goose transaction was handed to the migration",
    );
  }

  configLogger().printf(
    "🚀 [DATABASE] Starting migration of infrastructure from env/bucket to the database...",
  );
  loadAppsFromFlatEnv();
  let apps: AppConfig[];
  let source: string;
  try {
    [apps, source] = readAppsFromFlatEnv();
  } catch (err) {
    configLogger().printf(
      "Error reading apps from config: %v",
      err instanceof Error ? err.message : err,
    );
    throw err;
  }
  configLogger().printf(
    "📦 [DATABASE] Migrating %d legacy app(s) from %s",
    apps.length,
    source,
  );

  // The goose transaction, reused (see the file header): no
  // second pool checkout, import and version row commit together.
  const qtx = new Queries(tx);
  for (const loadedApp of apps) {
    // Go struct copy: mutating app.id below does not touch the
    // loaded config; the KeysConfig value copies with it, the
    // additional-signing-keys map stays shared.
    const app = new AppConfig({
      ...loadedApp,
      keys: new KeysConfig({ ...loadedApp.keys }),
    });
    // The apps table keys on a UUID, which only the control
    // plane mints. A legacy id predating it cannot be
    // represented, but failing here would brick an otherwise
    // healthy stateless deploy on upgrade, skip the app instead
    // and let the operator recreate it from the dashboard.
    const parsedAppId = parseUuidCanonical(app.id);
    if (parsedAppId === null) {
      configLogger().printf(
        "⚠️ [DATABASE] Skipping legacy app %q: its id is not a UUID, so it cannot be migrated into the control plane. Recreate the app from the dashboard.",
        app.id,
      );
      continue;
    }
    // Canonicalize before the id is used as both the row key and
    // the key-sealing AAD. uuid.Parse accepts uppercase, braced
    // and urn: forms, but the row always reads back as the plain
    // lowercase form - sealing under a non-canonical EXPO_APP_ID
    // would bind the blob to an id no unseal ever reconstructs,
    // breaking signing after migration.
    app.id = parsedAppId;

    const params = new MigrateLegacyAppParams({
      id: toPgUUID(app.id),
      name: app.name,
      keysMode: stringOrNil(app.keys.mode),
      sealedPublicKey: stringOrNil(app.keys.sealedPublicKey),
      sealedPrivateKey: stringOrNil(app.keys.sealedPrivateKey),
      pathPublicKey: stringOrNil(app.keys.publicPath),
      pathPrivateKey: stringOrNil(app.keys.privatePath),
      awsSecretIdPublic: stringOrNil(app.keys.publicSecretId),
      awsSecretIdPrivate: stringOrNil(app.keys.privateSecretId),
    });

    try {
      await sealLegacyKeysIntoDB(app, params);
    } catch (err) {
      configLogger().printf(
        "Error migrating signing keys for app '%s': %v",
        app.id,
        err instanceof Error ? err.message : err,
      );
      throw err;
    }

    try {
      await qtx.migrateLegacyApp(ctx, params);
    } catch (err) {
      configLogger().printf(
        "Error inserting app '%s' into database: %v",
        app.id,
        err instanceof Error ? err.message : err,
      );
      throw err;
    }

    // Fetch branches for the app
    let branches: BranchMapping[] | null;
    try {
      branches = await wired.getBranches(ctx, app.id);
    } catch (err) {
      configLogger().printf(
        "Error fetching branches for app '%s': %v",
        app.id,
        err instanceof Error ? err.message : err,
      );
      throw err;
    }

    const branchNameToBranchId = new Map<string, bigint>();
    const insertedRuntimeVersions = new Set<string>();

    for (const branch of branches ?? []) {
      let branchId: bigint;
      try {
        branchId = await qtx.migrateLegacyBranch(
          ctx,
          new MigrateLegacyBranchParams({
            appId: toPgUUID(app.id),
            name: branch.branchName,
          }),
        );
      } catch (err) {
        configLogger().printf(
          "Error inserting branch '%s' for app '%s': %v",
          branch.branchName,
          app.id,
          err instanceof Error ? err.message : err,
        );
        throw err;
      }

      branchNameToBranchId.set(branch.branchName, branchId);

      // Fetch runtime versions associated *specifically* with
      // this branch context
      let runtimeVersionsForBranch: RuntimeVersionWithStats[] | null;
      try {
        runtimeVersionsForBranch =
          await wired.getRuntimeVersionsWithUpdateStats(
            ctx,
            app.id,
            branch.branchName,
          );
      } catch (err) {
        configLogger().printf(
          "Error fetching runtime versions for branch '%s' of app '%s': %v",
          branch.branchName,
          app.id,
          err instanceof Error ? err.message : err,
        );
        throw err;
      }

      for (const rv of runtimeVersionsForBranch ?? []) {
        if (!insertedRuntimeVersions.has(rv.runtimeVersion)) {
          try {
            await qtx.migrateLegacyRuntimeVersion(
              ctx,
              new MigrateLegacyRuntimeVersionParams({
                appId: toPgUUID(app.id),
                version: rv.runtimeVersion,
                createdAt: parseRfc3339ToTz(rv.createdAt, "createdAt"),
                updatedAt: parseRfc3339ToTz(rv.lastUpdatedAt, "updatedAt"),
              }),
            );
          } catch (err) {
            configLogger().printf(
              "Error inserting runtime version '%s' for app '%s': %v",
              rv.runtimeVersion,
              app.id,
              err instanceof Error ? err.message : err,
            );
            throw err;
          }
          insertedRuntimeVersions.add(rv.runtimeVersion);
        }

        const updatesForRv: UpdateItem[] = [];
        let cursor: bigint | null = null;
        for (;;) {
          let page: UpdatesPage;
          try {
            page = await wired.getUpdatesByRunTimeVersionAndBranchName(
              ctx,
              app.id,
              rv.runtimeVersion,
              branch.branchName,
              cursor,
              100n,
            );
          } catch (err) {
            configLogger().printf(
              "Error fetching updates for runtime version '%s' and branch '%s' of app '%s': %v",
              rv.runtimeVersion,
              branch.branchName,
              app.id,
              err instanceof Error ? err.message : err,
            );
            throw err;
          }
          updatesForRv.push(...(page.items ?? []));
          if (page.nextCursor === null) {
            break;
          }
          try {
            cursor = strconvParseInt(page.nextCursor, 10, 64);
          } catch (err) {
            throw new PortError(
              sprintf(
                "malformed update cursor '%s': %v",
                page.nextCursor,
                err instanceof Error ? err.message : err,
              ),
              { causes: [err] },
            );
          }
        }

        for (const update of updatesForRv) {
          let updateIdInt: bigint;
          try {
            updateIdInt = strconvParseInt(update.updateId, 10, 64);
          } catch (err) {
            configLogger().printf(
              "Malformed update ID '%s': %v",
              update.updateId,
              err instanceof Error ? err.message : err,
            );
            throw err;
          }
          const updateRef = new Update({
            appId: app.id,
            branch: branch.branchName,
            runtimeVersion: rv.runtimeVersion,
            updateId: update.updateId,
          });
          let updateType: UpdateType;
          try {
            updateType = await wired.getUpdateType(ctx, updateRef);
          } catch (err) {
            configLogger().printf(
              "Error fetching update type for update '%s' of app '%s': %v",
              update.updateId,
              app.id,
              err instanceof Error ? err.message : err,
            );
            throw err;
          }

          const messagePtr = update.message !== "" ? update.message : null;

          const checkedAtTime = await wired.getUpdateCheckStatus(ctx, updateRef);

          try {
            await qtx.migrateLegacyUpdate(
              ctx,
              new MigrateLegacyUpdateParams({
                id: updateIdInt,
                appId: toPgUUID(app.id),
                name: branch.branchName,
                version: rv.runtimeVersion,
                updateType: Number(updateType),
                platform: update.platform,
                commitHash: update.commitHash,
                message: messagePtr,
                checkedAt: toTimestamptz(checkedAtTime),
                updateUuid: toPgUUID(update.updateUUID),
                createdAt: parseRfc3339ToTz(update.createdAt, "createdAt"),
              }),
            );
          } catch (err) {
            configLogger().printf(
              "Error inserting update '%s' for app '%s': %v",
              update.updateId,
              app.id,
              err instanceof Error ? err.message : err,
            );
            throw err;
          }
        }
      }
    }

    let channels: ChannelMapping[] | null;
    try {
      channels = await wired.getChannels(ctx, app.id);
    } catch (err) {
      configLogger().printf(
        "Error fetching channels for app '%s': %v",
        app.id,
        err instanceof Error ? err.message : err,
      );
      throw err;
    }

    for (const channel of channels ?? []) {
      // Resolve via the channel's own branch, not a
      // branch->channel map: the bucket branch repository keeps
      // only the first channel of each branch, so every further
      // channel sharing that branch would migrate with a NULL
      // branch_id and silently stop serving updates.
      let branchIdPtr: bigint | null = null;
      if (channel.branchName !== null) {
        const id = branchNameToBranchId.get(channel.branchName);
        if (id !== undefined) {
          branchIdPtr = id;
        }
      }

      try {
        await qtx.migrateLegacyChannel(
          ctx,
          new MigrateLegacyChannelParams({
            appId: toPgUUID(app.id),
            branchId: branchIdPtr,
            name: channel.releaseChannelName,
          }),
        );
      } catch (err) {
        configLogger().printf(
          "Error inserting channel '%s' for app '%s': %v",
          channel.releaseChannelName,
          app.id,
          err instanceof Error ? err.message : err,
        );
        throw err;
      }
    }
  }

  configLogger().printf(
    "🎉 [DATABASE] Successfully migrated infrastructure from env/bucket to the database.",
  );
}

export async function downMigrateEnvJson(
  _ctx: AbortSignal,
  _tx: Executor,
): Promise<void> {}

export const migrateInfraToDbMigration: MigrationUnit = {
  version: 20260613110419n,
  name: "20260613110419_migrate_infra_to_db.go",
  transactional: true,
  up: upMigrateEnvJson,
  down: downMigrateEnvJson,
};
