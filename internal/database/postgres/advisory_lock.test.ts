// Judge tests for the D-5 xact-lock helpers over a fake Executor
// that models PostgreSQL advisory-lock contention: one holder per
// lock id, try fails while held, blocking waits for release,
// transaction end releases. The session-lock statement forms must
// never be issued.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acquireAdvisoryLock,
  migrationLockId,
  tryAdvisoryLock,
  withAdvisoryLock,
  withTryAdvisoryLock,
} from "./advisory_lock.ts";
import type { Executor, QueryResult } from "./pgdb/runtime.ts";

class FakeLockDb implements Executor {
  statements: string[] = [];
  transactionSignals: (AbortSignal | undefined)[] = [];
  commitError: Error | null = null;
  private holders = new Map<string, object>();
  private waiters = new Map<string, (() => void)[]>();

  async query(text: string, params: unknown[]): Promise<QueryResult> {
    return this.queryAs(null, text, params);
  }

  private async queryAs(
    txToken: object | null,
    text: string,
    params: unknown[],
  ): Promise<QueryResult> {
    this.statements.push(text);
    if (text.startsWith("SET LOCAL lock_timeout")) {
      return { rows: [], rowCount: 0 };
    }
    const lockId = String(params[0]);
    if (text.includes("pg_try_advisory_xact_lock")) {
      return { rows: [[this.tryTake(txToken, lockId)]], rowCount: 1 };
    }
    if (text.includes("pg_advisory_xact_lock")) {
      await this.takeBlocking(txToken, lockId);
      return { rows: [[null]], rowCount: 1 };
    }
    throw new Error(`unexpected statement: ${text}`);
  }

  private tryTake(txToken: object | null, lockId: string): boolean {
    const holder = this.holders.get(lockId);
    if (holder !== undefined && holder !== txToken) {
      return false;
    }
    if (txToken !== null) {
      this.holders.set(lockId, txToken);
    }
    return true;
  }

  private async takeBlocking(
    txToken: object | null,
    lockId: string,
  ): Promise<void> {
    while (!this.tryTake(txToken, lockId)) {
      await new Promise<void>((resolve) => {
        const queue = this.waiters.get(lockId) ?? [];
        queue.push(resolve);
        this.waiters.set(lockId, queue);
      });
    }
  }

  async transaction<T>(
    fn: (tx: Executor) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    this.transactionSignals.push(options?.signal);
    const txToken = {};
    const tx: Executor = {
      query: (text, params) => this.queryAs(txToken, text, params),
      transaction: (inner) => this.transaction(inner),
    };
    try {
      const result = await fn(tx);
      if (this.commitError !== null) {
        throw this.commitError;
      }
      return result;
    } finally {
      for (const [lockId, holder] of this.holders) {
        if (holder === txToken) {
          this.holders.delete(lockId);
          const queue = this.waiters.get(lockId) ?? [];
          this.waiters.delete(lockId);
          for (const wake of queue) wake();
        }
      }
    }
  }
}

const ctx = new AbortController().signal;

test("try lock contention: second contender fails, never re-enters", async () => {
  const db = new FakeLockDb();
  const [release, locked] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(locked, true);

  const [, secondLocked] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(secondLocked, false);

  let ranInside = false;
  const held = await withTryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
    async () => {
      ranInside = true;
    },
  );
  assert.equal(held, false);
  assert.equal(ranInside, false);

  await release();
  await release(); // idempotent

  const [releaseAgain, lockedAgain] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(lockedAgain, true);
  await releaseAgain();
});

test("blocking lock waits for the holder and sets lock_timeout", async () => {
  const db = new FakeLockDb();
  const releaseFirst = await acquireAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  let secondAcquired = false;
  const second = acquireAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  ).then((release) => {
    secondAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondAcquired, false);
  await releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  await releaseSecond();

  assert.ok(
    db.statements.includes("SET LOCAL lock_timeout = '5min'"),
    "blocking form must carry the 5-minute lock_timeout",
  );
});

test("withAdvisoryLock runs fn inside and propagates its error unwrapped", async () => {
  const db = new FakeLockDb();
  const failure = new Error("segment failed");
  await assert.rejects(
    () =>
      withAdvisoryLock(ctx, db, migrationLockId, "migration", async () => {
        throw failure;
      }),
    (err: unknown) => err === failure,
  );
  // Lock was released by transaction end despite the failure.
  const [, locked] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(locked, true);
});

test("null db is the stateless no-op, locked=true", async () => {
  const [release, locked] = await tryAdvisoryLock(
    ctx,
    null,
    migrationLockId,
    "migration",
  );
  assert.equal(locked, true);
  await release();
});

test("no session-lock statement is ever issued (D-5 lint)", async () => {
  const db = new FakeLockDb();
  const release = await acquireAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  await release();
  await withTryAdvisoryLock(ctx, db, migrationLockId, "migration", async () => undefined);
  for (const statement of db.statements) {
    assert.ok(
      !/pg_(try_)?advisory_(?!xact_)lock/.test(statement),
      `session lock issued: ${statement}`,
    );
    assert.ok(!statement.includes("pg_advisory_unlock"));
  }
});

test("lock_timeout is reset after acquisition, not left on the transaction", async () => {
  const db = new FakeLockDb();
  await withAdvisoryLock(ctx, db, migrationLockId, "migration", async () => {
    // Inside the guarded work the wait bound must already be gone.
    assert.equal(
      db.statements[db.statements.length - 1],
      "SET LOCAL lock_timeout = DEFAULT",
    );
  });
  assert.deepEqual(db.statements, [
    "SET LOCAL lock_timeout = '5min'",
    "SELECT pg_advisory_xact_lock($1)",
    "SET LOCAL lock_timeout = DEFAULT",
  ]);
});

test("hold form detaches the caller signal once the lock is held", async () => {
  const db = new FakeLockDb();
  const controller = new AbortController();
  const release = await acquireAdvisoryLock(
    controller.signal,
    db,
    migrationLockId,
    "migration",
  );
  const holdSignal = db.transactionSignals[0];
  assert.ok(holdSignal !== undefined);
  assert.notEqual(holdSignal, controller.signal);
  // A caller deadline firing mid-hold (pgtest's acquisition
  // timeout) must not abort the holding transaction or release
  // the lock under the guarded work.
  controller.abort();
  assert.equal(holdSignal.aborted, false);
  const [, locked] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(locked, false);
  await release();
  const [releaseAgain, lockedAgain] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(lockedAgain, true);
  await releaseAgain();
});

test("hold form forwards a caller abort while acquisition is in flight", async () => {
  const db = new FakeLockDb();
  const releaseFirst = await acquireAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  const controller = new AbortController();
  const second = acquireAdvisoryLock(
    controller.signal,
    db,
    migrationLockId,
    "migration",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  // The abort reached the holding transaction's signal while
  // acquisition was in flight (a real adapter cancels there).
  assert.equal(db.transactionSignals[1]?.aborted, true);
  await releaseFirst();
  // Even though the fake lock query ignores its signal and the
  // lock becomes available, a cancelled acquisition must not
  // report success: the holding transaction may already have
  // rolled back, and guarded work would run without exclusion.
  await assert.rejects(second, /failed to acquire the migration lock/);
  const [releaseAgain, lockedAgain] = await tryAdvisoryLock(
    ctx,
    db,
    migrationLockId,
    "migration",
  );
  assert.equal(lockedAgain, true);
  await releaseAgain();
});

test("hold form settles when transaction startup fails before the callback", async () => {
  // Connection checkout / transaction startup rejecting before the
  // callback runs must settle acquisition, never hang it.
  const failing: Executor = {
    query: async () => ({ rows: [], rowCount: 0 }),
    transaction: async () => {
      throw new Error("pool checkout failed");
    },
  };
  await assert.rejects(
    acquireAdvisoryLock(ctx, failing, migrationLockId, "migration"),
    /failed to open a connection for the migration lock: pool checkout failed/,
  );
  await assert.rejects(
    tryAdvisoryLock(ctx, failing, migrationLockId, "migration"),
    /acquiring a connection for the migration lock: pool checkout failed/,
  );
  const syncThrowing: Executor = {
    query: async () => ({ rows: [], rowCount: 0 }),
    transaction: (() => {
      throw new Error("sync startup failed");
    }) as Executor["transaction"],
  };
  await assert.rejects(
    acquireAdvisoryLock(ctx, syncThrowing, migrationLockId, "migration"),
    /failed to open a connection for the migration lock: sync startup failed/,
  );
});

test("commit failure after the lock was held is not an acquire failure", async () => {
  const db = new FakeLockDb();
  const commitError = new Error("commit lost");
  db.commitError = commitError;
  await assert.rejects(
    () =>
      withAdvisoryLock(ctx, db, migrationLockId, "migration", async () => 1),
    (err: unknown) => err === commitError,
  );
  await assert.rejects(
    () =>
      withTryAdvisoryLock(
        ctx,
        db,
        migrationLockId,
        "migration",
        async () => undefined,
      ),
    (err: unknown) => err === commitError,
  );
});

test("aborted context fails acquire before touching the database", async () => {
  const db = new FakeLockDb();
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () =>
      acquireAdvisoryLock(aborted.signal, db, migrationLockId, "migration"),
    /failed to acquire the migration lock: context canceled/,
  );
  assert.equal(db.statements.length, 0);
});
