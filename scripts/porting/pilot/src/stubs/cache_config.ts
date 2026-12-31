// Pilot stubs for the two untranslated dependencies internal/metrics
// touches: config.GetEnv and cache.GetCache (Sadd/Scard only). Throwaway;
// stub cost recorded separately in the pilot ledger. The in-memory set
// cache keeps state across resets on purpose, matching the Go test note
// that LocalCache.Clear does not reset the set map.

export interface Cache {
  sadd(key: string, members: string[], ttl: number | null): void;
  scard(key: string): bigint;
}

class MemorySetCache implements Cache {
  private readonly sets = new Map<string, Set<string>>();

  sadd(key: string, members: string[], _ttl: number | null): void {
    let set = this.sets.get(key);
    if (set === undefined) {
      set = new Set();
      this.sets.set(key, set);
    }
    for (const member of members) {
      set.add(member);
    }
  }

  scard(key: string): bigint {
    return BigInt(this.sets.get(key)?.size ?? 0);
  }
}

let currentCache: Cache = new MemorySetCache();

export function getCache(): Cache {
  return currentCache;
}

export function setCacheForTest(cache: Cache): void {
  currentCache = cache;
}

export function newMemorySetCacheForTest(): Cache {
  return new MemorySetCache();
}

// config.GetEnv: env value, else the defaults table, else "". The pilot
// only needs PROMETHEUS_ENABLED, which has no default; injection replaces
// os.Setenv from the Go tests.
const envValues = new Map<string, string>();

export function getEnv(key: string): string {
  return envValues.get(key) ?? "";
}

export function setEnvForTest(key: string, value: string): void {
  envValues.set(key, value);
}
