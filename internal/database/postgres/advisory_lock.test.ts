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

  async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    const txToken = {};
    const tx: Executor = {
      query: (text, params) => this.queryAs(txToken, text, params),
      transaction: (inner) => this.transaction(inner),
    };
    try {
      return await fn(tx);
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
