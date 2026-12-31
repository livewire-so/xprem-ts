// Port of internal/bucketmigration/runner.go.
//
// Go's EnsureMigrations reads the process bucket and cache from
// package singletons (bucket.GetBucket, cache.GetCache). The cache
// port exists; the bucket port does not yet, so the bucket arrives
// through initBucketMigration, the composition-root seam, and
// ensureMigrations fails closed before init instead of migrating
// nothing (the same shape as cache's initCache refusal). It likewise
// fails closed until registerBucketMigrations has registered the full
// migration set (see registry.ts): Go's init() registration cannot be
// forgotten, the explicit TS call can. Print/log sinks, the sleep
// function, and the clock are injectable for tests; defaults
// reproduce Go's fmt.Println (stdout) and log package (stderr with
// prefix and redaction via the config logger). Timers go through the
// injected sleep, never a raw setTimeout in the logic
// (PORTING.md section 6).
//
// Lock ownership divergence, inherited from Go: the lock value is the
// constant "locked" with no owner token, and renew (set) and release
// (delete) are unconditional, exactly as in runner.go. If a holder
// stalls past the TTL and another instance acquires the lock, the
// first holder's renewal overwrites the second's lock and its release
// deletes it. The Cache seam has no compare-and-delete or
// extend-if-owner operation, so an owner token alone could not make
// renew/release safe; fixing this needs a cache-level CAS and is
// recorded here rather than silently diverging from Go.

import { configLogger } from "../../config/config.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { PortError } from "../types/errors.ts";
import { getCache, type Cache } from "../cache/cache.ts";
import { newHistory } from "./history.ts";
import type { Bucket, Migration } from "./migration.ts";
import { all, isRegistrationComplete } from "./registry.ts";

const lockKey = "migration-lock";
// The TTL only has to cover the gap between two renewals plus scheduling
// jitter: the holder renews the lock every lockRenewIntervalMs for as
// long as a migration is running. A holder that dies stops renewing, so
// the lock frees itself within one TTL and a waiting replica picks the
// work up where the idempotent migration left off.
const lockTtlSeconds = 60;
const lockRenewIntervalMs = 20_000;
// How often waiting replicas re-read the migration history to see if the
// holder is done. One small bucket read per tick.
const waitPollIntervalMs = 5_000;

export interface BucketMigrationDeps {
  // The updates bucket (bucket.GetBucket in Go). Required for
  // ensureMigrations; pending/runMigrations/rollbackLastMigration take
  // their bucket as a parameter and do not need it.
  getBucket?: () => Bucket | Promise<Bucket>;
  // Cache override; defaults to the process cache (cache.GetCache).
  getCache?: () => Promise<Cache | null>;
  // Go fmt.Println: one line to stdout.
  print?: (line: string) => void;
  // Go log.Printf: stderr with date/time prefix and peer-address
  // redaction, via the config logger by default (PORTING.md section 14).
  logPrintf?: (format: string, ...args: unknown[]) => void;
  // Cancellable sleep for the wait poll and the lock-renewal ticker.
  // The signal aborts when the renewal loop is stopped, mirroring Go's
  // select on the stop channel.
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  // Millisecond clock for the renewal ticker's fixed grid; defaults
  // to performance.now (monotonic, like Go's ticker clock, so a wall
  // clock jump cannot stretch a renewal past the lock TTL). Injectable
  // so tests can advance time deterministically alongside the sleep.
  now?: () => number;
}

let deps: BucketMigrationDeps = {};

export function initBucketMigration(init: BucketMigrationDeps): void {
  deps = init;
}

export function resetBucketMigrationForTest(): void {
  deps = {};
}

// Go's fmt.Println and log.Printf never fail the caller: write errors
// are discarded. A throwing sink (injected or default) is absorbed
// the same way, so logging can never abort a migration, skip the lock
// release, or mask the error that mattered.
function print(line: string): void {
  try {
    (deps.print ?? ((l: string) => console.log(l)))(line);
  } catch {
    // Discarded, as Go discards the write error.
  }
}

function logPrintf(format: string, ...args: unknown[]): void {
  try {
    (deps.logPrintf ?? ((f: string, ...a: unknown[]) => configLogger().printf(f, ...a)))(
      format,
      ...args,
    );
  } catch {
    // Discarded, as Go discards the write error.
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (deps.sleep !== undefined) {
    return deps.sleep(ms, signal);
  }
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted) {
    throw signal.reason ?? new PortError("bucketmigration: aborted");
  }
}

// sleepAbortable sleeps for ms, waking early if signal aborts. The
// race keeps abort effective even if an injected sleep ignores its
// signal; the caller re-checks throwIfAborted after waking.
async function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    await sleep(ms, new AbortController().signal);
    return;
  }
  throwIfAborted(signal);
  let onAbort: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms, signal), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  throwIfAborted(signal);
}

// pending returns the registered migrations that are not yet recorded
// in the bucket's migration history, in application order. Null when
// nothing is pending (Go's nil slice).
export async function pending(b: Bucket): Promise<Migration[] | null> {
  let applied: string[] | null;
  try {
    applied = await newHistory(b.objectStore).applied();
  } catch (err) {
    throw errorf("read history: %w", err);
  }
  const appliedSet = new Set<string>(applied ?? []);
  let result: Migration[] | null = null;
  for (const m of all()) {
    if (!appliedSet.has(m.id())) {
      if (result === null) {
        result = [];
      }
      result.push(m);
    }
  }
  return result;
}

export async function runMigrations(b: Bucket): Promise<void> {
  const pendingList = await pending(b);
  for (const m of pendingList ?? []) {
    print(sprintf("🔼 Applying migration: %s", m.id()));
    try {
      await m.up(b);
    } catch (err) {
      throw errorf("migration %s failed: %w", m.id(), err);
    }
    try {
      await newHistory(b.objectStore).record(m.id());
    } catch (err) {
      throw errorf("record migration %s: %w", m.id(), err);
    }
  }
}

export async function rollbackLastMigration(b: Bucket): Promise<void> {
  let ag: string[] | null;
  try {
    ag = await newHistory(b.objectStore).applied();
  } catch (err) {
    throw errorf("read history: %w", err);
  }
  if (ag === null || ag.length === 0) {
    print("No migration to rollback.");
    return;
  }
  const last = ag[ag.length - 1];
  let target: Migration | null = null;
  for (const m of all()) {
    if (m.id() === last) {
      target = m;
      break;
    }
  }
  if (target === null) {
    throw errorf("migration %s not found", last);
  }
  print(sprintf("🔽 Rolling back: %s", last));
  try {
    await target.down(b);
  } catch (err) {
    throw errorf("rollback %s failed: %w", last, err);
  }
  await newHistory(b.objectStore).forget(last);
}

// ensureMigrations brings the bucket fully up to date before the caller
// starts serving traffic. Exactly one instance applies the pending
// migrations, under a cache lock it keeps renewing while the work runs;
// every other instance waits here until the history shows nothing
// pending, instead of skipping ahead and serving from a half-migrated
// bucket. The lock is always released when the holder is done, on
// failure included, so a crashed attempt can be retried by the very
// next boot instead of sitting out a stale lock.
//
// The optional signal is a divergence from Go, which has no context
// here: it is honored while waiting for another instance's lock (the
// one unbounded wait), rejecting with the signal's reason. Once this
// instance holds the lock and migrations are running, abort does not
// interrupt them: abandoning a half-applied migration and releasing
// the lock under it would let another instance start on top of it, so
// the run finishes and releases the lock first.
export async function ensureMigrations(signal?: AbortSignal): Promise<void> {
  if (deps.getBucket === undefined) {
    throw new PortError(
      "bucketmigration: ensureMigrations called before initBucketMigration; " +
        "the composition root must inject the bucket first",
    );
  }
  if (!isRegistrationComplete()) {
    throw new PortError(
      "bucketmigration: ensureMigrations called before registerBucketMigrations; " +
        "refusing to serve from a possibly unmigrated bucket",
    );
  }
  throwIfAborted(signal);
  const b = await deps.getBucket();
  const c = await (deps.getCache ?? getCache)();
  if (c === null) {
    // Go's GetCache never returns nil; a null here means cache
    // construction failed earlier. Refuse rather than migrate without
    // the lock.
    throw new PortError("bucketmigration: cache unavailable; refusing to migrate without the lock");
  }
  let waiting = false;
  for (;;) {
    throwIfAborted(signal);
    const pendingList = await pending(b);
    if (pendingList === null || pendingList.length === 0) {
      if (waiting) {
        logPrintf("✅ [BUCKET] Migrations finished on another instance, resuming boot.");
      }
      return;
    }
    throwIfAborted(signal);
    let ok: boolean;
    try {
      ok = await c.tryLock(lockKey, lockTtlSeconds);
    } catch (err) {
      throw errorf("acquire migration lock: %w", err);
    }
    if (!ok) {
      if (!waiting) {
        logPrintf(
          "⏳ [BUCKET] %d migration(s) pending but another instance holds the lock. Holding boot until it finishes...",
          pendingList.length,
        );
        waiting = true;
      }
      await sleepAbortable(waitPollIntervalMs, signal);
      continue;
    }
    logPrintf("✅ [BUCKET] Migration lock acquired, applying %d migration(s)...", pendingList.length);
    await runWhileRenewingLock(b, c);
    logPrintf("🎉 [BUCKET] Migrations completed successfully.");
    return;
  }
}

// runWhileRenewingLock runs the pending migrations while a background
// loop keeps the cache lock alive, then releases the lock whatever the
// outcome. Renewals fire on a fixed ticker grid (start + k *
// lockRenewIntervalMs) like Go's time.Ticker: a slow renewal does not
// push later ticks out, and ticks missed during it are dropped rather
// than queued, so the period stays lockRenewIntervalMs instead of
// drifting by each renewal's duration. The lock release and the
// migration outcome survive any renewal-loop failure: a rejecting
// sleep or set can neither skip the delete nor mask the migration
// error.
async function runWhileRenewingLock(b: Bucket, c: Cache): Promise<void> {
  const stop = new AbortController();
  const stopped = new Promise<void>((resolve) => {
    stop.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const now = deps.now ?? (() => performance.now());
  const renewDone = (async (): Promise<void> => {
    let nextTickAt = now() + lockRenewIntervalMs;
    for (;;) {
      const delay = Math.max(0, nextTickAt - now());
      try {
        // Race the sleep against the stop signal so a sleep that
        // ignores cancellation cannot hang shutdown, as Go's select
        // on the stop channel wakes regardless of the ticker.
        await Promise.race([sleep(delay, stop.signal), stopped]);
      } catch (err) {
        // Go's ticker never errors. A rejecting injected sleep stops
        // renewal (the lock then frees itself within one TTL) instead
        // of spinning or taking the migration down with it.
        if (!stop.signal.aborted) {
          logPrintf("⚠️ [BUCKET] Migration lock renewal stopped: %v", err);
        }
        return;
      }
      if (stop.signal.aborted) {
        return;
      }
      try {
        await c.set(lockKey, "locked", lockTtlSeconds);
      } catch (err) {
        logPrintf("⚠️ [BUCKET] Failed to renew the migration lock: %v", err);
      }
      const after = now();
      do {
        nextTickAt += lockRenewIntervalMs;
      } while (nextTickAt <= after);
    }
  })();
  // A thrown null/undefined is still a failure: track it with a flag,
  // not a sentinel value the throw could equal.
  let runErr: unknown;
  let hasRunErr = false;
  try {
    await runMigrations(b);
  } catch (err) {
    hasRunErr = true;
    runErr = err;
  }
  stop.abort();
  try {
    await renewDone;
  } catch {
    // The renewal loop absorbs its own failures; this guard keeps the
    // delete and the migration outcome intact even if that changes.
  }
  try {
    await c.delete(lockKey);
  } catch {
    // Go discards the Delete error.
  }
  if (hasRunErr) {
    throw errorf("bucket migration failed: %w", runErr);
  }
}
