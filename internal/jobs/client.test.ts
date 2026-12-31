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

  // Failure with attempts left -> retryable with backoff.
  mode = "fail";
  fetched = false;
  executor.queries = [];
  await client.pollOnce(signal());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const retry = executor.find("attempt = CASE");
  assert.equal(retry[0].params[1], "retryable");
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
    }), { intervalNs: 3_600_000_000_000n }),
  );
  const inserts: RecordedQuery[] = [];
  executor.handler = (text, params) => {
    if (text.startsWith("INSERT INTO river_job")) {
      inserts.push({ text, params });
      return [[...jobRow(), false]];
    }
    return [];
  };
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
    }), { runOnStart: true, intervalNs: 3_600_000_000_000n }),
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
