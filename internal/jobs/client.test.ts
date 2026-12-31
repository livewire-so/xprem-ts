// Judge tests for the poll-only River client (freeze D-10): a fake
// Executor records SQL and returns canned rows; the real Postgres
// contract is stage 6.

import assert from "node:assert/strict";
import { test } from "node:test";

import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import { FakeClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import {
  addWorker,
  buildUniqueKeyString,
  Client,
  errAlreadyRunning,
  errJobNotFound,
  jobCancel,
  jobSnooze,
  jobsEnqueue,
  jobsGet,
  jobsLatestByArg,
  jobsCancel,
  jobsStop,
  migrateRiverSchema,
  newPeriodicJob,
  nextRetryNs,
  periodicInterval,
  uniqueStatesBitmask,
  Workers,
  type JobArgs,
} from "./client.ts";
import { cancelRequested, lastError, outputBytesOf, uiState } from "./status.ts";
import { JobRow, AttemptError } from "./client.ts";
import { marshalOutput, newTracker, Output, outputOf } from "./tracker.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";

const NOW_NS = 1_767_225_600_000_000_000n; // 2026-01-01T00:00:00Z
const NOW_TEXT = "2026-01-01 00:00:00+00";

interface RecordedQuery {
  text: string;
  params: unknown[];
}

class FakeExecutor {
  queries: RecordedQuery[] = [];
  handler: (text: string, params: unknown[]) => unknown[][] | Promise<unknown[][]> = () => [];

  async query(text: string, params: unknown[]) {
    this.queries.push({ text, params });
    if (text.includes("to_regclass")) return { rows: [[true]], rowCount: 1 };
    if (text.includes("information_schema")) return { rows: [[true]], rowCount: 1 };
    if (text.startsWith("SELECT version FROM river_migration")) {
      return { rows: [[1], [2], [3], [4], [5], [6], [7]], rowCount: 7 };
    }
    const rows = await this.handler(text, params);
    return { rows, rowCount: rows.length };
  }

  async transaction<T>(fn: (tx: FakeExecutor) => Promise<T>): Promise<T> {
    return fn(this);
  }

  find(fragment: string): RecordedQuery[] {
    return this.queries.filter((q) => q.text.includes(fragment));
  }
}

function jobRow(overrides: Partial<Record<number, unknown>> = {}): unknown[] {
  const row: unknown[] = [
    "42", "available", 0, 25, null, NOW_TEXT, null, NOW_TEXT, 1,
    "{}", null, null, "test-kind", "{}", "default", [], null, null,
  ];
  for (const [index, value] of Object.entries(overrides)) {
    row[Number(index)] = value;
  }
  return row;
}

async function startedClient(
  executor: FakeExecutor,
  clock = new FakeClock({ wallNs: NOW_NS, monotonicNs: 0n }),
): Promise<Client> {
  const client = new Client(executor, {
    clock,
    randomFloat: () => 0.5,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    logger: () => undefined,
  });
  await client.start(new AbortController().signal);
  return client;
}

const signal = () => new AbortController().signal;

test("unique key string mirrors river dbunique", () => {
  assert.equal(
    buildUniqueKeyString(
      { byArgs: true },
      "expo-history-import",
      '{"appId":"abc","total":3,"groups":[]}',
      ["appId"],
      "default",
      NOW_NS,
    ),
    '&kind=expo-history-import&args={"appId":"abc"}',
  );
  assert.equal(
    buildUniqueKeyString(
      { byArgs: true, byPeriod: 3_600_000_000_000n, byQueue: true },
      "k",
      '{"b":2,"a":1}',
      [],
      "bsdiff",
      NOW_NS + 123_000_000_000n,
    ),
    '&kind=k&args={"a":1,"b":2}&period=2026-01-01T00:00:00Z&queue=bsdiff',
  );
  assert.equal(
    buildUniqueKeyString({ excludeKind: true, byQueue: true }, "k", "{}", [], "q", NOW_NS),
    "&queue=q",
  );
  assert.equal(buildUniqueKeyString({ byArgs: true }, "k", "{}", [], "q", NOW_NS),
    "&kind=k&args={}");
  assert.equal(buildUniqueKeyString({ byArgs: true }, "k", '{"𐀀":1,"Ａ":2}', [], "q", NOW_NS),
    '&kind=k&args={"Ａ":2,"𐀀":1}');
  // Live-states mask: available/pending/retryable/running/scheduled.
  assert.equal(
    uniqueStatesBitmask(["available", "pending", "retryable", "running", "scheduled"]),
    0b10001111,
  );
});

test("retry backoff is errorCount^4 seconds with jitter", () => {
  assert.equal(nextRetryNs(NOW_NS, 1, () => 0.5), NOW_NS + 1_000_000_000n);
  assert.equal(nextRetryNs(NOW_NS, 2, () => 0.5), NOW_NS + 16_000_000_000n);
  assert.equal(nextRetryNs(NOW_NS, 3, () => 0), NOW_NS + 72_900_000_000n);
  assert.equal(nextRetryNs(NOW_NS, 1, () => 0.500000004), NOW_NS + 1_000_000_000n);
  assert.equal(nextRetryNs(NOW_NS, 310, () => 0.5), NOW_NS + 2n ** 63n - 1n);
});

test("enqueue inserts and surfaces unique-skip as already running", async () => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  const args: JobArgs = {
    kind: () => "expo-history-import",
    encodeArgs: () => '{"appId":"abc","total":1,"groups":[]}',
    uniqueArgKeys: () => ["appId"],
    insertOpts: () => ({
      maxAttempts: 5,
      uniqueOpts: {
        byArgs: true,
        byState: ["available", "pending", "running", "retryable", "scheduled"],
      },
    }),
  };
  executor.handler = (text) =>
    text.startsWith("INSERT INTO river_job") ? [[...jobRow(), false]] : [];
  assert.equal(await client.enqueue(signal(), args), "42");
  const insert = executor.find("INSERT INTO river_job")[0];
  assert.equal(insert.params[2], "expo-history-import");
  assert.equal(insert.params[3], 5);
  assert.equal(insert.params[8], "available");
  assert.match(String(insert.params[10]), /^\\x[0-9a-f]{64}$/);
  assert.equal(insert.params[11], 0b10001111);

  executor.handler = (text) =>
    text.startsWith("INSERT INTO river_job") ? [[...jobRow(), true]] : [];
  await assert.rejects(client.enqueue(signal(), args), (err: unknown) => {
    assert.equal(err, errAlreadyRunning);
    return true;
  });
  await client.stop();
});

test("nil and uninitialized clients match Go and never query", async () => {
  const executor = new FakeExecutor();
  for (const client of [null, new Client(executor)]) {
    await assert.rejects(jobsEnqueue(client, signal(), {
      kind: () => "k",
      encodeArgs: () => "{}",
    }), (err) => err === errNotSupportedInStatelessMode);
    assert.equal(await jobsGet(client, signal(), "42"), null);
    assert.equal(await jobsLatestByArg(client, signal(), "k", "id", "x"), null);
    assert.equal(await jobsCancel(client, signal(), "42"), false);
    await jobsStop(client);
  }
  assert.equal(executor.queries.length, 0);
});

test("lookup and cancel handle bad or missing IDs and wrap real failures", async (t) => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  t.after(() => client.stop());
  await client.pollOnce(signal());
  const before = executor.queries.length;
  for (const id of ["", " 42", "42\n", "1e1", "9223372036854775808", "-9223372036854775809"]) {
    assert.equal(await client.get(signal(), id), null);
    assert.equal(await client.cancel(signal(), id), false);
  }
  assert.equal(executor.queries.length, before);
  assert.equal(await client.get(signal(), "+0042"), null);
  assert.equal(executor.queries.at(-1)?.params[0], "42");
  assert.equal(await client.cancel(signal(), "42"), false);
  assert.equal(await client.latestByArg(signal(), "k", "id", "x"), null);

  executor.handler = () => { throw new PortError("wrapped missing", { causes: [errJobNotFound] }); };
  assert.equal(await client.get(signal(), "42"), null);
  assert.equal(await client.cancel(signal(), "42"), false);

  executor.handler = () => [jobRow({ 1: "discarded", 11: ['{"error":"old","ERROR":"new"}'] })];
  const scanned = await client.get(signal(), "42");
  assert.ok(scanned);
  assert.equal(lastError(scanned), "new");
  executor.handler = () => [jobRow({ 11: ['{"attempt":1e2}'] })];
  await assert.rejects(client.get(signal(), "42"), /^PortError: failed to read the job: json:/);

  executor.handler = () => { throw new PortError("database unavailable"); };
  await assert.rejects(client.get(signal(), "42"), { message: "failed to read the job: database unavailable" });
  await assert.rejects(client.cancel(signal(), "42"), { message: "failed to cancel the job: database unavailable" });
  await assert.rejects(client.latestByArg(signal(), "k", "id", "x"), {
    message: "failed to list the scope's jobs: database unavailable",
  });
});

test("enqueue wraps pre-insert failures and validates queues and tags", async (t) => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  t.after(() => client.stop());
  const args = { kind: () => "k", encodeArgs: () => "{}" };
  await assert.rejects(client.enqueue(signal(), {
    ...args,
    encodeArgs: () => { throw new PortError("failed encoding"); },
  }), { message: "failed to enqueue the job: error marshaling args to JSON: failed encoding" });
  await assert.rejects(client.enqueue(signal(), {
    ...args, insertOpts: () => ({ queue: "Invalid" }),
  }), { message: 'failed to enqueue the job: queue name is invalid, expected letters and numbers separated by underscores or hyphens: "Invalid"' });
  await assert.rejects(client.enqueue(signal(), {
    ...args, insertOpts: () => ({ tags: ["ab"] }),
  }), { message: String.raw`failed to enqueue the job: tags should match regex \A[\w][\w\-]+[\w]\z` });
  await assert.rejects(client.enqueue(signal(), {
    ...args, insertOpts: () => ({ uniqueOpts: { byArgs: true, byPeriod: 1n } }),
  }), { message: "failed to enqueue the job: UniqueOpts.ByPeriod should not be less than 1 second" });
  assert.equal(executor.find("INSERT INTO river_job").length, 0);

  executor.handler = (text) => text.startsWith("INSERT INTO river_job") ? [[...jobRow(), false]] : [];
  const past = NOW_NS - 60_000_000_000n;
  const future = NOW_NS + 60_000_000_000n;
  for (const scheduledAt of [past, future]) {
    await client.enqueue(signal(), {
      ...args, insertOpts: () => ({ scheduledAt, uniqueOpts: { byPeriod: 60_000_000_000n } }),
    });
  }
  const [first, second] = executor.find("INSERT INTO river_job");
  assert.equal(first.params[8], "scheduled");
  assert.equal(second.params[8], "scheduled");
  assert.equal(first.params[10], second.params[10]);
});

test("poll fetches, runs, completes; failure retries then discards", async () => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  let mode: "ok" | "fail" | "null" = "ok";
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    timeout: () => 60_000_000_000n,
    work: async () => {
      if (mode === "fail") throw new PortError("boom");
      if (mode === "null") return Promise.reject(null);
    },
  });
  let fetched = false;
  executor.handler = (text, params) => {
    if (text.includes("locked_jobs")) {
      if (params[0] !== "default" || fetched) return [];
      fetched = true;
      return [jobRow({ 1: "running", 2: 1, 4: NOW_TEXT })];
    }
    return [];
  };
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const finalize = executor.find("attempt = CASE");
  assert.ok(finalize.length >= 1);
  assert.equal(finalize[0].params[1], "completed");

  // Failure with attempts left -> retry in 1s, inside River's 5s
  // scheduler window, so immediately available.
  mode = "fail";
  fetched = false;
  executor.queries = [];
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const retry = executor.find("attempt = CASE");
  assert.equal(retry[0].params[1], "available");
  assert.match(String(retry[0].params[3]), /boom/);

  // Even a non-Error rejection at max attempts discards the job.
  mode = "null";
  fetched = false;
  executor.queries = [];
  executor.handler = (text, params) => {
    if (text.includes("locked_jobs")) {
      if (params[0] !== "default" || fetched) return [];
      fetched = true;
      return [jobRow({ 1: "running", 2: 25, 4: NOW_TEXT })];
    }
    return [];
  };
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const discard = executor.find("attempt = CASE");
  assert.equal(discard[0].params[1], "discarded");
  assert.notEqual(discard[0].params[4], null);
  assert.equal(JSON.parse(String(discard[0].params[3])).error, "null");
  await client.stop();
});

test("pollOnce waitForJobs waits for started jobs; default does not", async () => {
  const executor = new FakeExecutor();
  const client = new Client(executor, {
    clock: new FakeClock({ wallNs: NOW_NS, monotonicNs: 0n }),
    randomFloat: () => 0.5,
    logger: () => undefined,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let workStarted = 0;
  let workFinished = 0;
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    timeout: () => 60_000_000_000n,
    work: async () => {
      workStarted++;
      await gate;
      workFinished++;
    },
  });
  client.startEnqueueOnly(signal());
  let fetched = 0;
  executor.handler = (text, params) => {
    if (text.includes("locked_jobs")) {
      if (params[0] !== "default" || fetched >= 2) return [];
      fetched++;
      return [jobRow({ 0: String(40 + fetched), 1: "running", 2: 1, 4: NOW_TEXT })];
    }
    return [];
  };

  // Default (in-process loop semantics): resolves after start,
  // while the job is still blocked.
  await client.pollOnce(signal());
  assert.equal(workStarted, 1);
  assert.equal(workFinished, 0);
  assert.equal(executor.find("attempt = CASE").length, 0);

  // External runner: must not resolve until the job it started has
  // finished and finalized its row.
  let cycleResolved = false;
  const cycle = client
    .pollOnce(signal(), { waitForJobs: true })
    .then(() => {
      cycleResolved = true;
    });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(workStarted, 2);
  assert.equal(cycleResolved, false);
  release();
  await cycle;
  assert.equal(cycleResolved, true);
  // The waited job finalized before the cycle resolved (the first
  // cycle's job is not this cycle's to wait for; stop drains it).
  const finalize = executor.find("attempt = CASE");
  assert.ok(finalize.length >= 1);
  assert.ok(finalize.every((q) => q.params[1] === "completed"));
  await client.stop();
  assert.equal(workFinished, 2);
  assert.equal(executor.find("attempt = CASE").length, 2);
});

test("snooze and cancel worker errors", async () => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  let thrown: unknown = jobSnooze(300_000_000_000n);
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    timeout: () => 60_000_000_000n,
    work: async () => {
      throw thrown;
    },
  });
  let fetched = false;
  executor.handler = (text, params) => {
    if (text.includes("locked_jobs")) {
      if (params[0] !== "default" || fetched) return [];
      fetched = true;
      return [jobRow({ 1: "running", 2: 1, 4: NOW_TEXT })];
    }
    return [];
  };
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  let finalize = executor.find("attempt = CASE");
  assert.equal(finalize[0].params[1], "scheduled");

  const inner = jobCancel(new PortError("stop"));
  thrown = new PortError("outer: " + inner.message, { causes: [inner] });
  fetched = false;
  executor.queries = [];
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  finalize = executor.find("attempt = CASE");
  assert.equal(finalize[0].params[1], "cancelled");
  assert.equal(JSON.parse(String(finalize[0].params[3])).error, "outer: JobCancelError: stop");
  await client.stop();
});

test("periodic single-fire: same bucket same unique key, next bucket differs", async () => {
  const executor = new FakeExecutor();
  const clock = new FakeClock({ wallNs: NOW_NS, monotonicNs: 0n });
  const client = await startedClient(executor, clock);
  client.addPeriodic(
    newPeriodicJob(periodicInterval(3_600_000_000_000n), () => ({
      args: { kind: () => "hourly", encodeArgs: () => "{}" },
    })),
  );
  const inserts: RecordedQuery[] = [];
  executor.handler = (text, params) => {
    if (text.startsWith("INSERT INTO river_job")) {
      inserts.push({ text, params });
      return [[...jobRow(), false]];
    }
    return [];
  };
  // Two cycles: the first may coalesce onto the start loop's cycle
  // (which began before addPeriodic); the second is the first tick.
  await client.pollOnce(signal());
  await client.pollOnce(signal());
  assert.equal(inserts.length, 0); // first tick schedules, does not fire
  clock.advance(3_600_000_000_000n);
  await client.pollOnce(signal());
  assert.equal(inserts.length, 1);
  const firstKey = inserts[0].params[10];
  // A second scheduler in the same bucket computes the same key: the
  // unique index admits one. Simulate by ticking a fresh client whose
  // next run lands in the same bucket.
  const executor2 = new FakeExecutor();
  const client2 = await startedClient(executor2, clock);
  client2.addPeriodic(
    newPeriodicJob(periodicInterval(3_600_000_000_000n), () => ({
      args: { kind: () => "hourly", encodeArgs: () => "{}" },
    }), { runOnStart: true }),
  );
  const inserts2: RecordedQuery[] = [];
  executor2.handler = (text, params) => {
    if (text.startsWith("INSERT INTO river_job")) {
      inserts2.push({ text, params });
      return [[...jobRow(), true]]; // unique-skipped: already fired
    }
    return [];
  };
  await client2.pollOnce(signal());
  await client2.pollOnce(signal());
  assert.equal(inserts2.length, 1);
  assert.equal(inserts2[0].params[10], firstKey);
  await client.stop();
  await client2.stop();
});

test("migration applies missing versions in order, skips existing", async () => {
  const executor = new FakeExecutor();
  executor.handler = () => [];
  // Fresh DB: no river_migration table.
  const fresh = new FakeExecutor();
  fresh.query = async (text: string, params: unknown[]) => {
    fresh.queries.push({ text, params });
    if (text.includes("to_regclass")) return { rows: [[false]], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  await migrateRiverSchema(signal(), fresh);
  const lockIndex = fresh.queries.findIndex(({ text }) => text.includes("pg_advisory_xact_lock"));
  const probeIndex = fresh.queries.findIndex(({ text }) => text.includes("to_regclass"));
  assert.ok(lockIndex >= 0 && lockIndex < probeIndex);
  const versions = fresh
    .find("INSERT INTO river_migration")
    .map((q) => q.params[0]).filter((v) => v !== undefined);
  assert.deepEqual(versions, ["1", "2", "3", "4", "5", "6", "7"]);
  const ddl = fresh.queries.map((q) => q.text).join("\n");
  assert.match(ddl, /CREATE TABLE river_job/);
  assert.match(ddl, /river_job_unique_idx/);
  assert.match(ddl, /CREATE TABLE river_notification/);

  // Fully migrated: nothing runs.
  await migrateRiverSchema(signal(), executor);
  assert.equal(executor.find("INSERT INTO river_migration").length, 0);
});

test("status and tracker output", async () => {
  const row = new JobRow({
    state: "discarded",
    errors: [new AttemptError({ error: "boom" })],
    metadata: utf8Bytes('{"cancel_attempted_at":"2026-01-01T00:00:00Z"}'),
  });
  assert.equal(uiState(row), "failed");
  assert.equal(uiState(new JobRow({ state: "retryable" })), "running");
  assert.equal(lastError(row), "boom");
  assert.equal(cancelRequested(row), false); // only while running
  assert.equal(cancelRequested(new JobRow({ state: "running", metadata: row.metadata })), true);
  assert.equal(uiState(new JobRow({ state: "completed" })), "done");
  assert.equal(uiState(new JobRow({ state: "running" })), "running");
  assert.equal(uiState(new JobRow({ state: "cancelled" })), "canceled");

  const tracker = newTracker(7n);
  await tracker.succeed(signal());
  await tracker.skip(signal(), "nope");
  const out = outputOf(
    new JobRow({
      metadata: utf8Bytes(
        '{"output":{"processed":2,"succeeded":1,"warnings":["nope"]}}',
      ),
    }),
  );
  assert.equal(out.processed, 2);
  assert.equal(out.succeeded, 1);
  assert.deepEqual(out.warnings, ["nope"]);
});

test("duplicate worker registration throws", () => {
  const workers = new Workers();
  const definition = {
    kind: "k",
    decodeArgs: () => ({}),
    work: async () => undefined,
  };
  addWorker(workers, definition);
  assert.throws(() => addWorker(workers, definition));
});

test("unique validation and raw args preservation", async () => {
  // Large integers, exponent spelling, nested key order survive.
  assert.equal(
    buildUniqueKeyString(
      { byArgs: true },
      "k",
      '{"b":{"z":1,"a":2},"a":9007199254740993,"c":1e2}',
      [],
      "default",
      NOW_NS,
    ),
    '&kind=k&args={"a":9007199254740993,"b":{"z":1,"a":2},"c":1e2}',
  );
  // Missing unique fields hash as an empty &args= value.
  assert.equal(
    buildUniqueKeyString(
      { byArgs: true },
      "k",
      '{"other":1}',
      ["appId"],
      "default",
      NOW_NS,
    ),
    "&kind=k&args=",
  );
  // Dotted unique keys nest.
  assert.equal(
    buildUniqueKeyString(
      { byArgs: true },
      "k",
      '{"customer":{"id":42,"name":"x"}}',
      ["customer.id"],
      "default",
      NOW_NS,
    ),
    '&kind=k&args={"customer":{"id":42}}',
  );

  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  const argsWith = (uniqueOpts: object): JobArgs => ({
    kind: () => "k",
    encodeArgs: () => "{}",
    insertOpts: () => ({ uniqueOpts }),
  });
  await assert.rejects(
    client.enqueue(signal(), argsWith({ byArgs: true, byPeriod: 500_000_000n })),
    /ByPeriod should not be less than 1 second/,
  );
  await assert.rejects(
    client.enqueue(
      signal(),
      argsWith({ byArgs: true, byState: ["available", "bogus"] }),
    ),
    /contains invalid state "bogus"/,
  );
  await assert.rejects(
    client.enqueue(signal(), argsWith({ byArgs: true, byState: ["available"] })),
    /must contain all required states, missing: pending, running, scheduled/,
  );
  // excludeKind alone is not a unique constraint: plain insert.
  executor.handler = (text) =>
    text.startsWith("INSERT INTO river_job") ? [[...jobRow(), false]] : [];
  await client.enqueue(signal(), argsWith({ excludeKind: true }));
  const insert = executor.find("INSERT INTO river_job").at(-1);
  assert.equal(insert?.params[10], null);
  assert.match(insert?.text ?? "", /DO UPDATE SET kind = river_job\.kind/);
  assert.match(insert?.text ?? "", /coalesce\(\$2::timestamptz, now\(\)\)/);
  await client.stop();
});

test("cancel notifies river_control; fetch filters kind and paused queue", async () => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    work: async () => undefined,
  });
  executor.handler = (text) =>
    text.includes("pg_notify") ? [["42", ""]] : [];
  assert.equal(await client.cancel(signal(), "42"), true);
  const cancel = executor.find("pg_notify")[0];
  assert.match(cancel.text, /river_control/);
  assert.match(cancel.text, /'action', 'cancel', 'job_id', id, 'queue', queue/);

  executor.queries = [];
  await client.pollOnce(signal());
  await client.pollOnce(signal());
  const fetches = executor.find("locked_jobs");
  assert.deepEqual(fetches.slice(0, 3).map(({ params }) => [params[0], params[2]]), [
    ["default", 10], ["bsdiff", 2], ["sourcemap-index", 1],
  ]);
  const fetch = fetches[0];
  assert.match(fetch.text, /kind = ANY\(\$6::text\[\]\)/);
  assert.match(fetch.text, /river_queue\.paused_at IS NOT NULL/);
  assert.deepEqual(fetch.params[5], ["test-kind"]);
  assert.equal(fetch.params[3], 100); // maxAttemptedBy
  // Cleaner ran in the cycle with River's retentions.
  const clean = executor.find("DELETE FROM river_job")[0];
  assert.ok(clean);
  assert.match(clean.text, /'completed', 'cancelled'/);
  assert.match(clean.text, /'discarded'/);
  await client.stop();
});

test("rescue discards unregistered kind, spares negative timeout", async () => {
  const executor = new FakeExecutor();
  const clock = new FakeClock({ wallNs: NOW_NS, monotonicNs: 0n });
  const client = await startedClient(executor, clock);
  addWorker(client.workers(), {
    kind: "never-rescue",
    decodeArgs: () => ({}),
    timeout: () => -1n,
    work: async () => undefined,
  });
  const stuckAt = "2025-12-31 22:00:00+00"; // 2h before NOW
  executor.handler = (text) => {
    if (text.includes("attempted_at <") && text.includes("ORDER BY id LIMIT 1000")) {
      return [
        jobRow({ 0: "1", 1: "running", 2: 1, 4: stuckAt, 12: "unknown-kind" }),
        jobRow({ 0: "2", 1: "running", 2: 1, 4: stuckAt, 12: "never-rescue" }),
      ];
    }
    return [];
  };
  await client.pollOnce(signal());
  await client.pollOnce(signal());
  const updates = executor.find("river:rescue_count");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params[0], "1");
  assert.equal(updates[0].params[2], "discarded");
  await client.stop();
});

test("Stop logs its deadline without aborting an in-flight claim or disabling the client", async () => {
  const executor = new FakeExecutor();
  const messages: unknown[][] = [];
  const client = new Client(executor, {
    logger: (...message) => { messages.push(message); },
    stopTimeoutMs: 10,
  });
  const started = new AbortController();
  let workSignal: AbortSignal | undefined;
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    work: (ctx) => new Promise<void>((_resolve, reject) => {
      workSignal = ctx;
      if (ctx.aborted) reject(ctx.reason);
      else ctx.addEventListener("abort", () => reject(ctx.reason), { once: true });
    }),
  });
  let releaseFetch!: (rows: unknown[][]) => void;
  const delayedFetch = new Promise<unknown[][]>((resolve) => { releaseFetch = resolve; });
  let beganFetch!: () => void;
  const fetching = new Promise<void>((resolve) => { beganFetch = resolve; });
  executor.handler = (text) => {
    if (text.includes("locked_jobs")) {
      beganFetch();
      return delayedFetch;
    }
    if (text.includes("WHERE id =")) return [jobRow()];
    return [];
  };
  await client.start(started.signal);
  await fetching;
  await client.stop();
  assert.equal(messages[1][0], "[jobs] river client did not stop cleanly: %v");
  assert.equal(String(messages[1][1]), "PortError: context deadline exceeded");
  assert.equal((await client.get(signal(), "42"))?.id, 42n);
  assert.equal(executor.find("to_regclass").length, 0);
  releaseFetch([jobRow({ 1: "running", 2: 3, 4: NOW_TEXT })]);
  await client.pollOnce(signal());
  assert.equal(workSignal?.aborted, false);
  assert.equal(executor.find("locked_jobs").length, 1);

  started.abort();
  await client.stop();
  const finalize = executor.find("attempt = CASE").at(-1);
  assert.equal(workSignal?.aborted, true);
  assert.equal(finalize?.params[1], "available");
  assert.equal(finalize?.params[2], 3);
  assert.equal(JSON.parse(String(finalize?.params[3])).error, "context canceled");
  assert.equal(finalize?.params[8], 3);
});

test("duplicate periodic id rejected; cancel/snooze wording", async () => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  const make = () =>
    newPeriodicJob(periodicInterval(60_000_000_000n), () => null, {
      id: "hourly",
    });
  client.addPeriodic(make());
  assert.throws(() => client.addPeriodic(make()), /already registered: hourly/);
  await client.stop();

  assert.equal(
    jobCancel(new PortError("stop")).message,
    "JobCancelError: stop",
  );
  assert.equal(jobSnooze(300_000_000_000n).message, "JobSnoozeError: 5m0s");
});

test("status decodes Go pointer fields and preserves raw output tokens", () => {
  for (const [metadata, requested] of [
    ['{"CANCEL_ATTEMPTED_AT":""}', true],
    ['{"cancel_attempted_at":"yes","CANCEL_ATTEMPTED_AT":null}', false],
    ['{"cancel_attempted_at":false,"CANCEL_ATTEMPTED_AT":"yes"}', false],
    ['{"cancel_attempted_at":"yes","ignored":1e400}', true],
    ['{"cancel_attempted_at":null}', false],
    ['{"cancel_attempted_at": 10}', false],
    ['{"cancel_attempted_at":"yes",}', false],
    ['null', false],
    ['[]', false],
  ] as const) {
    assert.equal(cancelRequested(new JobRow({ state: "running", metadata: utf8Bytes(metadata) })), requested, metadata);
  }
  const errors = [new AttemptError({ error: "first" }), new AttemptError({ error: "last" })];
  assert.equal(lastError(new JobRow({ state: "discarded", errors })), "last");
  assert.equal(lastError(new JobRow({ state: "discarded" })), "");
  assert.equal(lastError(new JobRow({ state: "retryable", errors })), "");

  const raw = '{ "processed" : 9007199254740993, "succeeded":1e2 }';
  const output = (metadata: string) => outputBytesOf(new JobRow({ metadata: utf8Bytes(metadata) }));
  assert.deepEqual(output('{"output":false,"OUTPUT":' + raw + '}'), utf8Bytes(raw));
  assert.deepEqual(output('{"output":null}'), utf8Bytes("null"));
  assert.equal(output('{"output":123} trailing'), null);
});

test("OutputOf matches Go partial decode and warnings omitempty", () => {
  const decode = (metadata: string) => outputOf(new JobRow({ metadata: utf8Bytes(metadata) }));
  assert.deepEqual(decode('{"output": {"processed":5,"PROCESSED":1e2,"succeeded":1.0,"warnings":["a","b"],"WARNINGS":[null,3,"c"]}}'),
    new Output({ processed: 5, succeeded: 0, warnings: ["a", "b", "c"] }));
  assert.deepEqual(decode('{"output": {"processed":9223372036854775808,"succeeded":4,"warnings":[null,3,"c"]}}'),
    new Output({ processed: 0, succeeded: 4, warnings: ["", "", "c"] }));
  for (const metadata of ['{"output":{"processed":3', '{"output":null}', '{"output":[]}', 'null']) {
    assert.deepEqual(decode(metadata), new Output(), metadata);
  }
  assert.deepEqual(decode('{"output":{"warnings":[]}}').warnings, []);
  for (const warnings of [null, []]) {
    assert.equal(marshalOutput(new Output({ warnings })), '{"processed":0,"succeeded":0}');
  }
  assert.equal(marshalOutput(new Output({ warnings: ["<", ""] })),
    String.raw`{"processed":0,"succeeded":0,"warnings":["\u003c",""]}`);
});

test("tracker records ordered snapshots, logs persistence failure, and continues", async (t) => {
  const messages: unknown[][] = [];
  // Bun runs test files in one process; another file may have captured
  // config defaults already (handlers.test.ts inits at module load).
  resetConfigForTest();
  initConfigDefaults(() => "", {
    logger: {
      printf: (...args) => { messages.push(args); },
      fatalf: () => { throw new Error("unexpected fatal"); },
    },
  });
  t.after(resetConfigForTest);
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  t.after(() => client.stop());
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    work: async (ctx, job) => {
      const tracker = newTracker(job.id);
      await Promise.all([tracker.succeed(ctx), tracker.skip(ctx, "reason"), tracker.succeed(ctx)]);
    },
  });
  let fetched = false;
  let writes = 0;
  executor.handler = (text, params) => {
    if (text.includes("locked_jobs") && params[0] === "default" && !fetched) {
      fetched = true;
      return [jobRow({ 1: "running", 2: 1, 4: NOW_TEXT })];
    }
    if (text.includes("metadata = CASE WHEN $2::jsonb")) {
      if (++writes === 1) throw new PortError("transient failure");
      return [jobRow()];
    }
    return [];
  };
  await client.pollOnce(signal());
  await client.pollOnce(signal());
  await client.stop();
  assert.deepEqual(executor.find("metadata = CASE WHEN $2::jsonb").map(({ params }) => params[1]), [
    '{"output":{"processed":1,"succeeded":1}}',
    '{"output":{"processed":2,"succeeded":1,"warnings":["reason"]}}',
    '{"output":{"processed":3,"succeeded":2,"warnings":["reason"]}}',
  ]);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].slice(0, 2), ["[jobs] job %d could not persist progress: %v", 42n]);
  assert.equal(String(messages[0][2]), "PortError: transient failure");
  assert.equal(executor.find("attempt = CASE").at(-1)?.params[7],
    '{"output":{"processed":3,"succeeded":2,"warnings":["reason"]}}');
});

test("interval polls align across independent startup phases and retain a failed bucket", async () => {
  const interval = 7_000_000_000n;
  const bucket = NOW_NS - NOW_NS % interval;
  const firstClock = new FakeClock({ wallNs: bucket + 1_000_000_000n });
  const secondClock = new FakeClock({ wallNs: bucket + 6_000_000_000n });
  const executor = new FakeExecutor();
  const executor2 = new FakeExecutor();
  const client = new Client(executor, { clock: firstClock, logger: () => undefined });
  const other = new Client(executor2, { clock: secondClock, logger: () => undefined });
  for (const poller of [client, other]) {
    poller.addPeriodic(newPeriodicJob(periodicInterval(interval), () => ({
      args: { kind: () => "bucket", encodeArgs: () => "{}" },
    })));
    await poller.pollOnce(signal());
  }
  firstClock.advance(6_000_000_000n);
  secondClock.advance(1_000_000_000n);
  executor.handler = (text) => {
    if (text.startsWith("INSERT INTO river_job")) throw new PortError("retry");
    return [];
  };
  executor2.handler = (text) => text.startsWith("INSERT INTO river_job") ? [[...jobRow(), true]] : [];
  await client.pollOnce(signal());
  await other.pollOnce(signal());
  assert.equal(executor.find("INSERT INTO river_job").length, 1);
  assert.equal(executor2.find("INSERT INTO river_job").length, 1);
  firstClock.advance(29_000_000_000n);
  await client.pollOnce(signal());
  assert.equal(executor.find("INSERT INTO river_job").length, 1);
  firstClock.advance(1_000_000_000n);
  executor.handler = executor2.handler;
  await client.pollOnce(signal());
  const [first, retried] = executor.find("INSERT INTO river_job");
  const duplicate = executor2.find("INSERT INTO river_job")[0];
  assert.deepEqual(retried.params, first.params);
  assert.deepEqual(duplicate.params, first.params);
});

test("rescuer honors the worker horizon and appends the pinned error before retry", async () => {
  const executor = new FakeExecutor();
  const clock = new FakeClock({ wallNs: NOW_NS });
  const client = new Client(executor, { clock, randomFloat: () => 0.5, logger: () => undefined });
  addWorker(client.workers(), {
    kind: "test-kind", decodeArgs: () => ({}), timeout: () => 7_200_000_000_000n,
    work: async () => undefined,
  });
  addWorker(client.workers(), {
    kind: "decode-error", decodeArgs: () => { throw new PortError("bad args"); },
    work: async () => undefined,
  });
  const stuckAt = "2025-12-31 22:00:00+00";
  executor.handler = (text) => text.includes("attempted_at <") ? [
    jobRow({ 0: "1", 1: "running", 2: 2, 4: stuckAt, 11: [{ error: "first failure" }] }),
    jobRow({ 0: "2", 1: "running", 2: 2, 3: 2, 4: stuckAt, 12: "decode-error" }),
    jobRow({ 0: "3", 1: "running", 2: 1, 4: "2025-12-31 22:30:00+00" }),
    jobRow({ 0: "4", 1: "running", 2: 1, 4: stuckAt, 13: '{"cancel_attempted_at":"invalid"}' }),
    jobRow({ 0: "5", 1: "running", 2: 1, 4: stuckAt, 13: '{"CANCEL_ATTEMPTED_AT":"2025-12-31T22:00:00Z"}' }),
  ] : [];
  await client.pollOnce(signal());
  clock.advance(29_000_000_000n);
  await client.pollOnce(signal());
  assert.equal(executor.find("attempted_at <").length, 1);
  const updates = executor.find("river:rescue_count");
  assert.deepEqual(updates.map(({ params }) => [params[0], params[2]]), [
    ["1", "retryable"], ["2", "discarded"], ["5", "cancelled"],
  ]);
  assert.equal(updates[0].params[3], "2026-01-01 00:00:16+00");
  assert.equal(JSON.parse(String(updates[1].params[5])).error, "Stuck job rescued by JobRescuer");
  assert.match(updates[0].text, /AND attempted_at = \$2::timestamptz/);
});

test("cron startup deduplicates within a gap and subsecond ticks stay distinct", async () => {
  const firstTick = NOW_NS + 500_000_000n;
  const secondTick = NOW_NS + 750_000_000n;
  const clock = new FakeClock({ wallNs: NOW_NS });
  const otherClock = new FakeClock({ wallNs: NOW_NS + 100_000_000n });
  const executor = new FakeExecutor();
  const otherExecutor = new FakeExecutor();
  const client = new Client(executor, { clock });
  const other = new Client(otherExecutor, { clock: otherClock });
  const schedule = (now: bigint) => [firstTick, secondTick].find((tick) => tick > now) ?? null;
  const periodic = newPeriodicJob(schedule, () => ({
    args: { kind: () => "cron", encodeArgs: () => "{}" },
  }), { runOnStart: true });
  executor.handler = otherExecutor.handler =
    (text) => text.startsWith("INSERT INTO river_job") ? [[...jobRow(), false]] : [];
  client.addPeriodic(periodic);
  other.addPeriodic(periodic);
  await client.pollOnce(signal());
  await other.pollOnce(signal());
  clock.advance(500_000_000n);
  await client.pollOnce(signal());
  clock.advance(250_000_000n);
  await client.pollOnce(signal());

  const keys = executor.find("INSERT INTO river_job").map(({ params }) => params[10]);
  assert.equal(keys[0], otherExecutor.find("INSERT INTO river_job")[0].params[10]);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 3);
});
