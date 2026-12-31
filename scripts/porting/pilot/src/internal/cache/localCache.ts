// sweepInterval bounds how often a Set pays for a sweep. A minute is short
// enough that a burst of one-minute keys does not outlive its usefulness by
// much, and long enough that the sweep is amortised to nothing: one map walk
// per minute against however many Sets happened in it.
const sweepInterval = 60_000_000_000n;

export interface LocalCacheDeps {
  // Monotonic milliseconds. Fractional milliseconds carry sub-ms readings.
  nowMs(): number;
  // TODO(port): wire config.GetEnv for the cache key prefix (G-09).
  getPrefix(key: "CACHE_KEY_PREFIX"): string;
  // TODO(port): wire version.Version and fmt.Println at composition (G-09).
  version(): string;
  log(message: string): void;
}

export class LocalCache {
  private items: Map<string, CacheItem>;
  private setItems: Map<string, Set<string>>;
  private setExpirations: Map<string, bigint>;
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
  private lastSweep: bigint;
  private readonly deps: LocalCacheDeps;

  constructor(deps: LocalCacheDeps) {
    this.deps = deps;
    this.items = new Map();
    this.setItems = new Map();
    this.setExpirations = new Map();
    this.lastSweep = this.now();
  }

  // sweepLocked drops every entry whose TTL has passed. The caller holds the
  // synchronous critical section. Entries with no TTL are kept: they were
  // written to live until they are replaced or deleted, and dropping them here
  // would be a cache miss nobody asked for.
  // maybeSweepLocked sweeps if the interval has passed. Set feeds items, Sadd
  // feeds setItems and setExpirations. Sweeping from only one of them would
  // leave the other's growth resting on the hope that the first is also being
  // called, and the metrics path is a counter-example: TrackActiveUser
  // only ever calls Sadd and Scard.
  private maybeSweepLocked(now: bigint): void {
    if (now - this.lastSweep >= sweepInterval) {
      this.sweepLocked(now);
    }
  }

  private sweepLocked(now: bigint): void {
    this.lastSweep = now;
    for (const [key, item] of this.items) {
      if (item.expiration !== null && now > item.expiration) {
        this.items.delete(key);
      }
    }
    for (const [key, expiration] of this.setExpirations) {
      if (now > expiration) {
        this.setExpirations.delete(key);
        this.setItems.delete(key);
      }
    }
  }

  get(key: string): string {
    const item = this.items.get(this.withPrefix(key));
    if (item === undefined) {
      return "";
    }

    if (item.expiration !== null && this.now() > item.expiration) {
      // Re-check before deleting, as Go does after upgrading to the write lock.
      const current = this.items.get(this.withPrefix(key));
      if (current !== undefined && current.expiration !== null && this.now() > current.expiration) {
        this.items.delete(this.withPrefix(key));
      }
      return "";
    }

    return item.value;
  }

  set(key: string, value: string, ttl: bigint | null): void {
    let expiration: bigint | null = null;
    if (ttl !== null) {
      expiration = this.now() + seconds(ttl);
    }

    this.items.set(this.withPrefix(key), { value, expiration });

    this.maybeSweepLocked(this.now());
  }

  delete(this: LocalCache | null, key: string): void {
    if (this === null) {
      return;
    }

    this.items.delete(this.withPrefix(key));
  }

  clear(): void {
    if (this.deps.version() !== "development") {
      this.deps.log("Cache can only be cleared in development mode.");
      return;
    }
    this.items = new Map();
  }

  // TryLock claims a key, or reports that someone already holds it. The Redis
  // implementation is a SETNX, so a claim taken here means the same thing across
  // replicas.
  //
  // An EXPIRED claim is not a claim: the holder's TTL ran out, which is what a
  // TTL is for. That check used to be missing, and a sleeping goroutine per lock
  // made up for it by deleting the entry when the time came. Callers that claim
  // per device rather than per job would have paid one goroutine per device for
  // that, which is the cost they took the lock to avoid, so the expiry is read
  // here and the memory is reclaimed by the same sweep as everything else.
  tryLock(key: string, ttl: bigint): boolean {
    const now = this.now();
    const prefixed = this.withPrefix(key);
    const held = this.items.get(prefixed);
    if (held !== undefined) {
      if (held.expiration === null || now < held.expiration) {
        return false;
      }
    }

    const exp = now + seconds(ttl);
    this.items.set(prefixed, { value: "locked", expiration: exp });

    this.maybeSweepLocked(now);
    return true;
  }

  sadd(key: string, members: readonly string[], ttl: bigint | null): void {
    const prefixedKey = this.withPrefix(key);

    let set = this.setItems.get(prefixedKey);
    if (set === undefined) {
      set = new Set();
      this.setItems.set(prefixedKey, set);
      if (ttl !== null) {
        const exp = this.now() + seconds(ttl);
        this.setExpirations.set(prefixedKey, exp);
      }
    }

    const exp = this.setExpirations.get(prefixedKey);
    if (exp !== undefined && this.now() > exp) {
      this.setItems.delete(prefixedKey);
      this.setExpirations.delete(prefixedKey);
      set = new Set();
      this.setItems.set(prefixedKey, set);
      if (ttl !== null) {
        const exp = this.now() + seconds(ttl);
        this.setExpirations.set(prefixedKey, exp);
      }
    }

    for (const member of members) {
      set.add(member);
    }

    this.maybeSweepLocked(this.now());
  }

  // Incr mirrors Redis INCR followed by an EXPIRE taken only on creation. The
  // whole operation stays synchronous, so increments of the same key
  // cannot interleave through a read-modify-write.
  //
  // A counter whose TTL has passed is treated as absent and restarts at 1 with a
  // fresh window, the same way the Redis key would simply have been evicted.
  incr(key: string, ttl: bigint): bigint {
    const now = this.now();
    const prefixed = this.withPrefix(key);

    const item = this.items.get(prefixed);
    if (item !== undefined) {
      if (item.expiration === null || now < item.expiration) {
        // A non-numeric value under this key means it is being used for
        // something else. Redis answers that with an error rather than
        // silently resetting the counter, and so do we: overwriting would
        // destroy whatever the other caller stored there.
        const current = parseInt64(item.value);
        if (current === null) {
          throw new CacheValueNotIntegerError(`cache: value at ${quote(key)} is not an integer`);
        }
        // An entry that arrived here without a TTL, from a Set with a nil
        // ttl on the same key, would otherwise stay forever: sweepLocked
        // deliberately keeps nil-Expiration entries. A counter that never
        // expires is a subject that never gets un-blocked, so a missing
        // deadline is filled in rather than carried forward.
        let expiration = item.expiration;
        if (expiration === null) {
          const exp = now + seconds(ttl);
          expiration = exp;
        }
        const next = BigInt.asIntN(64, current + 1n);
        this.items.set(prefixed, { value: next.toString(10), expiration });
        return next;
      }
    }

    const expiration = now + seconds(ttl);
    this.items.set(prefixed, { value: "1", expiration });

    this.maybeSweepLocked(now);
    return 1n;
  }

  scard(key: string): bigint {
    const prefixedKey = this.withPrefix(key);

    const exp = this.setExpirations.get(prefixedKey);
    if (exp !== undefined && this.now() > exp) {
      return 0n;
    }

    const set = this.setItems.get(prefixedKey);
    if (set === undefined) {
      return 0n;
    }
    return BigInt(set.size);
  }

  private now(): bigint {
    const ms = this.deps.nowMs();
    const wholeMs = Math.trunc(ms);
    return BigInt(wholeMs) * 1_000_000n + BigInt(Math.round((ms - wholeMs) * 1_000_000));
  }

  private withPrefix(key: string): string {
    let prefix = this.deps.getPrefix("CACHE_KEY_PREFIX");
    if (prefix === "") {
      prefix = defaultPrefix;
    }
    return prefix + ":" + key;
  }
}

interface CacheItem {
  value: string;
  expiration: bigint | null; // null if no TTL
}

const defaultPrefix = "expoopenota";

function seconds(ttl: bigint): bigint {
  return BigInt.asIntN(64, ttl * 1_000_000_000n);
}

function parseInt64(value: string): bigint | null {
  const match = /^([+-]?)([0-9]+)(?![\s\S])/.exec(value);
  if (match === null) {
    return null;
  }
  const digits = match[2].replace(/^0+/, "") || "0";
  if (digits.length > 19) {
    return null;
  }
  const current = BigInt(match[1] + digits);
  return BigInt.asIntN(64, current) === current ? current : null;
}

const quoteEscapes: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
};

function quote(value: string): string {
  let quoted = '"';
  for (const rune of value) {
    const escape = quoteEscapes[rune];
    if (escape !== undefined) {
      quoted += escape;
    } else if (/^[ \p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(rune)) {
      quoted += rune;
    } else {
      const codePoint = rune.codePointAt(0)!;
      if (codePoint < 0x20 || codePoint === 0x7f) {
        quoted += "\\x" + codePoint.toString(16).padStart(2, "0");
      } else if (codePoint < 0x10000) {
        quoted += "\\u" + codePoint.toString(16).padStart(4, "0");
      } else {
        quoted += "\\U" + codePoint.toString(16).padStart(8, "0");
      }
    }
  }
  return quoted + '"';
}

// TODO(port): use the shared PortError base when the shard can import it (PORTING D-1).
class CacheValueNotIntegerError extends Error {
  readonly code = "CacheValueNotInteger";
  readonly causes: unknown[] = [];

  constructor(message: string) {
    super(message);
    this.name = "CacheValueNotIntegerError";
  }
}
