// Judge tests for the poll-only River client (freeze D-10): a fake
// Executor records SQL and returns canned rows; the real Postgres
// contract is stage 6.

import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import {
  addWorker,
  buildUniqueKeyString,
  Client,
  errAlreadyRunning,
  jobCancel,
  jobSnooze,
  jobsEnqueue,
  migrateRiverSchema,
  newPeriodicJob,
  nextRetryNs,
  periodicInterval,
  uniqueStatesBitmask,
  Workers,
  type JobArgs,
} from "./client.ts";
import { cancelRequested, lastError, uiState } from "./status.ts";
import { JobRow, AttemptError } from "./client.ts";
import { newTracker, outputOf } from "./tracker.ts";
import { utf8Bytes } from "../gostd/strings.ts";

const NOW_NS = 1_767_225_600_000_000_000n; // 2026-01-01T00:00:00Z
const NOW_TEXT = "2026-01-01 00:00:00+00";

interface RecordedQuery {
  text: string;
  params: unknown[];
}

class FakeExecutor {
  queries: RecordedQuery[] = [];
  handler: (text: string, params: unknown[]) => unknown[][] = () => [];

  async query(text: string, params: unknown[]) {
    this.queries.push({ text, params });
    if (text.includes("to_regclass")) return { rows: [[true]], rowCount: 1 };
    if (text.includes("information_schema")) return { rows: [[true]], rowCount: 1 };
    if (text.startsWith("SELECT version FROM river_migration")) {
      return { rows: [[1], [2], [3], [4], [5], [6], [7]], rowCount: 7 };
    }
    const rows = this.handler(text, params);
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

test("nil client forms match Go nil receiver", async () => {
  await assert.rejects(jobsEnqueue(null, signal(), {
    kind: () => "k",
    encodeArgs: () => "{}",
  }));
});

test("poll fetches, runs, completes; failure retries then discards", async () => {
  const executor = new FakeExecutor();
  const client = await startedClient(executor);
  let mode: "ok" | "fail" = "ok";
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    timeout: () => 60_000_000_000n,
    work: async () => {
      if (mode === "fail") throw new PortError("boom");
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

  // Failure at max attempts -> discarded + finalized.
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
  await client.stop();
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

  thrown = jobCancel(new PortError("stop"));
  fetched = false;
  executor.queries = [];
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  finalize = executor.find("attempt = CASE");
  assert.equal(finalize[0].params[1], "cancelled");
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
  const fetch = executor.find("locked_jobs")[0];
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

test("stop waits, then interrupts with attempt refund and no error", async () => {
  const executor = new FakeExecutor();
  const client = new Client(executor, {
    clock: new FakeClock({ wallNs: NOW_NS, monotonicNs: 0n }),
    randomFloat: () => 0.5,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    logger: () => undefined,
    stopTimeoutMs: 30,
  });
  await client.start(signal());
  addWorker(client.workers(), {
    kind: "test-kind",
    decodeArgs: () => ({}),
    timeout: () => 3_600_000_000_000n,
    work: (ctx) =>
      new Promise<void>((_resolve, reject) => {
        ctx.addEventListener("abort", () => reject(new Error("ctx done")), {
          once: true,
        });
      }),
  });
  let fetched = false;
  executor.handler = (text, params) => {
    if (text.includes("locked_jobs")) {
      if (params[0] !== "default" || fetched) return [];
      fetched = true;
      return [jobRow({ 1: "running", 2: 3, 4: NOW_TEXT })];
    }
    return [];
  };
  await client.pollOnce(signal());
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  await client.stop();
  const finalize = executor.find("attempt = CASE").at(-1);
  assert.equal(finalize?.params[1], "available");
  assert.equal(finalize?.params[2], 2); // attempt refunded
  assert.equal(finalize?.params[3], null); // no error recorded
  // Fenced on the attempt that ran.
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
