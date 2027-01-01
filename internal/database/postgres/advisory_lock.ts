// Port of internal/database/postgres/advisory_lock.go under the
// stage-4 freeze D-5: every advisory lock in TypeScript code is
// transaction-scoped. Session advisory locks are forbidden on
// every path (silently wrong through transaction-mode poolers,
// unsupported through Hyperdrive), so the Go session-lock helpers
// become xact-lock helpers with the same observable outcomes:
//
//   - Blocking acquire waits at most advisoryLockWaitTimeout,
//     enforced with SET LOCAL lock_timeout inside the lock
//     transaction; expiry surfaces as SQLSTATE 55P03, the same
//     observable failure Go's 5-minute context deadline produces.
//   - Try acquire reports held/not-held without waiting; the
//     guarded work runs inside the lock transaction in the
//     with* forms, and release is transaction end — there is no
//     unlock call to fail and no pinned connection to destroy.
//   - The acquire/release forms hold the lock transaction open
//     until release, for callers shaped like Go's (migration
//     runner segments). A long holder therefore pins a transaction
//     id for its duration; D-5 accepts that cost explicitly and
//     forbids reaching for a session lock instead. The caller
//     signal bounds acquisition only and is detached from the
//     holding transaction once the lock is held, so a caller
//     deadline cannot roll the lock back mid-hold.
//
// The two inline lock statements and the SET LOCAL are the D-5
// mandated SQL, recorded as a divergence from the Go inline-SQL
// inventory (PORTING.md section 10): the session forms they
// replace must never appear in TypeScript code.

import { sprintf } from "../../gostd/fmt.ts";
import { PortError } from "../../types/errors.ts";
import { contextError } from "../database.ts";
import type { Executor } from "./pgdb/runtime.ts";

// Every Postgres advisory lock id in the codebase, in one block so
// a new id cannot collide with an existing one unnoticed.
export const migrationLockId = 823672941n; // goose schema migrations
export const testPackageLockId = 823672942n; // pgtest: one test package at a time on TEST_DATABASE_URL, held for the whole package run
export const clickHouseMigrationLockId = 823672943n; // ClickHouse migrations, locked on the Postgres control plane
export const riverMigrationLockId = 823672944n; // river schema migrations
export const auditExportLockId = 823672945n; // audit archive exports
export const healthOutboxLockId = 745103622n; // health outbox drainer
export const healthSnapshotLockId = 745103623n; // health fleet snapshots
export const healthSegmentSnapshotLockId = 745103624n; // health segment snapshot capture

// advisoryLockWaitTimeout caps waiting for a blocking advisory
// lock: long enough for a slow holder to finish, short enough that
// a stuck lock surfaces as an error instead of a silent hang.
// Nanoseconds (time.Duration); the SET LOCAL form is '5min'.
export const advisoryLockWaitTimeout = 300_000_000_000n;

const lockTimeoutSql = "SET LOCAL lock_timeout = '5min'";
// After acquisition the wait bound must not linger: SET LOCAL
// otherwise caps every later lock wait in the guarded transaction
// (row locks in a migration segment, say) at 5 minutes, a bound
// Go's session lock never imposed on the work itself. DEFAULT
// restores the session value for the rest of the transaction.
const lockTimeoutResetSql = "SET LOCAL lock_timeout = DEFAULT";
const blockingLockSql = "SELECT pg_advisory_xact_lock($1)";
const tryLockSql = "SELECT pg_try_advisory_xact_lock($1)";

function wrapLockError(
  format: string,
  name: string,
  err: unknown,
): PortError {
  return new PortError(
    sprintf(format, name, err instanceof Error ? err.message : err),
    { causes: [err] },
  );
}

// lockSignal composes the caller's signal with the 5-minute wait
// bound Go applies through context.WithTimeout, preserving which
// one fired (caller cancel vs deadline) in the reason.
function lockSignal(ctx: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(
    Number(advisoryLockWaitTimeout / 1_000_000n),
  );
  return AbortSignal.any([ctx, timeout]);
}

async function takeBlockingLock(
  tx: Executor,
  ctx: AbortSignal,
  lockId: bigint,
): Promise<void> {
  // The 5-minute bound covers the wait only; the reset runs under
  // the caller's signal alone, so a lock granted just inside the
  // bound is not lost to the bound expiring on the reset query.
  const waitCtx = lockSignal(ctx);
  await tx.query(lockTimeoutSql, [], waitCtx);
  await tx.query(blockingLockSql, [lockId.toString()], waitCtx);
  await tx.query(lockTimeoutResetSql, [], ctx);
}

async function takeTryLock(
  tx: Executor,
  ctx: AbortSignal,
  lockId: bigint,
): Promise<boolean> {
  const result = await tx.query(tryLockSql, [lockId.toString()], ctx);
  const held = result.rows[0]?.[0];
  if (typeof held !== "boolean") {
    throw new PortError(
      "pg_try_advisory_xact_lock did not return a boolean",
    );
  }
  return held;
}

// withAdvisoryLock runs fn inside a transaction holding the
// blocking xact lock, waiting at most advisoryLockWaitTimeout.
// This is the D-5 shape migration segments use: the guarded work
// and the lock share one transaction, and commit releases both.
export async function withAdvisoryLock<T>(
  ctx: AbortSignal,
  db: Executor,
  lockId: bigint,
  name: string,
  fn: (tx: Executor) => Promise<T>,
): Promise<T> {
  if (ctx.aborted) {
    throw wrapLockError(
      "failed to acquire the %s lock: %v",
      name,
      contextError(ctx),
    );
  }
  let entered = false;
  let acquired = false;
  let fnFailed = false;
  try {
    return await db.transaction(
      async (tx) => {
        entered = true;
        await takeBlockingLock(tx, ctx, lockId);
        acquired = true;
        try {
          return await fn(tx);
        } catch (err) {
          fnFailed = true;
          throw err;
        }
      },
      { signal: ctx },
    );
  } catch (err) {
    // Phase decides the wording: only a failure before the lock is
    // held is an acquire failure. fn's own error and a commit
    // failure after fn succeeded propagate unwrapped — reporting
    // either as "failed to acquire" would send the operator
    // debugging lock contention that never happened.
    if (fnFailed || acquired) {
      throw err;
    }
    if (!entered) {
      throw wrapLockError(
        "failed to open a connection for the %s lock: %v",
        name,
        err,
      );
    }
    throw wrapLockError("failed to acquire the %s lock: %v", name, err);
  }
}

// withTryAdvisoryLock runs fn inside a transaction holding the
// try-xact lock, or reports false without running fn when another
// holder has it. The guarded job runs inside the lock transaction
// (D-5 job path).
export async function withTryAdvisoryLock(
  ctx: AbortSignal,
  db: Executor,
  lockId: bigint,
  name: string,
  fn: (tx: Executor) => Promise<void>,
): Promise<boolean> {
  let entered = false;
  let fnFailed = false;
  let held = false;
  try {
    await db.transaction(
      async (tx) => {
        entered = true;
        held = await takeTryLock(tx, ctx, lockId);
        if (!held) {
          return;
        }
        try {
          await fn(tx);
        } catch (err) {
          fnFailed = true;
          throw err;
        }
      },
      { signal: ctx },
    );
  } catch (err) {
    // Same phase rule as withAdvisoryLock: fn's error and a commit
    // failure after the lock was held are not "taking" failures.
    if (fnFailed || held) {
      throw err;
    }
    if (!entered) {
      throw wrapLockError(
        "acquiring a connection for the %s lock: %v",
        name,
        err,
      );
    }
    throw wrapLockError("taking the %s lock: %v", name, err);
  }
  return held;
}

// holdLockTransaction is the acquire/release form: the lock
// transaction stays open until release commits it. release is
// idempotent and resolves after the transaction ends; a commit
// failure rejects.
//
// Signal separation: the caller signal bounds acquisition only.
// The holding transaction gets an internal signal that forwards a
// caller abort while acquisition is still in flight (so a stuck
// pool checkout or lock wait stays cancellable) and detaches the
// moment the lock is held. Passing the caller signal straight
// through would let a caller deadline — pgtest's 5-minute
// acquisition timeout is the concrete case — fire mid-hold and
// roll the lock transaction back under the guarded work, silently
// releasing the lock while the caller still believes it holds it.
function holdLockTransaction(
  ctx: AbortSignal,
  db: Executor,
  take: (tx: Executor) => Promise<boolean>,
): {
  acquired: Promise<boolean>;
  release: () => Promise<void>;
  entered: () => boolean;
} {
  let entered = false;
  let releaseHold: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let acquiredResolve: (held: boolean) => void = () => undefined;
  let acquiredReject: (err: unknown) => void = () => undefined;
  const acquired = new Promise<boolean>((resolve, reject) => {
    acquiredResolve = resolve;
    acquiredReject = reject;
  });
  const holdController = new AbortController();
  let acquisitionSettled = false;
  const forwardAbort = (): void => {
    if (!acquisitionSettled) {
      holdController.abort(ctx.reason);
    }
  };
  if (ctx.aborted) {
    forwardAbort();
  } else {
    ctx.addEventListener("abort", forwardAbort, { once: true });
  }
  const detachCallerSignal = (): void => {
    acquisitionSettled = true;
    ctx.removeEventListener("abort", forwardAbort);
  };
  let transaction: Promise<void>;
  try {
    transaction = db.transaction(
      async (tx) => {
        entered = true;
        let held: boolean;
        try {
          held = await take(tx);
          // A caller abort forwarded while take() was in flight may
          // already have rolled the holding transaction back under
          // us: reporting the lock held would start guarded work
          // without mutual exclusion. Refuse instead.
          holdController.signal.throwIfAborted();
        } catch (err) {
          detachCallerSignal();
          acquiredReject(err);
          throw err;
        }
        detachCallerSignal();
        acquiredResolve(held);
        if (held) {
          await hold;
        }
      },
      { signal: holdController.signal },
    );
  } catch (err) {
    transaction = Promise.reject(err);
  }
  // The transaction promise is observed through release(); this
  // catch prevents an unhandled rejection before release is
  // called, and settles acquisition when the transaction fails
  // before its callback ever runs (connection checkout or
  // transaction startup): without it, acquired would wait forever
  // and caller cancellation could not rescue the waiter.
  // release() still awaits the original promise.
  transaction.catch((err: unknown) => {
    if (!acquisitionSettled) {
      detachCallerSignal();
      acquiredReject(err);
    }
  });
  let released: Promise<void> | null = null;
  return {
    acquired,
    entered: () => entered,
    release: () => {
      released ??= (async () => {
        releaseHold();
        await transaction;
      })();
      return released;
    },
  };
}

// acquireAdvisoryLock blocks until the xact advisory lock is held,
// waiting at most advisoryLockWaitTimeout, and returns the release
// that ends the lock transaction. Prefer withAdvisoryLock where
// the guarded work can run inside the callback; this form exists
// for Go-shaped callers whose guarded section is not a callback.
export async function acquireAdvisoryLock(
  ctx: AbortSignal,
  db: Executor,
  lockId: bigint,
  name: string,
): Promise<() => Promise<void>> {
  if (ctx.aborted) {
    throw wrapLockError(
      "failed to acquire the %s lock: %v",
      name,
      contextError(ctx),
    );
  }
  const held = holdLockTransaction(ctx, db, async (tx) => {
    await takeBlockingLock(tx, ctx, lockId);
    return true;
  });
  try {
    await held.acquired;
  } catch (err) {
    await held.release().catch(() => undefined);
    if (!held.entered()) {
      throw wrapLockError(
        "failed to open a connection for the %s lock: %v",
        name,
        err,
      );
    }
    throw wrapLockError("failed to acquire the %s lock: %v", name, err);
  }
  return held.release;
}

// tryAdvisoryLock claims the xact advisory lock, or reports that
// another process already holds it. A null db is the stateless and
// test wiring Go expresses as a non-pool handle: the lock is then
// a no-op and the caller runs unlocked, because what the lock
// spares is duplicated work, never correctness. The returned
// release is safe to call twice.
export async function tryAdvisoryLock(
  ctx: AbortSignal,
  db: Executor | null,
  lockId: bigint,
  name: string,
): Promise<[release: () => Promise<void>, locked: boolean]> {
  if (db === null) {
    return [async () => undefined, true];
  }
  const held = holdLockTransaction(ctx, db, (tx) =>
    takeTryLock(tx, ctx, lockId),
  );
  let locked: boolean;
  try {
    locked = await held.acquired;
  } catch (err) {
    await held.release().catch(() => undefined);
    if (!held.entered()) {
      throw wrapLockError(
        "acquiring a connection for the %s lock: %v",
        name,
        err,
      );
    }
    throw wrapLockError("taking the %s lock: %v", name, err);
  }
  if (!locked) {
    await held.release();
    return [async () => undefined, false];
  }
  return [held.release, true];
}
