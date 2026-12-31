// Port of internal/bucketmigration/runner.go.
//
// Go's EnsureMigrations reads the process bucket and cache from
// package singletons (bucket.GetBucket, cache.GetCache). The cache
// port exists; the bucket port does not yet, so the bucket arrives
// through initBucketMigration, the composition-root seam, and
// ensureMigrations fails closed before init instead of migrating
// nothing (the same shape as cache's initCache refusal). Print/log
// sinks and the sleep function are injectable for tests; defaults
// reproduce Go's fmt.Println (stdout) and log package (stderr with
// prefix and redaction via the config logger). Timers go through the
// injected sleep, never a raw setTimeout in the logic
// (PORTING.md section 6).

import { configLogger } from "../../config/config.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { PortError } from "../types/errors.ts";
import { getCache, type Cache } from "../cache/cache.ts";
import { newHistory } from "./history.ts";
import type { Bucket, Migration } from "./migration.ts";
import { all } from "./registry.ts";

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
}

let deps: BucketMigrationDeps = {};

export function initBucketMigration(init: BucketMigrationDeps): void {
  deps = init;
}

export function resetBucketMigrationForTest(): void {
  deps = {};
}

function print(line: string): void {
  (deps.print ?? ((l: string) => console.log(l)))(line);
}

function logPrintf(format: string, ...args: unknown[]): void {
  (deps.logPrintf ?? ((f: string, ...a: unknown[]) => configLogger().printf(f, ...a)))(
    format,
    ...args,
  );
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
export async function ensureMigrations(): Promise<void> {
  if (deps.getBucket === undefined) {
    throw new PortError(
      "bucketmigration: ensureMigrations called before initBucketMigration; " +
        "the composition root must inject the bucket first",
    );
  }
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
    const pendingList = await pending(b);
    if (pendingList === null || pendingList.length === 0) {
      if (waiting) {
        logPrintf("✅ [BUCKET] Migrations finished on another instance, resuming boot.");
      }
      return;
    }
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
      await sleep(waitPollIntervalMs, new AbortController().signal);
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
// outcome. Renewals are sequential sleep-then-renew, so a slow renewal
// delays the next one instead of queueing ticks, like Go's ticker
// dropping ticks for a slow receiver.
async function runWhileRenewingLock(b: Bucket, c: Cache): Promise<void> {
  const stop = new AbortController();
  const stopped = new Promise<void>((resolve) => {
    stop.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const renewDone = (async (): Promise<void> => {
    for (;;) {
      // Race the sleep against the stop signal so a sleep that ignores
      // cancellation cannot hang shutdown, as Go's select on the stop
      // channel wakes regardless of the ticker.
      await Promise.race([sleep(lockRenewIntervalMs, stop.signal), stopped]);
      if (stop.signal.aborted) {
        return;
      }
      try {
        await c.set(lockKey, "locked", lockTtlSeconds);
      } catch (err) {
        logPrintf("⚠️ [BUCKET] Failed to renew the migration lock: %v", err);
      }
    }
  })();
  let runErr: unknown = null;
  try {
    await runMigrations(b);
  } catch (err) {
    runErr = err;
  }
  stop.abort();
  await renewDone;
  try {
    await c.delete(lockKey);
  } catch {
    // Go discards the Delete error.
  }
  if (runErr !== null) {
    throw errorf("bucket migration failed: %w", runErr);
  }
}
