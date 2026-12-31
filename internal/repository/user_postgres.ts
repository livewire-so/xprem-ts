// Port of internal/repository/user_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, not
// yet merged into this base; see blob_postgres.ts for the database
// shard's actual scalar contract this file is adapted to. Import paths are the Go signatures' paths.

import {
  isNoRows,
  isUniqueViolation,
  type Engine,
} from "../database/database.ts";
import type { User as PgdbUser } from "../database/postgres/pgdb/models.ts";
import { errorf } from "../gostd/fmt.ts";
import { toLower, trimSpace } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errWouldLeaveNoAdmin,
} from "./errors.ts";
import {
  uuidParam,
  uuidString,
  timestamptzTime,
} from "./pgtypes.ts";

// User is a dashboard user account. PasswordHash is only populated by the
// lookups the auth flows need (by email, by id), never by listings, and must
// never leave the service layer. Times are bigint Unix nanoseconds
// (the time.Time scalar, D-13).
export class User {
  id = "";
  email = "";
  passwordHash = "";
  isAdmin = false;
  // Enabled gates every sign-in path. Accounts are enabled on creation; an
  // admin can revoke access without deleting the account, and SSO manual
  // validation provisions new accounts disabled until an admin approves them.
  enabled = false;
  createdAt: bigint = zeroTime;
  // Nil until the account's first successful sign-in.
  lastConnectedAt: bigint | null = null;
  // SessionVersion is the account's security generation; every dashboard JWT
  // carries the value it was minted with, and a mismatch means the session was
  // revoked. Only the lookups that authenticate populate it; GetUsers does not.
  sessionVersion = 0;

  constructor(init?: Partial<User>) {
    Object.assign(this, init);
  }
}

export class InsertUserParameters {
  id = "";
  email = "";
  passwordHash = "";
  isAdmin = false;
  enabled = false;

  constructor(init?: Partial<InsertUserParameters>) {
    Object.assign(this, init);
  }
}

// NormalizeEmail is the single place an email is canonicalized before hitting
// the users table. Rows are always stored in this form, which is what lets the
// plain UNIQUE(email) constraint enforce case-insensitive uniqueness.
export function normalizeEmail(email: string): string {
  return toLower(trimSpace(email));
}

export class PostgresUserRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async insertUser(
    ctx: AbortSignal,
    params: InsertUserParameters,
  ): Promise<User> {
    const email = normalizeEmail(params.email);
    let row;
    try {
      row = await this.engine.queries.insertUser(ctx, {
        id: uuidParam(params.id),
        email,
        passwordHash: params.passwordHash,
        isAdmin: params.isAdmin,
        enabled: params.enabled,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ErrResourceAlreadyExists({
          resource: "user",
          identifier: email,
        });
      }
      throw errorf("failed to insert user into database: %w", err);
    }
    return new User({
      id: uuidString(row.id),
      email: row.email,
      isAdmin: row.isAdmin,
      enabled: row.enabled,
      createdAt: timestamptzTime(row.createdAt),
    });
  }

  async getUserByEmail(ctx: AbortSignal, email: string): Promise<User> {
    const normalizedEmail = normalizeEmail(email);
    let row;
    try {
      row = await this.engine.queries.getUserByEmail(ctx, normalizedEmail);
    } catch (err) {
      if (isNoRows(err)) {
        throw new ErrResourceNotFound({
          resource: "user",
          identifier: normalizedEmail,
        });
      }
      throw errorf("failed to retrieve user from database: %w", err);
    }
    return userFromRow(row);
  }

  async getUserById(ctx: AbortSignal, id: string): Promise<User> {
    let row;
    try {
      row = await this.engine.queries.getUserById(ctx, uuidParam(id));
    } catch (err) {
      if (isNoRows(err)) {
        throw new ErrResourceNotFound({ resource: "user", identifier: id });
      }
      throw errorf("failed to retrieve user from database: %w", err);
    }
    return userFromRow(row);
  }

  async getUsers(ctx: AbortSignal): Promise<User[]> {
    let rows;
    try {
      rows = await this.engine.queries.getUsers(ctx);
    } catch (err) {
      throw errorf("failed to retrieve users from database: %w", err);
    }
    rows = rows ?? [];
    const users: User[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      users[i] = new User({
        id: uuidString(row.id),
        email: row.email,
        isAdmin: row.isAdmin,
        enabled: row.enabled,
        createdAt: timestamptzTime(row.createdAt),
        lastConnectedAt: row.lastConnectedAt,
      });
    }
    return users;
  }

  async deleteUserById(ctx: AbortSignal, id: string): Promise<void> {
    let commandTag;
    try {
      commandTag = await this.engine.queries.deleteUserById(
        ctx,
        uuidParam(id),
      );
    } catch (err) {
      throw errorf("failed to delete user from database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      // The guarded query matches no row both for a missing user and for the
      // last remaining admin, so look the row up to tell the two apart.
      await this.getUserById(ctx, id);
      throw errWouldLeaveNoAdmin;
    }
  }

  async updateUserPassword(
    ctx: AbortSignal,
    id: string,
    passwordHash: string,
  ): Promise<void> {
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateUserPasswordById(ctx, {
        id: uuidParam(id),
        passwordHash,
      });
    } catch (err) {
      throw errorf("failed to update user password in database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({ resource: "user", identifier: id });
    }
  }

  async updateUserIsAdmin(
    ctx: AbortSignal,
    id: string,
    isAdmin: boolean,
  ): Promise<void> {
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateUserIsAdminById(ctx, {
        id: uuidParam(id),
        isAdmin,
      });
    } catch (err) {
      throw errorf("failed to update user admin flag in database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      // The guarded query matches no row both for a missing user and for the
      // last remaining admin, so look the row up to tell the two apart.
      await this.getUserById(ctx, id);
      throw errWouldLeaveNoAdmin;
    }
  }

  async updateUserEnabled(
    ctx: AbortSignal,
    id: string,
    enabled: boolean,
  ): Promise<void> {
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateUserEnabledById(ctx, {
        id: uuidParam(id),
        enabled,
      });
    } catch (err) {
      throw errorf("failed to update user enabled flag in database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      // The guarded query matches no row both for a missing user and for the
      // last remaining enabled admin, so look the row up to tell the two apart.
      await this.getUserById(ctx, id);
      throw errWouldLeaveNoAdmin;
    }
  }

  // BumpUserSessionVersion revokes every session the account currently holds:
  // each of its live JWTs carries the previous generation and stops validating
  // on its next use, access tokens included.
  async bumpUserSessionVersion(
    ctx: AbortSignal,
    id: string,
  ): Promise<void> {
    let commandTag;
    try {
      commandTag = await this.engine.queries.bumpUserSessionVersion(
        ctx,
        uuidParam(id),
      );
    } catch (err) {
      throw errorf(
        "failed to bump user session version in database: %w",
        err,
      );
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({ resource: "user", identifier: id });
    }
  }

  async touchUserLastConnected(
    ctx: AbortSignal,
    id: string,
  ): Promise<void> {
    try {
      await this.engine.queries.touchUserLastConnectedAt(ctx, uuidParam(id));
    } catch (err) {
      throw errorf(
        "failed to touch user last connection in database: %w",
        err,
      );
    }
  }
}

export function newPostgresUserRepository(
  engine: Engine,
): PostgresUserRepository {
  return new PostgresUserRepository(engine);
}

function userFromRow(row: PgdbUser): User {
  return new User({
    id: uuidString(row.id),
    email: row.email,
    passwordHash: row.passwordHash,
    isAdmin: row.isAdmin,
    enabled: row.enabled,
    createdAt: timestamptzTime(row.createdAt),
    lastConnectedAt: row.lastConnectedAt,
    sessionVersion: row.sessionVersion,
  });
}
