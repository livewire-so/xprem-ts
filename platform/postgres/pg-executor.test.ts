import assert from "node:assert/strict";
import test from "node:test";
import {
  Config,
  errContextCanceled,
  errContextDeadlineExceeded,
} from "../../internal/database/database.ts";
import { DbError, type Executor } from "../../internal/database/postgres/pgdb/runtime.ts";
import { PortError } from "../../internal/types/errors.ts";
import { createBunPostgresDriverFactory } from "../bun/postgres.ts";
import { createNodePostgresDriverFactory } from "../node/postgres.ts";
import { createVercelPostgresDriverFactory } from "../vercel/postgres.ts";
import { createWorkersPostgresDriverFactory } from "../workers/postgres.ts";
import {
  createPgDriverFactory,
  parsePgTextArray,
  PgPoolExecutor,
  pgTypeParsers,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryConfig,
} from "./pg-executor.ts";

const url = "postgresql://host/db";
const ctx = new AbortController().signal;
const empty = { rows: [], rowCount: 0 };
const activity = "SELECT pid, query_start, state FROM pg_stat_activity WHERE pid = $1";
const cancel = "SELECT pg_cancel_backend($1)";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

class FakePool implements PgPoolLike {
  configs: Record<string, unknown>[] = [];
  queries: PgQueryConfig[] = [];
  releases: (Error | undefined)[] = [];
  errorListeners: Array<(err: Error) => void> = [];
  connects = 0;
  ends = 0;
  pid?: number;
  respond: PgClientLike["query"] = async () => empty;

  factory = (config: Record<string, unknown>) => {
    this.configs.push(config);
    return this;
  };

  on(_event: "error", listener: (err: Error) => void): unknown {
    this.errorListeners.push(listener);
    return this;
  }

  async connect(): Promise<PgClientLike> {
    this.connects++;
    return {
      processID: this.pid,
      query: (query) => {
        this.queries.push(query);
        return this.respond(query);
      },
      release: (error) => { this.releases.push(error); },
    };
  }

  async end(): Promise<void> {
    this.ends++;
  }

  get sql(): string[] {
    return this.queries.map((q) => q.text);
  }

  executor(preparedStatements = false): PgPoolExecutor {
    return new PgPoolExecutor({ connectionString: url, poolFactory: this.factory, preparedStatements });
  }
}

function serverError(code: string) {
  return Object.assign(new Error("server message"), { code });
}

test("text parsers preserve precision, bytea, jsonb and default pg types", () => {
  const { getTypeParser: parse } = pgTypeParsers();
  const big = "9223372036854775807";
  const time = "2026-01-03 04:05:06.789123+00";
  assert.equal(parse(20)(big), big);
  assert.equal(parse(1184)(time), time);
  assert.equal(parse(1700)("123.400"), "123.400");
  assert.deepEqual(parse(17)("\\x00feff"), Uint8Array.of(0, 254, 255));
  assert.deepEqual(parse(17)("Aÿ"), Uint8Array.of(65, 255));
  assert.deepEqual(parse(3802)('{"n":42}'), { n: 42 });
  assert.deepEqual(parse(1016)("{" + big + ",NULL}"), [big, null]);
  assert.deepEqual(parse(1185)('{"' + time + '",NULL}'), [time, null]);
  assert.deepEqual(parse(1001)(String.raw`{"\\x0a0b",NULL}`), [Uint8Array.of(10, 11), null]);
  assert.equal(parse(16)("t"), true);
  assert.equal(parse(23)("42"), 42);
  assert.deepEqual(parse(1007)("{1,NULL,2}"), [1, null, 2]);
  assert.equal(parse(999999)("raw"), "raw");
});

test("array literals distinguish escaped, empty, quoted and null elements", () => {
  assert.deepEqual(parsePgTextArray("{}"), []);
  assert.deepEqual(
    parsePgTextArray(String.raw`{a,"b,c",NULL,"d\"e",\\,"NULL","",a\,b}`),
    ["a", "b,c", null, 'd"e', "\\", "NULL", "", "a,b"],
  );
  for (const bad of ["", "{", "{,}", "{a,}", "{,a}", "{a,,b}", '{"a}', '{"a"b}', "{{a}}", "{a\\}"]) {
    assert.throws(() => parsePgTextArray(bad), PortError);
  }
});

test("factory validates the scheme and maps pool limits and startup settings", async () => {
  const fake = new FakePool();
  const factory = createPgDriverFactory({ poolFactory: fake.factory, max: 3, min: 1, applicationName: "test" });
  for (const bad of ["", "  ", "host/db", "http://host/db"]) {
    assert.throws(() => factory.parseConfig(bad), PortError);
  }
  assert.deepEqual(factory.parseConfig("postgres:///db"), { connectionString: "postgres:///db" });
  const parsed = factory.parseConfig(url);
  await assert.rejects(factory.createPool(AbortSignal.abort(), parsed, new Config()),
    (err) => err === errContextCanceled);
  assert.equal(fake.configs.length, 0);
  const pool = await factory.createPool(ctx, parsed, new Config({
    maxConns: 9, minConns: 2, maxConnLifetime: 7_900_000_000n, maxConnIdleTime: 123_456_789n,
  }));
  const { types, ...options } = fake.configs[0];
  assert.equal(typeof (types as ReturnType<typeof pgTypeParsers>).getTypeParser, "function");
  assert.deepEqual(options, {
    connectionString: url, max: 9, min: 2, maxLifetimeSeconds: 7, idleTimeoutMillis: 123,
    application_name: "test", options: "-c DateStyle=ISO -c IntervalStyle=postgres",
  });
  await pool.close();
  const fallback = await factory.createPool(ctx, parsed, new Config());
  assert.equal(fake.configs[1].max, 3);
  assert.equal(fake.configs[1].min, 1);
  assert.ok(!("maxLifetimeSeconds" in fake.configs[1]));
  await fallback.close();
});

test("empty parameters preserve batch text and simple protocol, names are opt-in and stable", async () => {
  const fake = new FakePool();
  const pool = fake.executor(true);
  const batch = "SELECT 1;\nSELECT 1";
  // pg returns one result per command at runtime.
  fake.respond = async () => [empty, { rows: [[1]], rowCount: 1 }] as unknown as typeof empty;
  assert.deepEqual(await pool.query(batch, []), { rows: [[1]], rowCount: 1 });
  assert.deepEqual(fake.queries[0], { text: batch, rowMode: "array" });
  fake.respond = async () => empty;
  await pool.query(activity, [1]);
  await pool.query(activity, [2]);
  assert.match(fake.queries[1].name ?? "", /^xprem_[a-f0-9]+_[a-f0-9]+$/);
  assert.equal(fake.queries[1].name, fake.queries[2].name);
  assert.deepEqual(fake.queries[2].values, [2]);
  await fake.executor().query(activity, [3]);
  assert.deepEqual(fake.queries[3], { text: activity, values: [3], rowMode: "array" });
  assert.equal(fake.configs[0].application_name, "xprem");
  assert.equal(fake.connects, 4);
  assert.deepEqual(fake.releases, [undefined, undefined, undefined, undefined]);
});

test("positional rows copy views including offsets and nested arrays", async () => {
  const fake = new FakePool();
  const source = Uint8Array.of(0, 1, 2, 3);
  fake.respond = async () => ({
    rows: [[source.subarray(1, 3), [new DataView(source.buffer, 2, 1), null]]], rowCount: null,
  });
  const result = await fake.executor().query("SELECT 1", []);
  source.fill(0);
  assert.deepEqual(result, { rows: [[Uint8Array.of(1, 2), [Uint8Array.of(2), null]]], rowCount: 1 });
});

test("server errors preserve fields, connection failures discard the client", async () => {
  const fake = new FakePool();
  const pool = fake.executor();
  const fields = { constraint: "unique_name", table: "t", column: "name", detail: "duplicate" };
  fake.respond = async () => { throw Object.assign(serverError("23505"), fields); };
  await assert.rejects(pool.query("SELECT 1", []), {
    name: "DbError", message: "server message", sqlState: "23505", ...fields,
  });
  assert.deepEqual([...fake.releases], [undefined]);
  fake.respond = async () => { throw serverError("ECONNRESET"); };
  await assert.rejects(pool.query("SELECT 1", []), { name: "DbError", sqlState: null });
  assert.ok(fake.releases[1] instanceof DbError);
  const original = new DbError("original", { sqlState: "40001" });
  fake.respond = async () => { throw original; };
  await assert.rejects(pool.query("SELECT 1", []), (err) => err === original);
});

test("pre-abort prevents checkout, ping runs SELECT 1, close ends once", async () => {
  const fake = new FakePool();
  const pool = fake.executor();
  await assert.rejects(pool.query("SELECT 1", [], AbortSignal.abort()), (err) => err === errContextCanceled);
  assert.equal(fake.connects, 0);
  await pool.ping(ctx);
  assert.deepEqual(fake.sql, ["SELECT 1"]);
  await Promise.all([pool.close(), pool.close()]);
  assert.equal(fake.ends, 1);
});

test("idle-client pool errors are observed, never unhandled", async () => {
  // pg-pool re-emits an idle client's error as the pool's 'error'
  // event; without a listener the process dies when an idle
  // connection is terminated underneath the pool. The executor must
  // attach the guard at construction and route to the observer.
  const fake = new FakePool();
  const seen: Error[] = [];
  const pool = new PgPoolExecutor({
    connectionString: url,
    poolFactory: fake.factory,
    onIdleClientError: (err) => seen.push(err),
  });
  assert.equal(fake.errorListeners.length, 1);
  const fatal = new Error("terminating connection due to administrator command");
  fake.errorListeners[0](fatal);
  assert.deepEqual(seen, [fatal]);
  // The pool stays usable after an idle client is discarded.
  await pool.ping(ctx);
  await pool.close();

  // Without an observer the guard still attaches and swallows.
  const quiet = new FakePool();
  quiet.executor();
  assert.equal(quiet.errorListeners.length, 1);
  quiet.errorListeners[0](fatal);
});

test("transaction pins a single checkout and serializes concurrent queries", async () => {
  const fake = new FakePool();
  let busy = false;
  fake.respond = async () => {
    assert.equal(busy, false);
    busy = true;
    await Promise.resolve();
    busy = false;
    return empty;
  };
  const value = await fake.executor().transaction(async (tx) => {
    await Promise.all([tx.query("SELECT 1", []), tx.query("SELECT 1", [])]);
    return 42;
  });
  assert.equal(value, 42);
  assert.deepEqual(fake.sql, ["BEGIN", "SELECT 1", "SELECT 1", "COMMIT"]);
  assert.equal(fake.connects, 1);
  assert.deepEqual(fake.releases, [undefined]);
});

test("isolation and read-only settings apply to BEGIN, nested settings reject", async () => {
  const fake = new FakePool();
  const pool = fake.executor();
  for (const isolation of ["readCommitted", "repeatableRead", "serializable"] as const) {
    await pool.transaction(async (tx) => {
      await assert.rejects(tx.transaction(async () => {}, { isolation }), PortError);
      await assert.rejects(tx.transaction(async () => {}, { readOnly: false }), PortError);
    }, { isolation, readOnly: true });
  }
  assert.deepEqual(fake.sql, [
    "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY", "COMMIT",
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT",
    "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY", "COMMIT",
  ]);
});

test("rollback preserves callback error, commit failure maps and attempts rollback", async () => {
  const fake = new FakePool();
  const pool = fake.executor();
  const original = new PortError("callback");
  await assert.rejects(pool.transaction(async () => { throw original; }), (err) => err === original);
  fake.respond = async ({ text }) => {
    if (text === "COMMIT") throw serverError("40001");
    return empty;
  };
  await assert.rejects(pool.transaction(async () => {}), { name: "DbError", sqlState: "40001" });
  assert.deepEqual(fake.sql, ["BEGIN", "ROLLBACK", "BEGIN", "COMMIT", "ROLLBACK"]);
});

test("savepoints release on success and recover from a caught inner error", async () => {
  const fake = new FakePool();
  const failure = new PortError("inner");
  await fake.executor().transaction(async (tx) => {
    await tx.transaction(async (inner) => inner.transaction(async () => {}));
    await assert.rejects(tx.transaction(async () => { throw failure; }), (err) => err === failure);
    await tx.query("SELECT 1", []);
  });
  assert.equal(fake.connects, 1);
  assert.deepEqual(fake.sql, [
    "BEGIN", "SAVEPOINT xprem_sp_1", "SAVEPOINT xprem_sp_2",
    "RELEASE SAVEPOINT xprem_sp_2", "RELEASE SAVEPOINT xprem_sp_1",
    "SAVEPOINT xprem_sp_1", "ROLLBACK TO SAVEPOINT xprem_sp_1",
    "RELEASE SAVEPOINT xprem_sp_1", "SELECT 1", "COMMIT",
  ]);
});

test("abort interrupts a suspended callback and closes its executor", async () => {
  const fake = new FakePool();
  const controller = new AbortController();
  const started = deferred<Executor>();
  const gate = deferred<void>();
  const pending = fake.executor().transaction(async (tx) => {
    started.resolve(tx);
    await gate.promise;
  }, { signal: controller.signal });
  const tx = await started.promise;
  controller.abort();
  await assert.rejects(pending, (err) => err === errContextCanceled);
  await assert.rejects(tx.query("SELECT 1", []), PortError);
  gate.resolve();
  assert.deepEqual(fake.sql, ["BEGIN", "ROLLBACK"]);
});

test("late abort cannot rewrite commit outcome", async () => {
  const fake = new FakePool();
  const controller = new AbortController();
  fake.respond = async ({ text }) => {
    if (text === "COMMIT") controller.abort();
    return empty;
  };
  const result = await fake.executor().transaction(async () => 42, { signal: controller.signal });
  assert.equal(result, 42);
  assert.deepEqual(fake.sql, ["BEGIN", "COMMIT"]);
});

test("server cancellation stays a DbError without an adapter cancel", async () => {
  const fake = new FakePool();
  fake.respond = async () => { throw serverError("57014"); };
  await assert.rejects(fake.executor().ping(ctx), { name: "DbError", sqlState: "57014" });
  assert.deepEqual(fake.releases, [undefined]);
});

test("caller cancellation verifies identity twice outside the main pool", async () => {
  const main = new FakePool();
  const observer = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  const observed = deferred<void>();
  main.pid = 123;
  main.respond = () => running.promise;
  const timestamp = "2099-12-31 01:02:03.123456+00";
  observer.respond = async ({ text }) => {
    if (text === activity) {
      observed.resolve();
      return { rows: [[123, timestamp, "active"]], rowCount: 1 };
    }
    running.reject(serverError("57014"));
    return { rows: [[true]], rowCount: 1 };
  };
  const pool = new PgPoolExecutor({
    connectionString: url, max: 8, poolFactory: main.factory, cancelPoolFactory: observer.factory,
  });
  const pending = pool.ping(controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observer.connects, 0); // lazy: no cancel connection before abort
  controller.abort(errContextDeadlineExceeded);
  await observed.promise;
  await assert.rejects(pending, (err) => err === errContextDeadlineExceeded);
  assert.deepEqual(main.sql, ["SELECT 1"]);
  assert.deepEqual(main.releases, [undefined]);
  assert.equal(observer.configs[0].max, 1);
  assert.equal(observer.connects, 1);
  assert.equal(observer.ends, 1);
  assert.deepEqual(observer.queries, [activity, activity, cancel].map((text) => ({
    text, rowMode: "array", values: [123],
  })));
});

test("unknown PID, stale identity or changed query destroys the checkout without cancel", async () => {
  for (const scenario of ["missing", "stale", "changed", "wrong pid"]) {
    const main = new FakePool();
    const observer = new FakePool();
    const controller = new AbortController();
    const running = deferred<typeof empty>();
    if (scenario !== "missing") main.pid = 123;
    main.respond = () => {
      controller.abort();
      return running.promise;
    };
    observer.respond = async () => {
      const start = scenario === "stale" ? "2001-01-01 00:00:00+00"
        : "2099-12-31 01:02:03.12345" + observer.queries.length + "+00";
      return { rows: [[scenario === "wrong pid" ? 456 : 123, start, "active"]], rowCount: 1 };
    };
    const pool = new PgPoolExecutor({
      connectionString: url, poolFactory: main.factory, cancelPoolFactory: observer.factory,
    });
    await assert.rejects(pool.ping(controller.signal), (err) => err === errContextCanceled);
    running.reject(serverError("57014"));
    assert.deepEqual(main.releases, [errContextCanceled]);
    assert.equal(observer.ends, scenario === "missing" ? 0 : 1);
    assert.deepEqual(observer.sql, scenario === "missing" ? [] :
      scenario === "changed" ? [activity, activity] : [activity]);
  }
});

test("a server timeout during identity verification cannot trigger a late cancel", async () => {
  const main = new FakePool();
  const observer = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  main.pid = 123;
  main.respond = () => running.promise;
  observer.respond = async () => {
    if (observer.queries.length === 2) {
      running.reject(serverError("57014"));
      await Promise.resolve();
    }
    return { rows: [[123, "2099-12-31 01:02:03.123456+00", "active"]], rowCount: 1 };
  };
  const pool = new PgPoolExecutor({
    connectionString: url, poolFactory: main.factory, cancelPoolFactory: observer.factory,
  });
  const pending = pool.ping(controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: "DbError", sqlState: "57014" });
  assert.deepEqual(observer.sql, [activity, activity]);
  assert.deepEqual(main.releases, [undefined]);
});

test("runtime factories select binding, cap and statement defaults", async () => {
  const hyperdrive = { connectionString: "postgres://binding/db" };
  for (const runtime of ["node", "bun", "workers", "vercel"]) {
    const fake = new FakePool();
    const defaults = { poolFactory: fake.factory, max: 5 };
    const factory = runtime === "workers" ? createWorkersPostgresDriverFactory(hyperdrive, defaults)
      : runtime === "vercel" ? createVercelPostgresDriverFactory(defaults)
      : runtime === "bun" ? createBunPostgresDriverFactory(defaults)
      : createNodePostgresDriverFactory(defaults);
    const parsed = factory.parseConfig(runtime === "workers" ? "" : url);
    const config = new Config({ connStr: url, maxConns: 20, minConns: 2 });
    const pool = await factory.createPool(ctx, parsed, config);
    const direct = runtime === "node" || runtime === "bun";
    if (runtime === "workers") {
      // Ephemeral mode builds no shared pool at createPool time; the
      // per-checkout pool appears with the first query below.
      assert.equal(fake.configs.length, 0);
    } else {
      assert.equal(fake.configs[0].max, direct ? 20 : 1);
      assert.equal(fake.configs[0].min, direct ? 2 : 1);
      assert.equal(fake.configs[0].connectionString, url);
    }
    assert.equal(config.maxConns, 20);
    await pool.query(activity, [123]);
    assert.equal("name" in fake.queries[0], runtime === "workers");
    if (runtime === "workers") {
      assert.equal(fake.configs.length, 1);
      assert.equal(fake.configs[0].max, 1);
      assert.equal(fake.configs[0].min, 0);
      assert.equal(fake.configs[0].connectionString, hyperdrive.connectionString);
      // The checkout's pool is already ended; close() has no shared
      // pool left to end.
      assert.equal(fake.ends, 1);
    }
    await pool.close();
    if (runtime === "workers") assert.equal(fake.ends, 1);
  }
});

test("workers factory: fresh pool per checkout, no lifetime or idle timers", async () => {
  // Regression (local Workers measurement 2027-01-01): a pooled
  // client reused by a later request hung, and pg-pool's
  // maxLifetimeSeconds timer threw on workerd's numeric timer
  // handle, hanging the checkout. The default
  // DB_MAX_CONN_LIFETIME=30m / DB_MAX_CONN_IDLE_TIME=5m config must
  // therefore never reach pg-pool on this runtime, and no client
  // may survive its checkout.
  const pools: FakePool[] = [];
  const factory = createWorkersPostgresDriverFactory(
    { connectionString: "postgres://binding/db" },
    {
      poolFactory: (config) => {
        const pool = new FakePool();
        pool.configs.push(config);
        pools.push(pool);
        return pool;
      },
    },
  );
  const pool = await factory.createPool(
    ctx,
    factory.parseConfig(""),
    new Config({
      maxConns: 20,
      minConns: 2,
      maxConnLifetime: 1_800_000_000_000n,
      maxConnIdleTime: 300_000_000_000n,
    }),
  );
  await pool.query(activity, [123]);
  await pool.query(activity, [456]);
  await pool.transaction(async (tx) => {
    await tx.query("SELECT 1", [], ctx);
    await tx.query("SELECT 2", [], ctx);
  });
  // One pool per checkout; the transaction's two queries share its
  // single checkout (BEGIN + 2 + COMMIT on the third pool).
  assert.equal(pools.length, 3);
  for (const created of pools) {
    assert.equal(created.configs.length, 1);
    assert.equal(created.configs[0].max, 1);
    assert.equal(created.configs[0].min, 0);
    assert.ok(!("maxLifetimeSeconds" in created.configs[0]));
    assert.ok(!("idleTimeoutMillis" in created.configs[0]));
    assert.equal(created.connects, 1);
    assert.equal(created.ends, 1);
    assert.deepEqual(created.releases, [undefined]);
  }
  assert.deepEqual(pools[2].sql, ["BEGIN", "SELECT 1", "SELECT 2", "COMMIT"]);
  await pool.close();
  assert.deepEqual(pools.map((created) => created.ends), [1, 1, 1]);
});

test("ephemeral checkout ends its pool when connect fails", async () => {
  const fake = new FakePool();
  fake.connect = async () => {
    throw serverError("08006");
  };
  const executor = new PgPoolExecutor({
    connectionString: url,
    poolFactory: fake.factory,
    ephemeralClients: true,
    maxLifetimeSeconds: 1800,
    idleTimeoutMillis: 300_000,
  });
  await assert.rejects(executor.query("SELECT 1", []), { sqlState: "08006" });
  assert.equal(fake.ends, 1);
  assert.ok(!("maxLifetimeSeconds" in fake.configs[0]));
  assert.ok(!("idleTimeoutMillis" in fake.configs[0]));
});

test("ephemeral abort during connect rejects promptly and ends the pool once", async () => {
  const fake = new FakePool();
  const checkout = deferred<PgClientLike>();
  const client = await fake.connect();
  fake.connect = () => checkout.promise;
  const controller = new AbortController();
  const executor = new PgPoolExecutor({
    connectionString: url,
    poolFactory: fake.factory,
    ephemeralClients: true,
  });
  const pending = executor.query("SELECT 1", [], controller.signal);
  controller.abort();
  // Rejects on the abort, without waiting for the connect to settle.
  await assert.rejects(pending, (err) => err === errContextCanceled);
  checkout.resolve(client);
  await checkout.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.sql, []);
  assert.deepEqual(fake.releases, [undefined]);
  assert.equal(fake.ends, 1);
});

test("close during an ephemeral checkout ends its pool exactly once", async () => {
  const fake = new FakePool();
  const running = deferred<typeof empty>();
  fake.respond = () => running.promise;
  const executor = new PgPoolExecutor({
    connectionString: url,
    poolFactory: fake.factory,
    ephemeralClients: true,
  });
  const pending = executor.query("SELECT 1", []);
  await new Promise((resolve) => setImmediate(resolve));
  await executor.close();
  assert.equal(fake.ends, 1);
  running.resolve(empty);
  await pending;
  // Release reached the same memoized disposal, not a second end().
  assert.equal(fake.ends, 1);
});

test("abort while waiting for a checkout returns the late client without executing", async () => {
  const fake = new FakePool();
  const checkout = deferred<PgClientLike>();
  const client = await fake.connect();
  fake.connect = () => checkout.promise;
  const controller = new AbortController();
  const pending = fake.executor().ping(controller.signal);
  controller.abort();
  await assert.rejects(pending, (err) => err === errContextCanceled);
  checkout.resolve(client);
  await checkout.promise;
  assert.deepEqual(fake.sql, []);
  assert.deepEqual(fake.releases, [undefined]);
});

test("transaction abort reaches the active query and teardown replaces rollback if PID is missing", async () => {
  const fake = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  fake.respond = async ({ text }) => {
    if (text !== "SELECT 1") return empty;
    controller.abort();
    return running.promise;
  };
  const pending = fake.executor().transaction(
    (tx) => tx.query("SELECT 1", [], ctx),
    { signal: controller.signal },
  );
  await assert.rejects(pending, (err) => err === errContextCanceled);
  running.reject(serverError("57014"));
  assert.deepEqual(fake.releases, [errContextCanceled]);
  assert.deepEqual(fake.sql, ["BEGIN", "SELECT 1"]);
});
