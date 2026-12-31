// Package secretcache memoizes the secrets read from a secret manager. It is
// process-local: secret values must never reach the shared cache.

import { sprintf } from "../gostd/fmt.ts";
import type { Clock } from "../types/clock.ts";

// The pause between two reads of a secret after a failed one.
const retryPause = 10_000_000_000n; // 10 * time.Second, bigint nanoseconds

class Entry {
  value = "";
  // refreshAt is a monotonic-clock reading (bigint ns from the injected
  // clock): expiry logic must not follow wall-clock steps (PORTING.md §8).
  refreshAt = 0n;
  refreshing = false;

  constructor(init?: Partial<Entry>) {
    if (init) Object.assign(this, init);
  }
}

interface FailedRead {
  err: unknown;
  retryAt: bigint;
}

// readLock makes the reads of one secret wait for each other. It lasts as long
// as a read holds or awaits it. tail is the FIFO waiter chain: each acquirer
// queues behind the previous holder (PORTING.md §6 async mutex).
interface ReadLock {
  users: number;
  tail: Promise<void>;
}

// Cache keeps the last value read of each secret.
//
// A value is served without a read for ttl. After that it is still served at
// once, and one background read refreshes it: a slow or failing manager
// neither delays nor fails the callers of a secret that was read before.
//
// Go's New(ttl, read, transient) becomes this constructor; clock and
// logPrintf are the injected §8/§14 seams Go reaches through time.Now and
// log.Printf. read is async (secret-manager I/O); a failed read throws,
// so a value returned alongside an error in Go has no TS counterpart.
export class Cache {
  ttl: bigint;
  retryPause: bigint = retryPause;
  read: (name: string) => Promise<string>;
  transient: (err: unknown) => boolean;
  clock: Clock;
  logPrintf: (message: string) => void;

  private entries = new Map<string, Entry>();
  private failures = new Map<string, FailedRead>();
  // singleflight: in-flight promise per secret name, forgotten on
  // completion; waiters share the result and the error (§6).
  private flight = new Map<string, Promise<string>>();
  private reading = new Map<string, ReadLock>();

  constructor(
    ttl: bigint,
    read: (name: string) => Promise<string>,
    transient: (err: unknown) => boolean,
    clock: Clock,
    logPrintf: (message: string) => void = console.log,
  ) {
    this.ttl = ttl;
    this.read = read;
    this.transient = transient;
    this.clock = clock;
    this.logPrintf = logPrintf;
  }

  // get returns the value of a secret. It fails only when no value is known:
  // that read is made by the caller, and its failure is answered to every caller
  // until the pause ends.
  async get(name: string): Promise<string> {
    const known = this.entries.get(name);
    if (known !== undefined) {
      if (this.clock.nowMonotonicNs() >= known.refreshAt && !known.refreshing) {
        known.refreshing = true;
        // Supervised background refresh (§6): refresh absorbs the read
        // error itself (settle already logged it), so this never floats
        // an unhandled rejection.
        void this.refresh(name, known);
      }
      return known.value;
    }
    // One read for every caller of an unknown secret; other secrets are not
    // held up.
    const inFlight = this.flight.get(name);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const promise = this.getUnknown(name);
    this.flight.set(name, promise);
    const forget = () => {
      if (this.flight.get(name) === promise) this.flight.delete(name);
    };
    promise.then(forget, forget);
    return promise;
  }

  private async getUnknown(name: string): Promise<string> {
    const unlock = await this.lockReads(name);
    try {
      // The read awaited may have made the secret known.
      const known = this.entries.get(name);
      if (known !== undefined) {
        return known.value;
      }
      const last = this.failures.get(name);
      if (last !== undefined && this.clock.nowMonotonicNs() < last.retryAt) {
        throw last.err;
      }
      // Counted from the start of the read: one that timed out has already
      // made its callers wait.
      const retryAt = this.clock.nowMonotonicNs() + this.retryPause;
      try {
        return await this.settle(name);
      } catch (err) {
        this.failures.set(name, { err, retryAt });
        throw err;
      }
    } finally {
      unlock();
    }
  }

  // fresh reads a secret from the manager whatever is known of it, for a caller
  // that must not act on an old value: it fails when that read fails. The read
  // is its own, never one that started before the call.
  async fresh(name: string): Promise<string> {
    const unlock = await this.lockReads(name);
    try {
      return await this.settle(name);
    } finally {
      unlock();
    }
  }

  // reread is fresh for a caller that must leave the known value alone. It only
  // ends the pause that follows a failed read.
  async reread(name: string): Promise<string> {
    const unlock = await this.lockReads(name);
    try {
      const value = await this.read(name);
      this.failures.delete(name);
      return value;
    } finally {
      unlock();
    }
  }

  // getWithoutRecordingFailure is get for a caller whose failed read must not be
  // answered to the others.
  async getWithoutRecordingFailure(name: string): Promise<string> {
    const known = this.entries.get(name);
    if (known !== undefined) {
      return known.value;
    }
    const unlock = await this.lockReads(name);
    try {
      // The read awaited may have made the secret known.
      const awaited = this.entries.get(name);
      if (awaited !== undefined) {
        return awaited.value;
      }
      return await this.settle(name);
    } finally {
      unlock();
    }
  }

  // clear forgets every secret, so that the next get of each reads it again. A
  // read already under way is not cancelled, and still stores its value.
  clear(): void {
    this.entries.clear();
    this.failures.clear();
  }

  // refresh reads again a secret whose value is due, unless another read settled
  // it in the meantime.
  private async refresh(name: string, due: Entry): Promise<void> {
    const unlock = await this.lockReads(name);
    try {
      if (this.entries.get(name) === due) {
        await this.settle(name);
      }
    } catch {
      // settle already logged the failed read and applied the
      // keep-or-drop rule; Go's refresh likewise ignores its error.
    } finally {
      unlock();
    }
  }

  // lockReads waits for the turn of a read of a secret, and returns what ends
  // that turn: the reads of one secret never overlap.
  private async lockReads(name: string): Promise<() => void> {
    let lock = this.reading.get(name);
    if (lock === undefined) {
      lock = { users: 0, tail: Promise.resolve() };
      this.reading.set(name, lock);
    }
    lock.users++;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = lock.tail;
    lock.tail = previous.then(() => next);
    await previous;
    return () => {
      release();
      lock.users--;
      if (lock.users === 0) {
        this.reading.delete(name);
      }
    };
  }

  // settle makes one read of a secret and records its outcome. Its caller holds
  // the lock of the secret's reads.
  private async settle(name: string): Promise<string> {
    const known = this.entries.get(name);
    let value: string;
    try {
      value = await this.read(name);
    } catch (err) {
      if (known === undefined) {
        this.logPrintf(sprintf("Failed to read secret %s: %v", name, err));
      } else if (this.transient(err)) {
        // No answer says nothing about the secret: the value stays, and the
        // manager gets a pause before the next refresh.
        this.logPrintf(sprintf("Failed to read secret %s, its last value stays in use: %v", name, err));
        this.entries.set(name, new Entry({
          value: known.value,
          refreshAt: this.clock.nowMonotonicNs() + this.retryPause,
        }));
      } else {
        // The manager answered, or the failure is not a known outage: a
        // secret that may have been revoked is not served any longer.
        this.logPrintf(sprintf("Failed to read secret %s, its last value is dropped: %v", name, err));
        this.entries.delete(name);
      }
      throw err;
    }
    this.entries.set(name, new Entry({
      value,
      refreshAt: this.clock.nowMonotonicNs() + this.ttl,
    }));
    this.failures.delete(name);
    return value;
  }
}
