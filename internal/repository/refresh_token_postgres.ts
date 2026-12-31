// Port of internal/repository/refresh_token_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, not
// yet merged into this base; see blob_postgres.ts for the assumed
// executor interface. Engine.withTx mirrors database.Engine.WithTx:
// the callback's throw rolls back and propagates unwrapped, begin
// and commit failures wrap. Import paths are the Go signatures'
// paths.

import { isNoRows, type Engine } from "../database/database.ts";
import type { RefreshToken as PgdbRefreshToken } from "../database/postgres/pgdb/models.ts";
import { errorf } from "../gostd/fmt.ts";
import { zeroTime } from "../gostd/time.ts";
import { ErrResourceNotFound } from "./errors.ts";
import {
  PgInterval,
  PgTimestamptz,
  fromPgTimestamptz,
  toPgUUID,
} from "./pgtypes.ts";

// RefreshToken is one link in a sign-in's refresh chain, identified by the
// jti claim in the dashboard's refresh JWT. Times are bigint Unix
// nanoseconds (the time.Time scalar, D-13).
export class RefreshToken {
  id = "";
  userId = "";
  // FamilyId groups every token descended from one sign-in, so a leaked
  // chain can be revoked without touching the account's other devices.
  familyId = "";
  expiresAt: bigint = zeroTime;
  // Nil while this is the family's live token, stamped when it is rotated.
  usedAt: bigint | null = null;
  // UsedRecently reports whether UsedAt falls inside the replay grace passed to
  // GetRefreshToken; always false from the other reads, which do not ask.
  usedRecently = false;
  // ReplacedBy names the successor this token was rotated into, nil while it
  // is still live.
  replacedBy: string | null = null;

  constructor(init?: Partial<RefreshToken>) {
    Object.assign(this, init);
  }
}

export class InsertRefreshTokenParameters {
  id = "";
  userId = "";
  familyId = "";
  expiresAt: bigint = zeroTime;

  constructor(init?: Partial<InsertRefreshTokenParameters>) {
    Object.assign(this, init);
  }
}

// RotateRefreshTokenParameters names the token being retired and the one
// replacing it.
export class RotateRefreshTokenParameters {
  oldId = "";
  newId = "";
  expiresAt: bigint = zeroTime;

  constructor(init?: Partial<RotateRefreshTokenParameters>) {
    Object.assign(this, init);
  }
}

export class PostgresRefreshTokenRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async insertRefreshToken(
    ctx: AbortSignal,
    params: InsertRefreshTokenParameters,
  ): Promise<void> {
    try {
      await this.engine.queries.insertRefreshToken(ctx, {
        id: toPgUUID(params.id),
        userId: toPgUUID(params.userId),
        familyId: toPgUUID(params.familyId),
        // Go binds params.ExpiresAt.UTC(); the bigint scalar is the
        // instant, so there is no location left to normalize.
        expiresAt: new PgTimestamptz({ time: params.expiresAt, valid: true }),
      });
    } catch (err) {
      throw errorf("failed to insert refresh token into database: %w", err);
    }
  }

  // RotateRefreshToken retires params.OldID and issues params.NewID in the same
  // family, in one transaction, and returns the row it retired.
  // ErrResourceNotFound means the old token was not claimable: unknown, expired, or already rotated.
  async rotateRefreshToken(
    ctx: AbortSignal,
    params: RotateRefreshTokenParameters,
  ): Promise<RefreshToken> {
    let rotated = new RefreshToken();
    await this.engine.withTx(ctx, async (q) => {
      let row;
      try {
        row = await q.consumeRefreshToken(ctx, {
          id: toPgUUID(params.oldId),
          replacedBy: toPgUUID(params.newId),
        });
      } catch (err) {
        if (isNoRows(err)) {
          throw new ErrResourceNotFound({
            resource: "refresh token",
            identifier: params.oldId,
          });
        }
        throw errorf(
          "failed to consume refresh token in database: %w",
          err,
        );
      }
      rotated = refreshTokenFromRow(row);
      try {
        await q.insertRefreshToken(ctx, {
          id: toPgUUID(params.newId),
          userId: row.userId,
          familyId: row.familyId,
          expiresAt: new PgTimestamptz({
            time: params.expiresAt,
            valid: true,
          }),
        });
      } catch (err) {
        throw errorf(
          "failed to insert the rotated refresh token into database: %w",
          err,
        );
      }
    });
    return rotated;
  }

  // GetRefreshToken explains why a token could not be claimed. replayGrace sets
  // how recent a rotation still counts as the same client asking twice.
  // replayGrace is a time.Duration: bigint nanoseconds.
  async getRefreshToken(
    ctx: AbortSignal,
    id: string,
    replayGrace: bigint,
  ): Promise<RefreshToken> {
    let row;
    try {
      row = await this.engine.queries.getRefreshToken(ctx, {
        id: toPgUUID(id),
        // Go: pgtype.Interval{Microseconds: replayGrace.Microseconds()}.
        // Duration.Microseconds truncates toward zero.
        replayGrace: new PgInterval({
          microseconds: replayGrace / 1000n,
          valid: true,
        }),
      });
    } catch (err) {
      if (isNoRows(err)) {
        throw new ErrResourceNotFound({
          resource: "refresh token",
          identifier: id,
        });
      }
      throw errorf(
        "failed to retrieve refresh token from database: %w",
        err,
      );
    }
    const token = refreshTokenFromRow({
      id: row.id,
      userId: row.userId,
      familyId: row.familyId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      usedAt: row.usedAt,
      replacedBy: row.replacedBy,
    });
    // UsedRecently is nullable to sqlc; NULL means not used, i.e. false.
    token.usedRecently = row.usedRecently !== null && row.usedRecently;
    return token;
  }

  // DeleteRefreshTokenFamily revokes a whole sign-in chain; used when a replayed
  // token is detected.
  async deleteRefreshTokenFamily(
    ctx: AbortSignal,
    familyId: string,
  ): Promise<void> {
    try {
      await this.engine.queries.deleteRefreshTokenFamily(
        ctx,
        toPgUUID(familyId),
      );
    } catch (err) {
      throw errorf(
        "failed to delete refresh token family from database: %w",
        err,
      );
    }
  }

  async deleteExpiredRefreshTokens(
    ctx: AbortSignal,
    userId: string,
  ): Promise<void> {
    try {
      await this.engine.queries.deleteExpiredRefreshTokensForUser(
        ctx,
        toPgUUID(userId),
      );
    } catch (err) {
      throw errorf(
        "failed to delete expired refresh tokens from database: %w",
        err,
      );
    }
  }
}

export function newPostgresRefreshTokenRepository(
  engine: Engine,
): PostgresRefreshTokenRepository {
  return new PostgresRefreshTokenRepository(engine);
}

function refreshTokenFromRow(row: PgdbRefreshToken): RefreshToken {
  const token = new RefreshToken({
    id: row.id.string(),
    userId: row.userId.string(),
    familyId: row.familyId.string(),
    expiresAt: row.expiresAt.time,
    usedAt: fromPgTimestamptz(row.usedAt),
  });
  if (row.replacedBy.valid) {
    token.replacedBy = row.replacedBy.string();
  }
  return token;
}
