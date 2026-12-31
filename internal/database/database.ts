// Port of internal/database/database.go: DB URL validation, the
// SQLSTATE classification helpers repositories branch on, pool
// configuration from the environment, and the Engine that pairs
// the generated Queries with the driver handle.
//
// The driver itself is a seam (stage4-freeze.md D-4): node-postgres
// on Node/Bun/Workers/Vercel, deno-postgres on Supabase Edge, both
// behind the frozen Executor interface in pgdb/runtime.ts and both
// living in platform/<runtime>/. The composition root injects the
// factory through initPostgresDriver; without it,
// newPostgresEngine fails closed instead of pretending a pool
// exists. TODO(port): platform driver adapters (pg/deno-postgres)
// behind PostgresDriverFactory (gap: platform ports not yet landed)

import { configLogger, getEnv } from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import { parseUrl } from "../gostd/net_url.ts";
import { atoi } from "../gostd/strconv.ts";
import { parseDuration } from "../gostd/time.ts";
import { PortError, errorsAs, errorsIs } from "../types/errors.ts";
import { Queries } from "./postgres/pgdb/db.ts";
import {
  DbError,
  errNoRows,
  type Executor,
} from "./postgres/pgdb/runtime.ts";

// Interface bridge: repositories branch on these two through the
// database package surface (database.IsUniqueViolation's siblings
// in Go), so they are re-exported here with identity intact — the
// same DbError class and the same errNoRows singleton the
// generated layer throws, never copies.
export { DbError, errNoRows };

// Context sentinels (Go context.Canceled / context.DeadlineExceeded)
// for the database paths that branch on them.
// TODO(port): move to a shared context module when one lands; the
// providers shards carry shard-local copies with distinct identity,
// which must be unified there (gap: no context module yet)
export const errContextCanceled = new PortError("context canceled", {
  code: "Canceled",
});
export const errContextDeadlineExceeded = new PortError(
  "context deadline exceeded",
  { code: "DeadlineExceeded" },
);

// contextError maps an aborted signal to Go's ctx.Err(): the
// sentinel itself, by identity, always. A timeout reason
// (AbortSignal.timeout) or an abort carrying the deadline sentinel
// is context.DeadlineExceeded; everything else — the default
// AbortError, a custom cancel cause (context.WithCancelCause) — is
// context.Canceled. The custom cause stays reachable as
// signal.reason (Go's context.Cause); wrapping it into a fresh
// error here would break the sentinel identity callers check with
// errorsIs / ===, which is the whole point of a sentinel.
export function contextError(signal: AbortSignal): PortError {
  const reason: unknown = signal.reason;
  if (
    reason === errContextDeadlineExceeded ||
    (reason instanceof Error && reason.name === "TimeoutError") ||
    (typeof reason === "object" &&
      reason !== null &&
      (reason as { name?: unknown }).name === "TimeoutError")
  ) {
    return errContextDeadlineExceeded;
  }
  return errContextCanceled;
}

export function isValidDbUrl(str: string): boolean {
  let parsedUrl;
  try {
    parsedUrl = parseUrl(str);
  } catch {
    return false;
  }
  // No helpers.IsValidURL check here because some DBs don't have a host
  return parsedUrl.scheme !== "";
}

// IsUniqueViolation: SQLSTATE 23505 through any wrap. The check is
// on the DbError shape the executor interface guarantees, never on
// message text (PORTING.md section 10 error matrix).
export function isUniqueViolation(err: unknown): boolean {
  const pgErr = errorsAs(err, DbError);
  return pgErr !== null && pgErr.sqlState === "23505";
}

export function isNoRows(err: unknown): boolean {
  return errorsIs(err, errNoRows);
}

// IsForeignKeyViolation covers both ways a foreign key can refuse a
// write. They are different SQLSTATEs and the distinction is easy
// to miss: pointing at a row that does not exist raises
// foreign_key_violation, while deleting a row something still
// points at raises restrict_violation when the constraint is ON
// DELETE RESTRICT. Checking only the first turns "this role is
// still assigned" into an opaque 500.
export function isForeignKeyViolation(err: unknown): boolean {
  const pgErr = errorsAs(err, DbError);
  return (
    pgErr !== null &&
    (pgErr.sqlState === "23503" || // "foreign_key_violation"
      pgErr.sqlState === "23001") // "restrict_violation"
  );
}

// Dbtx is database.DBTX: the generated layer's executor plus pool
// lifecycle. Begin is Executor.transaction (D-4); Close releases
// the pool.
export interface Dbtx extends Executor {
  close(): Promise<void>;
}

// Engine is database.Engine: the generated Queries bound to the
// pool, plus the pool handle itself. Go embeds *pgdb.Queries; the
// port keeps it as the named `queries` field because TS has no
// embedding and a spread would fork the method set.
export class Engine {
  queries: Queries;
  db: Dbtx | null;

  constructor(init?: Partial<Engine>) {
    this.queries = init?.queries as Queries;
    this.db = init?.db ?? null;
  }

  close(): Promise<void> {
    if (this.db !== null) {
      configLogger().printf(
        "🔌 [DATABASE] Shutting down database connection...",
      );
      return this.db.close();
    }
    return Promise.resolve();
  }

  // WithTx executes a set of queries inside a single PostgreSQL
  // transaction. If the callback throws, the transaction is rolled
  // back and the callback's error propagates unwrapped, as Go
  // returns it. Otherwise it is committed.
  async withTx(
    ctx: AbortSignal,
    fn: (q: Queries) => Promise<void>,
  ): Promise<void> {
    const db = this.db;
    if (db === null) {
      throw new PortError(
        "failed to begin transaction: database engine has no pool",
      );
    }
    let fnStarted = false;
    let fnFailed = false;
    try {
      await db.transaction(
        async (tx) => {
          fnStarted = true;
          try {
            await fn(new Queries(tx));
          } catch (err) {
            fnFailed = true;
            throw err;
          }
        },
        { signal: ctx },
      );
    } catch (err) {
      if (fnFailed) {
        throw err;
      }
      // The callback never ran: begin failed. It ran and
      // succeeded: commit failed. The executor seam cannot split
      // those further, and Go's two messages are preserved.
      throw new PortError(
        sprintf(
          fnStarted
            ? "failed to commit transaction: %v"
            : "failed to begin transaction: %v",
          err instanceof Error ? err.message : err,
        ),
        { causes: [err] },
      );
    }
  }
}

export class Config {
  connStr = "";
  maxConns = 0;
  minConns = 0;
  // time.Duration nanoseconds.
  maxConnLifetime = 0n;
  maxConnIdleTime = 0n;

  constructor(init?: Partial<Config>) {
    Object.assign(this, init);
  }
}

// int32Of is Go's int32(int) conversion: wrap modulo 2^32.
function int32Of(value: bigint): number {
  const wrapped = BigInt.asIntN(32, value);
  return Number(wrapped);
}

export function loadDbConfigFromEnv(): Config {
  const maxConnsStr = getEnv("DB_MAX_CONNS");
  const minConnsStr = getEnv("DB_MIN_CONNS");
  const maxLifetimeStr = getEnv("DB_MAX_CONN_LIFETIME");
  const maxIdleTimeStr = getEnv("DB_MAX_CONN_IDLE_TIME");

  // Go ignores every parse error here: a malformed value is the
  // zero value, and the pool constructor applies its own defaults
  // for non-positive sizes. Atoi's range error returns the clamped
  // bound, which int32() then wraps; that is preserved.
  let maxConns = 0n;
  try {
    maxConns = atoi(maxConnsStr);
  } catch {
    maxConns = clampedAtoi(maxConnsStr);
  }
  let minConns = 0n;
  try {
    minConns = atoi(minConnsStr);
  } catch {
    minConns = clampedAtoi(minConnsStr);
  }
  let maxLifetime = 0n;
  try {
    maxLifetime = parseDuration(maxLifetimeStr);
  } catch {
    maxLifetime = 0n;
  }
  let maxIdleTime = 0n;
  try {
    maxIdleTime = parseDuration(maxIdleTimeStr);
  } catch {
    maxIdleTime = 0n;
  }

  return new Config({
    connStr: getEnv("DB_URL"),
    maxConns: int32Of(maxConns),
    minConns: int32Of(minConns),
    maxConnLifetime: maxLifetime,
    maxConnIdleTime: maxIdleTime,
  });
}

function clampedAtoi(str: string): bigint {
  // strconv.Atoi returns the clamped int64 bound on a range error
  // and 0 on a syntax error.
  if (/^[+-]?\d+$/.test(str)) {
    return str.startsWith("-") ? -(2n ** 63n) : 2n ** 63n - 1n;
  }
  return 0n;
}

// PostgresPoolHandle is what a platform driver adapter returns: the
// pool as a Dbtx plus the startup ping Go runs before declaring
// the pool established.
export interface PostgresPoolHandle extends Dbtx {
  ping(ctx: AbortSignal): Promise<void>;
}

// PostgresDriverFactory mirrors the three pgxpool steps
// NewPostgresEngine distinguishes, so its three error messages
// stay distinguishable: parse the connection string, spawn the
// pool with the configured limits, then ping.
export interface PostgresDriverFactory {
  parseConfig(connStr: string): unknown;
  createPool(
    ctx: AbortSignal,
    parsedConfig: unknown,
    config: Config,
  ): Promise<PostgresPoolHandle>;
}

let driverFactory: PostgresDriverFactory | null = null;

// initPostgresDriver is the composition-root wiring for the D-4
// driver seam. Passing null unwires it (tests, stateless mode).
export function initPostgresDriver(
  factory: PostgresDriverFactory | null,
): void {
  driverFactory = factory;
}

export async function newPostgresEngine(
  ctx: AbortSignal,
  dbConfig: Config,
): Promise<Engine> {
  const factory = driverFactory;
  if (factory === null) {
    throw new PortError(
      "database configuration error: no Postgres driver is wired " +
        "(TODO(port): platform driver adapter, D-4)",
    );
  }
  let parsedConfig: unknown;
  try {
    parsedConfig = factory.parseConfig(dbConfig.connStr);
  } catch (err) {
    throw new PortError(
      sprintf(
        "database configuration error: %v",
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }

  let pool: PostgresPoolHandle;
  try {
    pool = await factory.createPool(ctx, parsedConfig, dbConfig);
  } catch (err) {
    throw new PortError(
      sprintf(
        "failed to spawn pgx connection pool: %v",
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }

  try {
    await pool.ping(ctx);
  } catch (err) {
    await pool.close().catch(() => undefined);
    throw new PortError(
      sprintf(
        "database system is unreachable: %v",
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }

  configLogger().printf(
    "🔌 [DATABASE] Connection pool established successfully",
  );

  return new Engine({
    queries: new Queries(pool),
    db: pool,
  });
}
