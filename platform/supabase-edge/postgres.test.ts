import assert from "node:assert/strict";
import test from "node:test";
import {
  Config,
  errContextCanceled,
  errContextDeadlineExceeded,
} from "../../internal/database/database.ts";
import { DbError, type Executor } from "../../internal/database/postgres/pgdb/runtime.ts";
import { PortError } from "../../internal/types/errors.ts";
import {
  createSupabaseEdgePostgresDriverFactory,
  SupabaseEdgePoolExecutor,
  type DenoClientLike,
  type DenoPoolLike,
} from "./postgres.ts";

const url = "postgresql://host/db";
const ctx = new AbortController().signal;
const empty = { rows: [], rowCount: 0 };
const backend = "SELECT pg_backend_pid()";
const activity = "SELECT pid, query_start FROM pg_stat_activity WHERE pid = $1";
const activityText = "SELECT pid, query_start::text FROM pg_stat_activity WHERE pid = $1";
const cancel = "SELECT pg_cancel_backend($1)";
const start = "2099-12-31 01:02:03.123456+00";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function serverError(code: string) {
  return Object.assign(new Error("server message"), { fields: { code } });
}

class FakePool implements DenoPoolLike {
  configs: [string, number][] = [];
  queries: Parameters<DenoClientLike["queryArray"]>[0][] = [];
  connects = 0;
  releases = 0;
  destroyed = 0;
  ends = 0;
  pid: number | null = 123;
  respond: DenoClientLike["queryArray"] = async () => empty;

  factory = (connectionString: string, size: number) => {
    this.configs.push([connectionString, size]);
    return this;
  };

  async connect(): Promise<DenoClientLike> {
    this.connects++;
    return {
      queryArray: (query) => {
        this.queries.push(query);
        if (query.text === backend) return Promise.resolve({ rows: [[this.pid]] });
        return this.respond(query);
      },
      release: () => { this.releases++; },
      end: async () => { this.destroyed++; },
    };
  }

  async end(): Promise<void> {
    this.ends++;
  }

  get sql(): string[] {
    return this.queries.map((q) => q.text);
  }

  executor(observer?: FakePool): SupabaseEdgePoolExecutor {
    return new SupabaseEdgePoolExecutor({
      connectionString: url,
      poolFactory: this.factory,
      cancelPoolFactory: observer?.factory,
    });
  }
}

test("positional rows and parameters preserve precision, offsets, nested arrays and nulls", async () => {
  const fake = new FakePool();
  const big = 9223372036854775807n;
  const bytes = Uint8Array.of(0, 1, 2, 3);
  const date = new Date("2026-01-03T04:05:06.789Z");
  const json = { id: 1 };
  fake.respond = async () => ({
    rows: [[big, date, bytes.subarray(1, 3), [null, [big, bytes]], "12.340", json]],
  });
  const text = "SELECT $1, $2, $3, $4";
  const result = await fake.executor().query(text, [big, undefined, bytes, [null, [big, undefined]]]);
  assert.deepEqual(fake.queries, [{
    text, args: [String(big), null, bytes, [null, [String(big), null]]],
  }]);
  assert.equal(fake.queries[0].args?.[2], bytes);
  bytes.fill(0);
  assert.deepEqual(result, {
    rows: [[String(big), "2026-01-03 04:05:06.789+00", Uint8Array.of(1, 2),
      [null, [String(big), Uint8Array.of(0, 1, 2, 3)]], "12.340", json]],
    rowCount: 1,
  });
});

test("empty params omit args for batches and driver rowCount wins", async () => {
  const fake = new FakePool();
  const text = "SELECT 1;\nUPDATE sample SET n = 2";
  fake.respond = async () => ({ rows: [], rowCount: 17 });
  assert.deepEqual(await fake.executor().query(text, []), { rows: [], rowCount: 17 });
  assert.deepEqual(fake.queries, [{ text }]);
});

test("server diagnostics survive mapping and connection errors discard the client", async () => {
  const fake = new FakePool();
  const pool = fake.executor();
  const fields = { constraint: "unique_name", table: "t", column: "name", detail: "duplicate" };
  fake.respond = async () => {
    throw Object.assign(new Error("duplicate key"), { fields: { code: "23505", ...fields } });
  };
  await assert.rejects(pool.query("INSERT", []), {
    name: "DbError", message: "duplicate key", sqlState: "23505", ...fields,
  });
  assert.equal(fake.releases, 1);
  fake.respond = async () => { throw Object.assign(new Error("offline"), { code: "ECONNRESET" }); };
  await assert.rejects(pool.query("SELECT 1", []), (err) => err instanceof DbError && err.sqlState === null);
  assert.equal(fake.destroyed, 1);
  fake.connect = async () => { throw new Error("connect failed"); };
  await assert.rejects(pool.ping(ctx), { name: "DbError", message: "connect failed", sqlState: null });
});

test("pre-abort avoids checkout, ping executes SELECT 1 and close ends once", async () => {
  const fake = new FakePool();
  const pool = fake.executor();
  const signal = AbortSignal.abort();
  await assert.rejects(pool.query("SELECT 1", [], signal), (err) => err === errContextCanceled);
  await assert.rejects(pool.transaction(async () => {}, { signal }), (err) => err === errContextCanceled);
  assert.equal(fake.connects, 0);
  await pool.ping(ctx);
  assert.deepEqual(fake.sql, [backend, "SELECT 1"]);
  assert.equal(fake.releases, 1);
  await Promise.all([pool.close(), pool.close()]);
  assert.equal(fake.ends, 1);
});

test("factory validates the scheme and caps an async pool factory at one", async () => {
  const fake = new FakePool();
  const factory = createSupabaseEdgePostgresDriverFactory({
    poolFactory: async (connectionString, size) => fake.factory(connectionString, size),
  });
  for (const bad of ["", "  ", "host/db", "http://host/db", "postgres://["]) {
    assert.throws(() => factory.parseConfig(bad), PortError);
  }
  assert.deepEqual(factory.parseConfig("postgres:///db"), { connectionString: "postgres:///db" });
  const parsed = factory.parseConfig(url);
  const config = new Config({ connStr: url, maxConns: 20, minConns: 2 });
  await assert.rejects(factory.createPool(AbortSignal.abort(), parsed, config),
    (err) => err === errContextCanceled);
  await assert.rejects(factory.createPool(ctx, null, config), PortError);
  const pool = await factory.createPool(ctx, parsed, config);
  assert.deepEqual(fake.configs, [[url, 1]]);
  assert.equal(config.maxConns, 20);
  await pool.close();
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
    await Promise.all([tx.query("SELECT 1", []), tx.query("SELECT 2", [])]);
    return 42;
  });
  assert.equal(value, 42);
  assert.deepEqual(fake.sql, ["BEGIN", "SELECT 1", "SELECT 2", "COMMIT"]);
  assert.equal(fake.connects, 1);
  assert.equal(fake.releases, 1);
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
  assert.deepEqual(fake.sql, [backend, "BEGIN", "ROLLBACK"]);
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
  assert.deepEqual(fake.sql, [backend, "BEGIN", "COMMIT"]);
});

test("server cancellation stays a DbError without an adapter cancel", async () => {
  const fake = new FakePool();
  fake.respond = async () => { throw serverError("57014"); };
  await assert.rejects(fake.executor().ping(ctx), { name: "DbError", sqlState: "57014" });
  assert.equal(fake.releases, 1);
});

test("verified cancellation uses a separate one-shot pool and preserves deadlines", async () => {
  const main = new FakePool();
  const observer = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  const observed = deferred<void>();
  main.respond = () => running.promise;
  observer.respond = async ({ text }) => {
    if (text === activity) {
      observed.resolve();
      return { rows: [[123, start]] };
    }
    running.reject(serverError("57014"));
    return { rows: [[true]] };
  };
  const pending = main.executor(observer).ping(controller.signal);
  await observed.promise;
  controller.abort(errContextDeadlineExceeded);
  await assert.rejects(pending, (err) => err === errContextDeadlineExceeded);
  assert.deepEqual(main.sql, [backend, "SELECT 1"]);
  assert.equal(main.releases, 1);
  assert.deepEqual(observer.configs, [[url, 1]]);
  assert.equal(observer.connects, 1);
  assert.equal(observer.releases, 1);
  assert.equal(observer.ends, 1);
  assert.deepEqual(observer.queries, [activity, activity, cancel].map((text) => ({
    text, args: [123],
  })));
});

test("a decoded Date requires exact text checks even within the same millisecond", async () => {
  const main = new FakePool();
  const observer = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  main.respond = () => running.promise;
  observer.respond = async ({ text }) => {
    if (text === activity) return { rows: [[123, new Date("2099-12-31T01:02:03.123Z")]] };
    if (observer.queries.length === 2) {
      controller.abort();
      return { rows: [[123, start]] };
    }
    return { rows: [[123, "2099-12-31 01:02:03.123457+00"]] };
  };
  await assert.rejects(main.executor(observer).ping(controller.signal), (err) => err === errContextCanceled);
  running.reject(serverError("57014"));
  assert.deepEqual(observer.sql, [activity, activityText, activityText]);
  assert.equal(main.destroyed, 1);
});

test("unverifiable identity or failed cancel destroys the active checkout", async () => {
  for (const scenario of ["missing", "stale", "changed", "wrong pid", "failed", "refused"]) {
    const main = new FakePool();
    const observer = new FakePool();
    const controller = new AbortController();
    const running = deferred<typeof empty>();
    if (scenario === "missing") main.pid = null;
    main.respond = () => {
      controller.abort();
      return running.promise;
    };
    observer.respond = async ({ text }) => {
      if (text === cancel) {
        if (scenario === "failed") throw new Error("observer disconnected");
        return { rows: [[false]] };
      }
      const timestamp = scenario === "stale" ? "2001-01-01 00:00:00+00"
        : scenario === "changed" ? "2099-12-31 01:02:03.12345" + observer.queries.length + "+00"
        : start;
      return { rows: [[scenario === "wrong pid" ? 456 : 123, timestamp]] };
    };
    await assert.rejects(main.executor(observer).ping(controller.signal), (err) => err === errContextCanceled);
    running.reject(serverError("57014"));
    assert.equal(main.destroyed, 1);
    assert.equal(main.releases, 0);
    assert.equal(observer.ends, scenario === "missing" ? 0 : 1);
    assert.deepEqual(observer.sql, scenario === "missing" ? [] :
      scenario === "changed" ? [activity, activity] :
      scenario === "failed" || scenario === "refused" ? [activity, activity, cancel] : [activity]);
  }
});

test("abort during checkout returns the late client without dispatching SQL", async () => {
  const main = new FakePool();
  const controller = new AbortController();
  const started = deferred<void>();
  const checkout = deferred<DenoClientLike>();
  const client = await main.connect();
  const released = deferred<void>();
  client.release = () => released.resolve();
  main.connect = () => {
    started.resolve();
    return checkout.promise;
  };
  const pending = main.executor().ping(controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(pending, (err) => err === errContextCanceled);
  checkout.resolve(client);
  await released.promise;
  assert.deepEqual(main.sql, []);
});

test("a server timeout during verification prevents a late cancel", async () => {
  const main = new FakePool();
  const observer = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  main.respond = () => running.promise;
  observer.respond = async () => {
    if (observer.queries.length === 1) controller.abort();
    else {
      running.reject(serverError("57014"));
      await Promise.resolve();
    }
    return { rows: [[123, start]] };
  };
  await assert.rejects(main.executor(observer).ping(controller.signal), {
    name: "DbError", sqlState: "57014",
  });
  assert.deepEqual(observer.sql, [activity, activity]);
  assert.equal(main.releases, 1);
});

test("transaction abort tears down an unidentified active query without sending rollback", async () => {
  const main = new FakePool();
  const controller = new AbortController();
  const running = deferred<typeof empty>();
  main.pid = null;
  main.respond = async ({ text }) => {
    if (text !== "SELECT 2") return empty;
    controller.abort();
    return running.promise;
  };
  const pending = main.executor().transaction(async (tx) => {
    await tx.query("SELECT 1", []);
    await tx.query("SELECT 2", [], ctx);
  }, { signal: controller.signal });
  await assert.rejects(pending, (err) => err === errContextCanceled);
  running.reject(serverError("57014"));
  assert.equal(main.destroyed, 1);
  assert.deepEqual(main.sql, [backend, "BEGIN", "SELECT 1", "SELECT 2"]);
});
