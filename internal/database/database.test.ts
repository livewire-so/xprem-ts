// Judge tests for database.go port: URL validation, SQLSTATE
// classification through wraps, env config parsing with Go's
// ignored-error semantics, driver-seam failure phases, and WithTx
// error shapes.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import {
  Config,
  DbError as ReExportedDbError,
  Engine,
  contextError,
  errContextCanceled,
  errContextDeadlineExceeded,
  errNoRows as reExportedErrNoRows,
  initPostgresDriver,
  isForeignKeyViolation,
  isNoRows,
  isUniqueViolation,
  isValidDbUrl,
  loadDbConfigFromEnv,
  newPostgresEngine,
  type PostgresPoolHandle,
} from "./database.ts";
import { Queries } from "./postgres/pgdb/db.ts";
import {
  DbError,
  errNoRows,
  type Executor,
  type QueryResult,
} from "./postgres/pgdb/runtime.ts";

const env = new Map<string, string>();
const logLines: string[] = [];
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  logLines.length = 0;
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: {
      printf: (format, ...args) => {
        logLines.push(
          format.replace(/%[sv]/g, () => String(args.shift())),
        );
      },
      fatalf: (format, ...args) => {
        throw new PortError(
          format.replace(/%[sv]/g, () => String(args.shift())),
        );
      },
    },
  });
}

const ctx = new AbortController().signal;

test("isValidDbUrl mirrors url.Parse + scheme check", () => {
  assert.equal(isValidDbUrl("postgres://host/db"), true);
  assert.equal(isValidDbUrl("postgres:///db"), true);
  assert.equal(isValidDbUrl(""), false);
  assert.equal(isValidDbUrl("host/db"), false);
  assert.equal(isValidDbUrl("://missing-scheme"), false);
  assert.equal(isValidDbUrl("postgres://ho st/db"), false);
});

test("SQLSTATE helpers classify through wraps, by code not message", () => {
  const unique = new DbError("duplicate", { sqlState: "23505" });
  const wrapped = new PortError("insert app: duplicate", {
    causes: [unique],
  });
  assert.equal(isUniqueViolation(wrapped), true);
  assert.equal(isUniqueViolation(new DbError("x", { sqlState: "23503" })), false);
  assert.equal(isUniqueViolation(new Error("23505")), false);
  assert.equal(
    isForeignKeyViolation(new DbError("x", { sqlState: "23503" })),
    true,
  );
  assert.equal(
    isForeignKeyViolation(new DbError("x", { sqlState: "23001" })),
    true,
  );
  assert.equal(
    isForeignKeyViolation(new DbError("x", { sqlState: "23505" })),
    false,
  );
  assert.equal(isNoRows(errNoRows), true);
  assert.equal(
    isNoRows(new PortError("wrap", { causes: [errNoRows] })),
    true,
  );
  assert.equal(isNoRows(new Error("no rows in result set")), false);
});

test("contextError returns the sentinel itself, by identity", async () => {
  const canceled = new AbortController();
  canceled.abort();
  assert.equal(contextError(canceled.signal), errContextCanceled);

  // A custom cancel cause (context.WithCancelCause) still maps to
  // the Canceled sentinel itself; the cause stays on signal.reason.
  const custom = new AbortController();
  const cause = new Error("operator stop");
  custom.abort(cause);
  assert.equal(contextError(custom.signal), errContextCanceled);
  assert.equal(custom.signal.reason, cause);

  const timedOut = AbortSignal.timeout(1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(contextError(timedOut), errContextDeadlineExceeded);
});

test("database re-exports DbError/errNoRows with identity intact", () => {
  assert.equal(ReExportedDbError, DbError);
  assert.equal(reExportedErrNoRows, errNoRows);
});

test("loadDbConfigFromEnv keeps Go ignored-error semantics", () => {
  setupEnv({
    DB_URL: "postgres://host/db",
    DB_MAX_CONNS: "25",
    DB_MIN_CONNS: "2",
    DB_MAX_CONN_LIFETIME: "30m",
    DB_MAX_CONN_IDLE_TIME: "5m",
  });
  const config = loadDbConfigFromEnv();
  assert.equal(config.connStr, "postgres://host/db");
  assert.equal(config.maxConns, 25);
  assert.equal(config.minConns, 2);
  assert.equal(config.maxConnLifetime, 1_800_000_000_000n);
  assert.equal(config.maxConnIdleTime, 300_000_000_000n);

  setupEnv({
    DB_MAX_CONNS: "not-a-number",
    DB_MIN_CONNS: "99999999999999999999999",
    DB_MAX_CONN_LIFETIME: "whenever",
  });
  const malformed = loadDbConfigFromEnv();
  assert.equal(malformed.maxConns, 0);
  // Atoi clamps to int64 max on range error; int32() wraps to -1.
  assert.equal(malformed.minConns, -1);
  assert.equal(malformed.maxConnLifetime, 0n);
});

class FakePool implements PostgresPoolHandle {
  closed = false;
  pingError: Error | null = null;
  transactionError: Error | null = null;
  beginFails = false;

  async query(): Promise<QueryResult> {
    return { rows: [], rowCount: 0 };
  }

  async transaction<T>(
    fn: (tx: Executor) => Promise<T>,
  ): Promise<T> {
    if (this.beginFails) {
      throw new Error("pool exhausted");
    }
    const result = await fn(this);
    if (this.transactionError) {
      throw this.transactionError;
    }
    return result;
  }

  async ping(): Promise<void> {
    if (this.pingError) throw this.pingError;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

test("newPostgresEngine fails closed without a wired driver", async () => {
  setupEnv();
  initPostgresDriver(null);
  await assert.rejects(
    () => newPostgresEngine(ctx, new Config({ connStr: "postgres://h/db" })),
    /no Postgres driver is wired/,
  );
});

test("newPostgresEngine preserves the three pgxpool error phases", async () => {
  setupEnv();
  const pool = new FakePool();
  initPostgresDriver({
    parseConfig: () => {
      throw new Error("bad dsn");
    },
    createPool: async () => pool,
  });
  await assert.rejects(
    () => newPostgresEngine(ctx, new Config()),
    /database configuration error: bad dsn/,
  );

  initPostgresDriver({
    parseConfig: () => ({}),
    createPool: async () => {
      throw new Error("spawn failed");
    },
  });
  await assert.rejects(
    () => newPostgresEngine(ctx, new Config()),
    /failed to spawn pgx connection pool: spawn failed/,
  );

  pool.pingError = new Error("refused");
  initPostgresDriver({
    parseConfig: () => ({}),
    createPool: async () => pool,
  });
  await assert.rejects(
    () => newPostgresEngine(ctx, new Config()),
    /database system is unreachable: refused/,
  );
  assert.equal(pool.closed, true);

  pool.pingError = null;
  pool.closed = false;
  const engine = await newPostgresEngine(ctx, new Config());
  assert.ok(engine.queries instanceof Queries);
  assert.ok(
    logLines.some((line) => line.includes("Connection pool established")),
  );
  await engine.close();
  assert.equal(pool.closed, true);
  initPostgresDriver(null);
});

test("withTx propagates callback errors unwrapped, wraps begin/commit", async () => {
  setupEnv();
  const pool = new FakePool();
  const engine = new Engine({ queries: new Queries(pool), db: pool });

  const callbackError = new PortError("domain failure");
  await assert.rejects(
    () =>
      engine.withTx(ctx, async () => {
        throw callbackError;
      }),
    (err: unknown) => err === callbackError,
  );

  pool.beginFails = true;
  await assert.rejects(
    () => engine.withTx(ctx, async () => undefined),
    /failed to begin transaction: pool exhausted/,
  );
  pool.beginFails = false;

  pool.transactionError = new Error("commit lost");
  await assert.rejects(
    () => engine.withTx(ctx, async () => undefined),
    /failed to commit transaction: commit lost/,
  );
  pool.transactionError = null;

  let ran = false;
  await engine.withTx(ctx, async (q) => {
    assert.ok(q instanceof Queries);
    ran = true;
  });
  assert.equal(ran, true);
  assert.equal(errorsIs(callbackError, callbackError), true);
});
