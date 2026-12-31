import test from "node:test";
import assert from "node:assert/strict";
import {
  Client,
  errAlreadyRunning,
  errNotSupportedInStatelessMode,
  newClient,
  queueBSDiff,
  queueSourcemapIndex,
  type Dependencies,
} from "../src/internal/jobs/client.ts";

const ctx = { signal: new AbortController().signal, values: new Map([["request", "job-test"]]) };
const args = { kind: () => "index" };
const failure = new Error("backend unavailable");
const errNotFound = new Error("not found");
const job = { id: 9223372036854775807n, kind: "index" };

function fixture(failAt?: string) {
  const calls: unknown[][] = [];
  const connConfig = { source: "direct" };
  const pool = { config: () => ({ connConfig }) };
  const driver = {};
  const workers = {};
  const stopController = new AbortController();
  const stopCtx = { signal: stopController.signal, deadline: 30_000_000_000n };
  const state = {
    insert: { uniqueSkippedAsDuplicate: false, job },
    listed: [job],
  };
  const record = (step: string, ...values: unknown[]) => {
    calls.push([step, ...values]);
    if (failAt === step) throw failure;
  };
  const river: ReturnType<Dependencies["river"]["newClient"]> = {
    async start(ctx) { record("start", ctx); },
    async stop(ctx) { record("stop", ctx); },
    async insert(ctx, args, opts) {
      record("insert", ctx, args, opts);
      return state.insert;
    },
    async jobGet(ctx, id) {
      record("get", ctx, id);
      return job;
    },
    async jobCancel(ctx, id) { record("cancel", ctx, id); },
    async jobList(ctx, params) {
      record("list", ctx, params);
      return { jobs: state.listed };
    },
  };
  const dependencies: Dependencies = {
    isPool(value): value is typeof pool { return value === pool; },
    typeOf(value) { return typeof value === "string" ? "string" : "*sql.DB"; },
    river: {
      errNotFound,
      newWorkers() { record("workers"); return workers; },
      newDriver(pool) { record("driver", pool); return driver; },
      newMigrator(driver, opts) {
        record("migrator", driver, opts);
        return { async migrate(ctx, direction, opts) { record("migrate", ctx, direction, opts); } };
      },
      newClient(driver, config) { record("build", driver, config); return river; },
    },
    async acquireAdvisoryLock(ctx, connConfig, lockId, name) {
      record("acquire", ctx, connConfig, lockId, name);
      return async () => { record("release"); };
    },
    withTimeout(parent, timeoutNanos) {
      assert.equal(parent.signal.aborted, false);
      assert.equal(parent.deadline, undefined);
      assert.equal(parent.values, undefined);
      assert.equal(timeoutNanos, 30_000_000_000n);
      record("timeout");
      return [stopCtx, () => { stopController.abort(); record("cancel timeout"); }];
    },
    log(message) { record("log", message); },
  };
  return { pool, connConfig, driver, workers, stopCtx, dependencies, calls, state, river };
}

test("start holds the migration lock only through migrate and passes the exact config", async () => {
  const f = fixture();
  const client = newClient({ db: f.pool }, f.dependencies);
  assert.equal(queueBSDiff, "bsdiff");
  assert.equal(queueSourcemapIndex, "sourcemap-index");
  assert.equal(client.workers(), f.workers);
  const first = {};
  const second = {};
  client.addPeriodic(first);
  client.addPeriodic(second);
  await client.start(ctx);
  assert.deepEqual(f.calls, [
    ["workers"],
    ["driver", f.pool],
    ["migrator", f.driver, null],
    ["acquire", ctx, f.connConfig, 823672944n, "river migration"],
    ["migrate", ctx, "up", null],
    ["release"],
    ["build", f.driver, {
      queues: { default: { maxWorkers: 10 }, bsdiff: { maxWorkers: 2 }, "sourcemap-index": { maxWorkers: 1 } },
      workers: f.workers,
      periodicJobs: [first, second],
    }],
    ["start", ctx],
    ["log", "🛠️  [JOBS] River job client started"],
  ]);
  const build = f.calls[6][2] as { workers: object; periodicJobs: object[] };
  assert.equal(build.workers, f.workers);
  assert.equal(build.periodicJobs[0], first);
  assert.equal(build.periodicJobs[1], second);
});

for (const [step, prefix, steps] of [
  ["migrator", "failed to prepare the river migrator", ["workers", "driver", "migrator"]],
  ["acquire", null, ["workers", "driver", "migrator", "acquire"]],
  ["migrate", "failed to migrate the river schema", ["workers", "driver", "migrator", "acquire", "migrate", "release"]],
  ["build", "failed to build the river client", ["workers", "driver", "migrator", "acquire", "migrate", "release", "build"]],
  ["start", "failed to start the river client", ["workers", "driver", "migrator", "acquire", "migrate", "release", "build", "start"]],
] as const) {
  test(`start failure at ${step} preserves the error and cleanup order`, async () => {
    const f = fixture(step);
    const client = newClient({ db: f.pool }, f.dependencies);
    await assert.rejects(client.start(ctx), (err) => {
      if (prefix === null) {
        assert.equal(err, failure);
      } else {
        assert.ok(err instanceof Error);
        assert.equal(err.message, `${prefix}: backend unavailable`);
        assert.equal(err.cause, failure);
      }
      return true;
    });
    assert.deepEqual(f.calls.map(([call]) => call), steps);
    await assert.rejects(client.enqueue(ctx, args), (err) => err === errNotSupportedInStatelessMode);
  });
}

test("newClient reports the Go dynamic pool type before creating workers", () => {
  const f = fixture();
  for (const [db, type] of [[null, "<nil>"], ["pool", "string"], [{}, "*sql.DB"]] as const) {
    assert.throws(() => newClient({ db }, f.dependencies), { message: `the jobs client needs the pgx pool, got ${type}` });
  }
  assert.deepEqual(f.calls, []);
});

test("nil and unstarted receivers give Go's stateless outcomes", async () => {
  const f = fixture();
  const client = newClient({ db: f.pool }, f.dependencies);
  for (const receiver of [null, client]) {
    await Client.prototype.stop.call(receiver);
    assert.equal(await Client.prototype.get.call(receiver, ctx, "1"), null);
    assert.equal(await Client.prototype.cancel.call(receiver, ctx, "1"), false);
    assert.equal(await Client.prototype.latestByArg.call(receiver, ctx, "index", "key", "value"), null);
    await assert.rejects(Client.prototype.enqueue.call(receiver, ctx, args), (err) => {
      assert.equal(err, errNotSupportedInStatelessMode);
      assert.equal(errNotSupportedInStatelessMode.message, "operation not supported in stateless mode");
      return true;
    });
  }
  assert.deepEqual(f.calls, [["workers"]]);
});

test("stop uses a background context with a 30 second timeout and cancels after logging failure", async () => {
  for (const failAt of [undefined, "stop"]) {
    const f = fixture(failAt);
    const client = newClient({ db: f.pool }, f.dependencies);
    await client.start(ctx);
    f.calls.length = 0;
    await client.stop();
    const expected = [["timeout"], ["stop", f.stopCtx]];
    if (failAt) expected.push(["log", "[jobs] river client did not stop cleanly: backend unavailable"]);
    expected.push(["cancel timeout"]);
    assert.deepEqual(f.calls, expected);
    assert.equal(f.stopCtx.signal.aborted, true);
  }
});

test("enqueue passes the original args without options and formats int64 IDs exactly", async () => {
  const f = fixture();
  const client = newClient({ db: f.pool }, f.dependencies);
  await client.start(ctx);
  assert.equal(await client.enqueue(ctx, args), "9223372036854775807");
  f.state.insert = { uniqueSkippedAsDuplicate: false, job: { ...job, id: -9223372036854775808n } };
  assert.equal(await client.enqueue(ctx, args), "-9223372036854775808");
  f.state.insert.uniqueSkippedAsDuplicate = true;
  await assert.rejects(client.enqueue(ctx, args), (err) => {
    assert.equal(err, errAlreadyRunning);
    assert.equal(errAlreadyRunning.code, "ErrAlreadyRunning");
    assert.equal(errAlreadyRunning.message, "a job of this kind is already running for this scope");
    return true;
  });
  assert.deepEqual(f.calls.slice(-3), Array.from({ length: 3 }, () => ["insert", ctx, args, null]));
  assert.equal(f.calls.at(-1)?.[2], args);
});

test("get and cancel use Go ParseInt base 10, including signed int64 ends", async () => {
  const f = fixture();
  const client = newClient({ db: f.pool }, f.dependencies);
  await client.start(ctx);
  f.calls.length = 0;
  for (const id of ["", "+", "0x1", "1.0", " 1", "1\n", "1\r", "1\u2028", "1_0", "١", "9223372036854775808", "-9223372036854775809", "0".repeat(100_000) + "x"]) {
    assert.equal(await client.get(ctx, id), null);
    assert.equal(await client.cancel(ctx, id), false);
  }
  assert.deepEqual(f.calls, []);
  for (const [id, parsed] of [
    ["+0009223372036854775807", 9223372036854775807n],
    ["-9223372036854775808", -9223372036854775808n],
    ["-000", 0n],
    ["0009007199254740993", 9007199254740993n],
  ] as const) {
    assert.equal(await client.get(ctx, id), job);
    assert.equal(await client.cancel(ctx, id), true);
    assert.deepEqual(f.calls.slice(-2), [["get", ctx, parsed], ["cancel", ctx, parsed]]);
  }
});

test("get and cancel handle only the not-found singleton, including nested wraps", async () => {
  const f = fixture();
  const client = newClient({ db: f.pool }, f.dependencies);
  await client.start(ctx);
  const wrapped = Object.assign(new Error("joined"), {
    causes: [failure, new Error("inner", { cause: errNotFound })],
  });
  for (const err of [errNotFound, wrapped, new Error("not found")]) {
    f.river.jobGet = async () => { throw err; };
    f.river.jobCancel = async () => { throw err; };
    if (err === errNotFound || err === wrapped) {
      assert.equal(await client.get(ctx, "1"), null);
      assert.equal(await client.cancel(ctx, "1"), false);
    } else {
      await assert.rejects(client.get(ctx, "1"), { message: "failed to read the job: not found", cause: err });
      await assert.rejects(client.cancel(ctx, "1"), { message: "failed to cancel the job: not found", cause: err });
    }
  }
});

test("LatestByArg sends a single kind, named SQL arguments, and first 1 by descending ID", async () => {
  const f = fixture();
  const client = newClient({ db: f.pool }, f.dependencies);
  await client.start(ctx);
  f.state.listed = [job, { ...job, id: 1n }];
  assert.equal(await client.latestByArg(ctx, "index", "scope", "a'b"), job);
  f.state.listed = [];
  assert.equal(await client.latestByArg(ctx, "index", "scope", "a'b"), null);
  assert.deepEqual(f.calls.slice(-2), Array.from({ length: 2 }, () => ["list", ctx, {
    kinds: ["index"],
    where: "args->>@key = @value",
    namedArgs: { key: "scope", value: "a'b" },
    orderBy: "id",
    sortOrder: "desc",
    first: 1,
  }]));
});

test("enqueue and list preserve operation-specific error text and causes", async () => {
  for (const [step, prefix] of [["insert", "failed to enqueue the job"], ["list", "failed to list the scope's jobs"]] as const) {
    const f = fixture(step);
    const client = newClient({ db: f.pool }, f.dependencies);
    await client.start(ctx);
    const operation = step === "insert" ? client.enqueue(ctx, args) : client.latestByArg(ctx, "index", "scope", "value");
    await assert.rejects(operation, { message: `${prefix}: backend unavailable`, cause: failure });
  }
});
