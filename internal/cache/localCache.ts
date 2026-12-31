// Port of internal/cache/localCache.go. The version dependency
// (internal/version) is not ported yet: the build version arrives through
// the constructor options and integration swaps in the mirrored import.
// It is required, with no "development" default: Go's version.Version is
// "development" only in a build that did not stamp it, and clear() below
// is development-only, so a forgotten injection must fail at construction
// instead of silently enabling clear in production. Expiry uses the
// injected monotonic clock; critical sections stay synchronous, which is
// the mutex equivalent.

import { sprintf } from "../gostd/fmt.ts";
import { formatInt, strconvParseInt } from "../gostd/strconv.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { normalizeTtlSeconds, withPrefix, type Cache } from "./cache.ts";

// sweepInterval bounds how often a Set pays for a sweep. A minute is short
// enough that a burst of one-minute keys does not outlive its usefulness by
// much, and long enough that the sweep is amortised to nothing: one map walk
// per minute against however many Sets happened in it.
export const sweepIntervalNs = 60_000_000_000n;

export interface LocalCacheOptions {
  clock?: Clock;
  // Build version (internal/version.Version); "development" only when the
  // build really is unstamped. Required — see the file header.
  version: string;
  print?: (line: string) => void;
}

export class CacheItem {
  value = "";
  // Monotonic nanosecond deadline; null if no TTL.
  expiration: bigint | null = null;

  constructor(init?: Partial<CacheItem>) {
    Object.assign(this, init);
  }
}

function ttlToNs(ttlSeconds: number): bigint {
  // normalizeTtlSeconds truncates fractions and rejects non-finite values,
  // so BigInt() never sees a non-integer (RangeError). The int64 wrap
  // mirrors Go's time.Duration overflow for absurd ttls.
  return BigInt.asIntN(64, BigInt(normalizeTtlSeconds(ttlSeconds)) * 1_000_000_000n);
}

export class LocalCache implements Cache {
  items = new Map<string, CacheItem>();
  setItems = new Map<string, Set<string>>();
  setExpirations = new Map<string, bigint | null>();
  // lastSweep is when expired entries were last dropped. Without it an
  // expired key is only ever freed by a Get on that same key, so anything
  // written once and never read again stays for the life of the process:
  // unknown app ids, unknown update ids, stashed crash details, and one
  // entry per device on a fleet of a million. Every one of those is written
  // far more often than it is re-read.
  //
  // Swept from Set rather than from a goroutine on purpose. The map only
  // grows through Set, so a cache nobody writes to needs no sweeping at all,
  // and this way there is no ticker to stop, no lifecycle to own and nothing
  // leaked by the many short-lived caches the tests build.
  lastSweep: bigint;
  private readonly clock: Clock;
  private readonly version: string;
  private readonly print: (line: string) => void;

  constructor(options: LocalCacheOptions) {
    if (options === undefined || options.version === undefined || options.version === "") {
      throw new PortError(
        "localCache: version must be injected (internal/version.Version); " +
          'there is no "development" default',
      );
    }
    this.clock = options.clock ?? systemClock;
    this.version = options.version;
    // Go fmt.Println: stdout, no log prefix.
    this.print = options.print ?? ((line) => console.log(line));
    this.lastSweep = this.clock.nowMonotonicNs();
  }

  // maybeSweepLocked sweeps if the interval has passed. Called from every
  // write path, because every write path is a way for the maps to grow: Set
  // feeds items, Sadd feeds setItems and setExpirations. Sweeping from only
  // one of them would leave the other's growth resting on the hope that the
  // first is also being called, and the metrics path is a counter-example:
  // TrackActiveUser only ever calls Sadd and Scard.
  maybeSweepLocked(now: bigint): void {
    if (now - this.lastSweep >= sweepIntervalNs) {
      this.sweepLocked(now);
    }
  }

  // sweepLocked drops every entry whose TTL has passed. Entries with no TTL
  // are kept: they were written to live until they are replaced or deleted,
  // and dropping them here would be a cache miss nobody asked for.
  sweepLocked(now: bigint): void {
    this.lastSweep = now;
    for (const [key, item] of this.items) {
      if (item.expiration !== null && now > item.expiration) {
        this.items.delete(key);
      }
    }
    for (const [key, expiration] of this.setExpirations) {
      if (expiration !== null && now > expiration) {
        this.setExpirations.delete(key);
        this.setItems.delete(key);
      }
    }
  }

  async get(key: string): Promise<string> {
    const item = this.items.get(withPrefix(key));
    if (item === undefined) {
      return "";
    }
    if (item.expiration !== null && this.clock.nowMonotonicNs() > item.expiration) {
      // Go upgrades to the write lock and re-checks; the synchronous section
      // here cannot interleave, so the re-check reads the same entry.
      const current = this.items.get(withPrefix(key));
      if (
        current !== undefined &&
        current.expiration !== null &&
        this.clock.nowMonotonicNs() > current.expiration
      ) {
        this.items.delete(withPrefix(key));
      }
      return "";
    }
    return item.value;
  }

  async set(key: string, value: string, ttl: number | null): Promise<void> {
    let expiration: bigint | null = null;
    if (ttl !== null) {
      expiration = this.clock.nowMonotonicNs() + ttlToNs(ttl);
    }
    this.items.set(withPrefix(key), new CacheItem({ value, expiration }));
    this.maybeSweepLocked(this.clock.nowMonotonicNs());
  }

  async delete(key: string): Promise<void> {
    this.items.delete(withPrefix(key));
  }

  async clear(): Promise<void> {
    if (this.version !== "development") {
      this.print("Cache can only be cleared in development mode.");
      return;
    }
    // Only the key/value map: set state deliberately survives, matching Go.
    this.items = new Map<string, CacheItem>();
  }

  // tryLock claims a key, or reports that someone already holds it. The
  // Redis implementation is a SETNX, so a claim taken here means the same
  // thing across replicas.
  //
  // An EXPIRED claim is not a claim: the holder's TTL ran out, which is what
  // a TTL is for. That check used to be missing, and a sleeping goroutine
  // per lock made up for it by deleting the entry when the time came.
  // Callers that claim per device rather than per job would have paid one
  // goroutine per device for that, which is the cost they took the lock to
  // avoid, so the expiry is read here and the memory is reclaimed by the
  // same sweep as everything else.
  async tryLock(key: string, ttl: number): Promise<boolean> {
    const now = this.clock.nowMonotonicNs();
    const prefixed = withPrefix(key);
    const held = this.items.get(prefixed);
    if (held !== undefined) {
      if (held.expiration === null || now < held.expiration) {
        return false;
      }
    }
    this.items.set(
      prefixed,
      new CacheItem({ value: "locked", expiration: now + ttlToNs(ttl) }),
    );
    this.maybeSweepLocked(now);
    return true;
  }

  async sadd(key: string, members: string[], ttl: number | null): Promise<void> {
    const prefixedKey = withPrefix(key);

    if (!this.setItems.has(prefixedKey)) {
      this.setItems.set(prefixedKey, new Set<string>());
      if (ttl !== null) {
        this.setExpirations.set(prefixedKey, this.clock.nowMonotonicNs() + ttlToNs(ttl));
      }
    }

    const exp = this.setExpirations.get(prefixedKey);
    if (exp !== undefined && exp !== null && this.clock.nowMonotonicNs() > exp) {
      this.setItems.delete(prefixedKey);
      this.setExpirations.delete(prefixedKey);
      this.setItems.set(prefixedKey, new Set<string>());
      if (ttl !== null) {
        this.setExpirations.set(prefixedKey, this.clock.nowMonotonicNs() + ttlToNs(ttl));
      }
    }

    const set = this.setItems.get(prefixedKey) as Set<string>;
    for (const member of members) {
      set.add(member);
    }

    this.maybeSweepLocked(this.clock.nowMonotonicNs());
  }

  // incr mirrors Redis INCR followed by an EXPIRE taken only on creation.
  // The whole operation is one synchronous section, so concurrent increments
  // of the same key are serialised rather than racing through a
  // read-modify-write.
  //
  // A counter whose TTL has passed is treated as absent and restarts at 1
  // with a fresh window, the same way the Redis key would simply have been
  // evicted.
  async incr(key: string, ttl: number): Promise<bigint> {
    const now = this.clock.nowMonotonicNs();
    const prefixed = withPrefix(key);

    const item = this.items.get(prefixed);
    if (item !== undefined) {
      if (item.expiration === null || now < item.expiration) {
        // A non-numeric value under this key means it is being used for
        // something else. Redis answers that with an error rather than
        // silently resetting the counter, and so do we: overwriting would
        // destroy whatever the other caller stored there.
        let current: bigint;
        try {
          current = strconvParseInt(item.value, 10, 64);
        } catch {
          throw new PortError(sprintf("cache: value at %q is not an integer", key));
        }
        // An entry that arrived here without a TTL, from a Set with a nil
        // ttl on the same key, would otherwise stay forever: sweepLocked
        // deliberately keeps nil-Expiration entries. A counter that never
        // expires is a subject that never gets un-blocked, so a missing
        // deadline is filled in rather than carried forward.
        let expiration = item.expiration;
        if (expiration === null) {
          expiration = now + ttlToNs(ttl);
        }
        const next = BigInt.asIntN(64, current + 1n);
        this.items.set(
          prefixed,
          new CacheItem({ value: formatInt(next, 10), expiration }),
        );
        return next;
      }
    }

    const expiration = now + ttlToNs(ttl);
    this.items.set(prefixed, new CacheItem({ value: "1", expiration }));

    this.maybeSweepLocked(now);
    return 1n;
  }

  async scard(key: string): Promise<bigint> {
    const prefixedKey = withPrefix(key);

    const exp = this.setExpirations.get(prefixedKey);
    if (exp !== undefined && exp !== null && this.clock.nowMonotonicNs() > exp) {
      return 0n;
    }

    const set = this.setItems.get(prefixedKey);
    if (set === undefined) {
      return 0n;
    }
    return BigInt(set.size);
  }

  // close drops every entry; there is no connection or timer to
  // release (sweeping is write-driven by design).
  async close(): Promise<void> {
    this.items.clear();
    this.setItems.clear();
    this.setExpirations.clear();
  }
}

export function newLocalCache(options: LocalCacheOptions): LocalCache {
  return new LocalCache(options);
}

// localCacheDelete keeps Go's nil-receiver guard on Delete reachable
// (PORTING.md section 1): deleting through a nil cache is a no-op.
export async function localCacheDelete(c: LocalCache | null, key: string): Promise<void> {
  if (c === null) {
    return;
  }
  await c.delete(key);
}
