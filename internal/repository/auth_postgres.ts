// Port of internal/repository/auth_postgres.go.
// TODO(port): internal/database/database.ts, the generated
// internal/database/postgres/pgdb layer (database shard) and
// internal/types/types.ts (types shard) are not yet merged into this
// base; see blob_postgres.ts for the database shard contract.
// Import paths are the Go signatures' paths.

import { hashPlaintextApiKey } from "../crypto/crypto.ts";
import { isNoRows, type Engine } from "../database/database.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { formatInt } from "../gostd/strconv.ts";
import { ApiKeyMetadata, type Auth } from "../types/types.ts";
import { ErrResourceNotFound } from "./errors.ts";
import {
  formatRfc3339,
  uuidParam,
  timestamptzTime,
} from "./pgtypes.ts";

export class PostgresAuthRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async validateCliCredential(
    ctx: AbortSignal,
    appId: string,
    auth: Auth,
  ): Promise<bigint> {
    const pgAppId = uuidParam(appId);
    // Go's Token is a *string: nil rejects before hashing. A
    // missing/undefined token (or auth itself) is the same nil in
    // TS shapes and must fail closed, never hash as a credential.
    const token = auth?.token;
    if (token === null || token === undefined) {
      throw errorf("no token provided in auth");
    }
    let hashedToken: string;
    try {
      hashedToken = hashPlaintextApiKey(token);
    } catch (err) {
      throw errorf("failed to hash API key: %w", err);
    }
    let apiKeyId: bigint;
    try {
      apiKeyId = await this.engine.queries.validateAndTouchAuth(ctx, {
        appId: pgAppId,
        hashedKey: hashedToken,
      });
    } catch (err) {
      if (isNoRows(err)) {
        throw errorf("invalid API key");
      }
      throw err;
    }
    return apiKeyId;
  }

  async insertApiKey(
    ctx: AbortSignal,
    appId: string,
    name: string,
    hint: string,
    hashedKey: string,
  ): Promise<bigint> {
    const pgAppId = uuidParam(appId);
    return this.engine.queries.insertApiKey(ctx, {
      appId: pgAppId,
      name,
      hint,
      hashedKey,
    });
  }

  async getApiKeysMetadataByAppId(
    ctx: AbortSignal,
    appId: string,
  ): Promise<ApiKeyMetadata[]> {
    const rows =
      (await this.engine.queries.getApiKeysMetadataByAppId(
        ctx,
        uuidParam(appId),
      )) ?? [];
    const apiKeysMetadata: ApiKeyMetadata[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      let lastUsedAt: string | null = null;
      if (row.lastUsedAt !== null) {
        lastUsedAt = formatRfc3339(timestamptzTime(row.lastUsedAt));
      }
      apiKeysMetadata[i] = new ApiKeyMetadata({
        id: formatInt(row.id, 10),
        name: row.name,
        hint: row.hint,
        createdAt: formatRfc3339(timestamptzTime(row.createdAt)),
        lastUsedAt,
      });
    }
    return apiKeysMetadata;
  }

  async revokeApiKeyById(
    ctx: AbortSignal,
    apiKeyId: bigint,
    appId: string,
  ): Promise<string> {
    const pgAppId = uuidParam(appId);
    let name: string;
    try {
      name = await this.engine.queries.revokeApiKeyById(ctx, {
        id: apiKeyId,
        appId: pgAppId,
      });
    } catch (err) {
      // RETURNING turns the old 0-rows outcome into no-rows: same not-found.
      if (isNoRows(err)) {
        throw new ErrResourceNotFound({
          resource: "api_key",
          identifier: sprintf("id: %d, appId: %s", apiKeyId, appId),
        });
      }
      throw errorf("failed to execute revoke query: %w", err);
    }
    return name;
  }

  async getApiKeyNameById(
    ctx: AbortSignal,
    appId: string,
    apiKeyId: bigint,
  ): Promise<string> {
    return this.engine.queries.getApiKeyNameById(ctx, {
      id: apiKeyId,
      appId: uuidParam(appId),
    });
  }
}

export function newPostgresAuthRepository(
  engine: Engine,
): PostgresAuthRepository {
  return new PostgresAuthRepository(engine);
}
