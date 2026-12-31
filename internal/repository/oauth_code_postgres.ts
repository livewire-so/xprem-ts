// Port of internal/repository/oauth_code_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, not
// yet merged into this base; see blob_postgres.ts for the assumed
// executor interface. Import paths are the Go signatures' paths.

import { isNoRows, type Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { zeroTime } from "../gostd/time.ts";
import { ErrResourceNotFound } from "./errors.ts";
import { PgTimestamptz, toPgUUID } from "./pgtypes.ts";

// OAuthAuthorizationCode is the consent context a consumed code was frozen
// with; the token exchange verifies the request against it. ExpiresAt
// is bigint Unix nanoseconds (the time.Time scalar, D-13).
export class OAuthAuthorizationCode {
  id = "";
  clientId = "";
  userId = "";
  redirectUri = "";
  codeChallenge = "";
  scope = "";
  expiresAt: bigint = zeroTime;

  constructor(init?: Partial<OAuthAuthorizationCode>) {
    Object.assign(this, init);
  }
}

export class InsertOAuthAuthorizationCodeParameters {
  id = "";
  clientId = "";
  userId = "";
  redirectUri = "";
  codeChallenge = "";
  scope = "";
  expiresAt: bigint = zeroTime;

  constructor(init?: Partial<InsertOAuthAuthorizationCodeParameters>) {
    Object.assign(this, init);
  }
}

export class PostgresOAuthCodeRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async insertOAuthAuthorizationCode(
    ctx: AbortSignal,
    params: InsertOAuthAuthorizationCodeParameters,
  ): Promise<void> {
    try {
      await this.engine.queries.insertOAuthAuthorizationCode(ctx, {
        id: toPgUUID(params.id),
        clientId: toPgUUID(params.clientId),
        userId: toPgUUID(params.userId),
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        scope: params.scope,
        // Go binds params.ExpiresAt.UTC(); the bigint scalar is the
        // instant, so there is no location left to normalize.
        expiresAt: new PgTimestamptz({ time: params.expiresAt, valid: true }),
      });
    } catch (err) {
      throw errorf(
        "failed to insert oauth authorization code into database: %w",
        err,
      );
    }
  }

  // ConsumeOAuthAuthorizationCode claims a code, atomically and exactly once.
  // ErrResourceNotFound means it was not claimable: unknown, expired, or
  // already exchanged.
  async consumeOAuthAuthorizationCode(
    ctx: AbortSignal,
    id: string,
  ): Promise<OAuthAuthorizationCode> {
    let row;
    try {
      row = await this.engine.queries.consumeOAuthAuthorizationCode(
        ctx,
        toPgUUID(id),
      );
    } catch (err) {
      if (isNoRows(err)) {
        throw new ErrResourceNotFound({
          resource: "oauth authorization code",
          identifier: id,
        });
      }
      throw errorf(
        "failed to consume oauth authorization code in database: %w",
        err,
      );
    }
    return new OAuthAuthorizationCode({
      id: row.id.string(),
      clientId: row.clientId.string(),
      userId: row.userId.string(),
      redirectUri: row.redirectUri,
      codeChallenge: row.codeChallenge,
      scope: row.scope,
      expiresAt: row.expiresAt.time,
    });
  }

  // DeleteExpiredOAuthAuthorizationCodes purges dead codes; called inline when a
  // new one is minted, which keeps the table bounded without a background job.
  async deleteExpiredOAuthAuthorizationCodes(
    ctx: AbortSignal,
  ): Promise<void> {
    try {
      await this.engine.queries.deleteExpiredOAuthAuthorizationCodes(ctx);
    } catch (err) {
      throw errorf(
        "failed to delete expired oauth authorization codes from database: %w",
        err,
      );
    }
  }
}

export function newPostgresOAuthCodeRepository(
  engine: Engine,
): PostgresOAuthCodeRepository {
  return new PostgresOAuthCodeRepository(engine);
}
