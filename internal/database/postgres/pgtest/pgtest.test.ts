// Port of pgtest_test.go waitForPackageLock assertions, plus
// runSerialized env/lock behavior over a fake connection.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../../config/config.ts";
import { PortError, errorsIs } from "../../../types/errors.ts";
import { errContextCanceled, type Dbtx } from "../../database.ts";
import type { Executor, QueryResult } from "../pgdb/runtime.ts";
import {
  initPgtest,
  runSerialized,
  waitForPackageLock,
} from "./pgtest.ts";

const env = new Map<string, string>();
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: {
      printf: () => undefined,
      fatalf: (format) => {
        throw new PortError(format);
      },
    },
  });
}

test("TestWaitForPackageLockReturnsImmediatelyWhenLockIsAcquired", async () => {
  let attempts = 0;
  await waitForPackageLock(
    new AbortController().signal,
    3_600_000_000_000n,
    async () => {
      attempts++;
      return true;
    },
  );
  assert.equal(attempts, 1);
});

test("TestWaitForPackageLockRetriesUntilLockIsAcquired", async () => {
  let attempts = 0;
  await waitForPackageLock(
    new AbortController().signal,
    1_000_000n,
    async () => {
      attempts++;
      return attempts === 2;
    },
    async () => undefined,
  );
  assert.equal(attempts, 2);
});

test("TestWaitForPackageLockReturnsTryLockError", async () => {
  const expected = new PortError("database unavailable");
  await assert.rejects(
    () =>
      waitForPackageLock(
        new AbortController().signal,
        1_000_000n,
        async () => {
          throw expected;
        },
      ),
    (err: unknown) => errorsIs(err, expected),
  );
});

test("TestWaitForPackageLockReturnsContextError", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      waitForPackageLock(
        controller.signal,
        3_600_000_000_000n,
        async () => false,
        async () => undefined,
      ),
    (err: unknown) => errorsIs(err, errContextCanceled),
  );
});

class FakeDb implements Dbtx {
  lockAttempts = 0;
  closed = false;
  heldByOther = 0;
  transactionSignals: (AbortSignal | undefined)[] = [];

  async query(text: string): Promise<QueryResult> {
    if (text.includes("pg_try_advisory_xact_lock")) {
      this.lockAttempts++;
      return {
        rows: [[this.lockAttempts > this.heldByOther]],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }

  async transaction<T>(
    fn: (tx: Executor) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    this.transactionSignals.push(options?.signal);
    return fn(this);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

test("runSerialized without TEST_DATABASE_URL just runs", async () => {
  setupEnv({});
  initPgtest(null);
  assert.equal(await runSerialized(async () => 7), 7);
});

test("runSerialized polls until the package lock is free", async () => {
  setupEnv({ TEST_DATABASE_URL: "postgres://host/db" });
  const db = new FakeDb();
  db.heldByOther = 2;
  initPgtest({
    connect: async () => db,
    sleep: async () => undefined,
  });
  let ran = false;
  const code = await runSerialized(async () => {
    ran = true;
    // The 5-minute timeout bounds acquisition only: the holding
    // transaction's signal is the detached internal one, never
    // aborted by the acquisition deadline during the run.
    const holdSignal = db.transactionSignals[db.transactionSignals.length - 1];
    assert.ok(holdSignal !== undefined);
    assert.equal(holdSignal.aborted, false);
    return 0;
  });
  assert.equal(code, 0);
  assert.equal(ran, true);
  assert.equal(db.lockAttempts, 3);
  assert.equal(db.closed, true);
  initPgtest(null);
});

test("runSerialized fails closed when no driver is wired", async () => {
  setupEnv({ TEST_DATABASE_URL: "postgres://host/db" });
  initPgtest(null);
  await assert.rejects(
    () => runSerialized(async () => 0),
    /failed to open connection for the package lock/,
  );
});
