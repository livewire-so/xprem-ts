// Port of internal/repository/app_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, and
// config/apps.marshal.ts is the types shard's D-21 output; neither
// is merged into this base yet. See blob_postgres.ts for the assumed
// executor interface. Import paths are the Go signatures' paths.

import {
  AppConfig,
  KeysConfig,
  maxSigningKeys,
  AppDescriptor,
  type KeysMode,
  type SigningKey,
} from "../../config/apps.ts";
import { marshalSigningKey } from "../../config/apps.marshal.ts";
import { isUniqueViolation, type Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { timeUnixMilli } from "../gostd/time.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errSigningKeysChanged,
} from "./errors.ts";
import { toPgUUID } from "./pgtypes.ts";

export class PostgresAppRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async insertApp(
    ctx: AbortSignal,
    app: InsertAppParameters,
  ): Promise<string> {
    const appId = toPgUUID(app.id);
    const params = {
      id: appId,
      name: app.name,
      keysMode: app.keysMode,
      sealedPublicKey: app.sealedPublicKey,
      sealedPrivateKey: app.sealedPrivateKey,
      pathPublicKey: app.pathPublicKey,
      pathPrivateKey: app.pathPrivateKey,
      awsSecretIdPublic: app.awsSecretIdPublic,
      awsSecretIdPrivate: app.awsSecretIdPrivate,
      gcpSecretVersionNamePublic: app.gcpSecretVersionNamePublic,
      gcpSecretVersionNamePrivate: app.gcpSecretVersionNamePrivate,
    };
    let insertedAppId;
    try {
      insertedAppId = await this.engine.queries.insertApp(ctx, params);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ErrResourceAlreadyExists({
          resource: "app",
          identifier: app.id,
        });
      }
      throw err;
    }
    return insertedAppId.string();
  }

  async deleteAppById(ctx: AbortSignal, id: string): Promise<void> {
    const pgAppId = toPgUUID(id);
    let commandTag;
    try {
      commandTag = await this.engine.queries.deleteAppById(ctx, pgAppId);
    } catch (err) {
      throw errorf("failed to delete app from database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({ resource: "app", identifier: id });
    }
  }

  async getApps(ctx: AbortSignal): Promise<AppDescriptor[]> {
    let rows;
    try {
      rows = await this.engine.queries.getApps(ctx);
    } catch (err) {
      throw errorf("failed to retrieve apps from database: %w", err);
    }
    const apps: AppDescriptor[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      apps[i] = new AppDescriptor({ id: row.id.string(), name: row.name });
    }
    return apps;
  }

  async updateAppNameById(
    ctx: AbortSignal,
    id: string,
    newName: string,
  ): Promise<void> {
    const pgAppId = toPgUUID(id);
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateAppNameById(ctx, {
        name: newName,
        id: pgAppId,
      });
    } catch (err) {
      throw errorf("failed to update app name in database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({ resource: "app", identifier: id });
    }
  }

  async updateAppGitUrlById(
    ctx: AbortSignal,
    id: string,
    gitUrl: string,
  ): Promise<void> {
    const pgAppId = toPgUUID(id);
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateAppGitUrlById(ctx, {
        gitUrl,
        id: pgAppId,
      });
    } catch (err) {
      throw errorf("failed to update app git URL in database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({ resource: "app", identifier: id });
    }
  }

  async addSigningKey(
    ctx: AbortSignal,
    appId: string,
    keyId: string,
    pair: SigningKey,
  ): Promise<void> {
    // json.Marshal(pair): the D-21 generated pair, never hand-written.
    const data = utf8Bytes(marshalSigningKey(pair));
    const n = await this.engine.queries.addAppSigningKey(ctx, {
      appId: toPgUUID(appId),
      keyId,
      keyPair: data,
      maxKeys: maxSigningKeys,
    });
    if (n === 0n) {
      throw errSigningKeysChanged;
    }
  }

  async retireSigningKey(
    ctx: AbortSignal,
    appId: string,
    keyId: string,
    otherKeyId: string,
  ): Promise<void> {
    const n = await this.engine.queries.retireAppSigningKey(ctx, {
      appId: toPgUUID(appId),
      keyId,
      otherKeyId,
    });
    if (n === 0n) {
      throw errSigningKeysChanged;
    }
  }

  async getAppById(ctx: AbortSignal, id: string): Promise<AppConfig> {
    const pgAppId = toPgUUID(id);
    let row;
    try {
      row = await this.engine.queries.getAppById(ctx, pgAppId);
    } catch (err) {
      throw errorf("failed to retrieve app from database: %w", err);
    }
    return new AppConfig({
      id: row.id.string(),
      name: row.name,
      gitUrl: safeStr(row.gitUrl),
      keys: new KeysConfig({
        mode: (row.keysMode !== null ? row.keysMode : "") as KeysMode,
        sealedPublicKey: safeStr(row.sealedPublicKey),
        sealedPrivateKey: safeStr(row.sealedPrivateKey),
        publicPath: safeStr(row.pathPublicKey),
        privatePath: safeStr(row.pathPrivateKey),
        publicSecretId: safeStr(row.awsSecretIdPublic),
        privateSecretId: safeStr(row.awsSecretIdPrivate),
        publicSecretVersionName: safeStr(row.gcpSecretVersionNamePublic),
        privateSecretVersionName: safeStr(row.gcpSecretVersionNamePrivate),
      }),
      // Go: time.Duration(row.CreatedAt.Time.UnixMilli()) — the
      // millisecond count stored in the nanosecond field, preserved.
      createdAt: timeUnixMilli(row.createdAt.time),
      additionalSigningKeys: row.additionalSigningKeys,
    });
  }
}

export function newPostgresAppRepository(
  engine: Engine,
): PostgresAppRepository {
  return new PostgresAppRepository(engine);
}

export class InsertAppParameters {
  id = "";
  name = "";
  keysMode: string | null = null;
  sealedPublicKey: string | null = null;
  sealedPrivateKey: string | null = null;
  pathPublicKey: string | null = null;
  pathPrivateKey: string | null = null;
  awsSecretIdPublic: string | null = null;
  awsSecretIdPrivate: string | null = null;
  gcpSecretVersionNamePublic: string | null = null;
  gcpSecretVersionNamePrivate: string | null = null;

  constructor(init?: Partial<InsertAppParameters>) {
    Object.assign(this, init);
  }
}

function safeStr(p: string | null): string {
  if (p === null) {
    return "";
  }
  return p;
}
