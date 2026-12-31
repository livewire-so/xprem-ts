// Package pgtest serializes the test packages that share
// TEST_DATABASE_URL.
//
// Test files run in parallel, and the Postgres-backed store tests
// all point at the same database. Their cleanups are deliberately
// wholesale (DELETE FROM users) and their assertions global (admin
// counts), so two packages running at once wipe each other's rows
// mid-test. Every package that touches TEST_DATABASE_URL must run
// through runSerialized.
//
// The lock is the D-5 transaction-scoped form: polling
// pg_try_advisory_xact_lock in short transactions (a blocking
// wait would hold an open transaction that CREATE INDEX
// CONCURRENTLY in the holder then waits on, the cycle Go's polling
// exists to avoid), and once acquired the lock transaction stays
// open for the whole run, releasing at transaction end. The
// connection comes from the injected factory seam; without it,
// runSerialized fails closed rather than running unserialized
// against a shared database. TODO(port): platform driver adapter
// behind PgtestDeps.connect (gap: platform ports not yet landed)

import { configLogger, getenv } from "../../../../config/config.ts";
import { PortError } from "../../../types/errors.ts";
import { contextError, type Dbtx } from "../../database.ts";
import { testPackageLockId, tryAdvisoryLock } from "../advisory_lock.ts";
import type { Executor } from "../pgdb/runtime.ts";

// Upper bound on waiting for the other test packages to finish.
// Nanoseconds (time.Duration).
export const packageLockTimeout = 300_000_000_000n;

// A blocking advisory-lock query remains an active transaction
// while it waits. CREATE INDEX CONCURRENTLY in the lock holder
// then waits for that transaction, creating a cycle. Polling the
// non-blocking variant lets each failed attempt finish before the
// migrator checks for active transactions.
export const packageLockRetryInterval = 100_000_000n;

export interface PgtestDeps {
  connect: (dbUrl: string) => Promise<Dbtx>;
  // Timer seam for the retry poll; defaults to setTimeout.
  sleep?: (ms: number) => Promise<void>;
}

let deps: PgtestDeps | null = null;

export function initPgtest(injected: PgtestDeps | null): void {
  deps = injected;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// waitForPackageLock polls tryLock until it reports the lock held,
// the context ends, or tryLock fails. The first attempt is
// immediate; retries wait retryInterval between attempts.
export async function waitForPackageLock(
  ctx: AbortSignal,
  retryIntervalNs: bigint,
  tryLock: (ctx: AbortSignal) => Promise<boolean>,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<void> {
  for (;;) {
    const acquired = await tryLock(ctx);
    if (acquired) {
      return;
    }
    if (ctx.aborted) {
      throw contextError(ctx);
    }
    await sleep(Number(retryIntervalNs / 1_000_000n));
    if (ctx.aborted) {
      throw contextError(ctx);
    }
  }
}

// runSerialized runs the package's tests under a Postgres advisory
// lock shared by every test package that uses TEST_DATABASE_URL,
// so at most one of them touches the database at a time. Without
// the env var it just runs the tests (they skip or fail on their
// own). The return value is the test run's exit code, as Go's
// RunSerialized returns m.Run().
export async function runSerialized(
  run: () => Promise<number> | number,
): Promise<number> {
  const dbUrl = getenv("TEST_DATABASE_URL");
  if (dbUrl === "") {
    return run();
  }
  if (deps === null) {
    configLogger().fatalf(
      "pgtest: failed to open connection for the package lock: %v",
      "no Postgres driver is wired (TODO(port): platform driver adapter, D-4)",
    );
    throw new PortError("unreachable"); // fatalf never returns
  }
  const wired = deps;

  let db: Dbtx;
  try {
    db = await wired.connect(dbUrl);
  } catch (err) {
    configLogger().fatalf(
      "pgtest: failed to open connection for the package lock: %v",
      err instanceof Error ? err.message : err,
    );
    throw err; // unreachable: fatalf never returns
  }

  try {
    // The 5-minute bound covers acquisition only. Once
    // tryAdvisoryLock holds the lock it detaches this signal from
    // the holding transaction (advisory_lock.ts signal
    // separation), so the timeout firing during the test run
    // cannot roll the lock back under the tests.
    const acquireCtx = AbortSignal.timeout(
      Number(packageLockTimeout / 1_000_000n),
    );
    const held: { release: (() => Promise<void>) | null } = {
      release: null,
    };
    try {
      await waitForPackageLock(
        acquireCtx,
        packageLockRetryInterval,
        async (attemptCtx) => {
          const [releaseLock, locked] = await tryAdvisoryLock(
            attemptCtx,
            db as Executor,
            testPackageLockId,
            "test package",
          );
          if (locked) {
            held.release = releaseLock;
          }
          return locked;
        },
        wired.sleep,
      );
    } catch (err) {
      configLogger().fatalf(
        "pgtest: failed to acquire the package lock: %v",
        err instanceof Error ? err.message : err,
      );
      throw err; // unreachable: fatalf never returns
    }

    try {
      return await run();
    } finally {
      // Ending the lock transaction releases the lock, as process
      // exit releases Go's session lock.
      await held.release?.().catch(() => undefined);
    }
  } finally {
    await db.close().catch(() => undefined);
  }
}

