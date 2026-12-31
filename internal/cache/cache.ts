// Port of internal/cache/cache.go. Every method is async: the Redis
// implementation does I/O, so the interface is async and the local
// implementation keeps the identical return types (PORTING.md sections 5-6).

import { getEnv, isConfigInitialized } from "../../config/config.ts";
import { trimSpace } from "../gostd/strings.ts";
import type { Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { newLocalCache } from "./localCache.ts";
import {
  newRedisCache,
  newRedisSentinelCache,
  type RedisCacheDeps,
  type RedisClientFactory,
} from "./redisCache.ts";

export interface Cache {
  get(key: string): Promise<string>;
  // ttl is in whole seconds (Go int); null means no expiry. A fractional
  // ttl truncates toward zero at this boundary, NaN/Infinity throw.
  // ttl <= 0 is backend-defined Go behavior, preserved per implementation:
  // local entries expire immediately, Redis set stores without expiry,
  // tryLock(0) locks without expiry, and a sadd/incr expire of <= 0
  // deletes the key (see redisCache.ts seam contract).
  set(key: string, value: string, ttl: number | null): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  tryLock(key: string, ttl: number): Promise<boolean>;
  sadd(key: string, members: string[], ttl: number | null): Promise<void>;
  scard(key: string): Promise<bigint>;
  incr(key: string, ttl: number): Promise<bigint>;
  // close releases backend resources (Redis connections) at
  // composition cleanup. Optional so test fakes and wrappers that
  // own nothing need not implement it; the real local and Redis
  // caches do. Not a Go surface: Go's process exit owns this.
  close?: () => Promise<void>;
}

// normalizeTtlSeconds is the Go int conversion at the Cache boundary: a
// fractional ttl truncates toward zero instead of reaching BigInt() (which
// throws RangeError on non-integers) or a Redis EXPIRE argument, and a
// non-finite ttl is a caller bug reported as PortError, never RangeError.
export function normalizeTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds)) {
    throw new PortError(`cache: ttl ${ttlSeconds} is not a finite number of seconds`);
  }
  return Math.trunc(ttlSeconds);
}

export type CacheType = string;

export const localCacheType: CacheType = "local";
export const redisCacheType: CacheType = "redis";
export const redisSentinelCacheType: CacheType = "redis-sentinel";

export const defaultPrefix = "expoopenota";

// withPrefix scopes every key to the deployment (CACHE_KEY_PREFIX). It must
// NOT embed the release version: locks, rate-limit counters and active-user
// sets have to survive deploys and coordinate across mixed-version replicas.
// Serialized payloads get their release-scoping from their key builders.
export function withPrefix(key: string): string {
  let prefix = getEnv("CACHE_KEY_PREFIX");
  if (prefix === "") {
    prefix = defaultPrefix;
  }
  return prefix + ":" + key;
}

// key joins segments with ":" after escaping any "%" and ":" they contain,
// so a segment holding the separator (a branch named "x:1", an
// "exposdk:52.0.0" runtime version) can never collide two different keys
// onto one.
export function key(...segments: string[]): string {
  const escaped = new Array<string>(segments.length);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i].replaceAll("%", "%25");
    escaped[i] = segment.replaceAll(":", "%3A");
  }
  return escaped.join(":");
}

export function resolveCacheType(): CacheType {
  const cacheType = getEnv("CACHE_MODE");
  switch (cacheType) {
    case "redis":
      return redisCacheType;
    case "redis-sentinel":
      return redisSentinelCacheType;
    default:
      return localCacheType;
  }
}

export function parseSentinelAddrs(addrs: string): string[] {
  const parts = addrs.split(",");
  const sentinelAddrs: string[] = [];
  for (const part of parts) {
    const addr = trimSpace(part);
    if (addr !== "") {
      sentinelAddrs.push(addr);
    }
  }
  return sentinelAddrs;
}

// CacheDeps is the composition-root seam: the clock and build version the
// local cache needs, the print/log sinks, and the Redis wire client factory
// (redisWire.ts with a platform adapter where supported). version is
// required: Go reads internal/version.Version, whose zero-build value is
// "development", and defaulting to it here would silently enable the
// development-only local clear() in a production build that forgot to
// inject its version.
export interface CacheDeps extends RedisCacheDeps {
  clock?: Clock;
  version: string;
  redisClientFactory?: RedisClientFactory;
}

let cacheDeps: CacheDeps | null = null;
let cacheInstance: Cache | null = null;
let cacheOnce: Promise<Cache | null> | null = null;
let cacheOnceFailed = false;

// initCache records the composition root's dependencies. It must run before
// the first getCache call; later calls replace the deps but do not rebuild
// an already-constructed cache, matching Go's sync.Once.
export function initCache(deps: CacheDeps): void {
  cacheDeps = deps;
}

// resetCacheForTest clears the singleton, its once state, and the recorded
// dependencies, returning the module to its pre-init state so a test can
// construct a fresh cache through the full init sequence.
export function resetCacheForTest(): void {
  cacheDeps = null;
  cacheInstance = null;
  cacheOnce = null;
  cacheOnceFailed = false;
}

async function constructCache(): Promise<Cache> {
  // getCache refuses before initCache, so deps are present here.
  const deps = cacheDeps as CacheDeps;
  const cacheType = resolveCacheType();
  switch (cacheType) {
    case localCacheType:
      return newLocalCache({
        clock: deps.clock,
        version: deps.version,
        print: deps.print,
      });
    case redisCacheType: {
      const factory = requireRedisFactory(cacheType);
      const host = getEnv("REDIS_HOST");
      const password = getEnv("REDIS_PASSWORD");
      const port = getEnv("REDIS_PORT");
      const useTls = getEnv("REDIS_USE_TLS") === "true";
      const username = getEnv("REDIS_USERNAME");
      const caCertB64 = getEnv("REDIS_CA_CERT_B64");
      return newRedisCache(host, password, port, useTls, username, caCertB64, factory, deps);
    }
    case redisSentinelCacheType: {
      const sentinelAddrsStr = getEnv("REDIS_SENTINEL_ADDRS");
      const sentinelAddrs = parseSentinelAddrs(sentinelAddrsStr);
      if (sentinelAddrs.length === 0) {
        throw new PortError("REDIS_SENTINEL_ADDRS must contain at least one Sentinel address");
      }
      const factory = requireRedisFactory(cacheType);
      let masterName = getEnv("REDIS_SENTINEL_MASTER_NAME");
      if (masterName === "") {
        masterName = "mymaster";
      }
      const password = getEnv("REDIS_PASSWORD");
      const sentinelPassword = getEnv("REDIS_SENTINEL_PASSWORD");
      const useTls = getEnv("REDIS_USE_TLS") === "true";
      const username = getEnv("REDIS_USERNAME");
      const caCertB64 = getEnv("REDIS_CA_CERT_B64");
      return newRedisSentinelCache(
        sentinelAddrs,
        masterName,
        password,
        sentinelPassword,
        useTls,
        username,
        caCertB64,
        factory,
        deps,
      );
    }
    default:
      throw new PortError("Unknown cache type");
  }
}

// requireRedisFactory refuses redis modes on a runtime with no wire client
// wired in. It never falls back to local: a silent fallback turns a
// shared-state deployment into per-instance state (D-18).
function requireRedisFactory(cacheType: CacheType): RedisClientFactory {
  const factory = (cacheDeps as CacheDeps).redisClientFactory;
  if (factory === undefined) {
    throw new PortError(
      `CACHE_MODE=${cacheType} requires a Redis client, but none is available on this runtime`,
    );
  }
  return factory;
}

// getCache constructs the process cache once. Go's sync.Once semantics are
// preserved (PORTING.md section 6): if construction fails, the first caller
// gets the throw, concurrent and later callers resolve with the instance as
// left (null), and construction never re-runs.
//
// One deliberate divergence from Go, where GetCache needs no injection:
// a call before initCache (or before config init, which CACHE_MODE reads)
// is rejected WITHOUT consuming the once. Consuming it would fix a null
// cache for the life of the process because one early caller raced the
// composition root; rejecting leaves construction available to the first
// properly-initialized caller. Once construction has run, the Go
// semantics above apply unchanged.
export function getCache(): Promise<Cache | null> {
  if (cacheOnce === null && cacheDeps === null) {
    return Promise.reject(
      new PortError(
        "cache: getCache called before initCache; the composition root must inject " +
          "cache dependencies first (the once is not consumed)",
      ),
    );
  }
  if (cacheOnce === null && !isConfigInitialized()) {
    return Promise.reject(
      new PortError(
        "cache: getCache called before initConfigDefaults; CACHE_MODE cannot be " +
          "resolved yet (the once is not consumed)",
      ),
    );
  }
  if (cacheOnce === null) {
    cacheOnce = constructCache().then(
      (instance) => {
        cacheInstance = instance;
        return instance;
      },
      (err: unknown) => {
        cacheOnceFailed = true;
        throw err;
      },
    );
    return cacheOnce;
  }
  if (cacheOnceFailed) {
    return Promise.resolve(cacheInstance);
  }
  // Concurrent caller while construction is in flight, or after success:
  // share the outcome, but a failure is not replayed to this caller.
  return cacheOnce.then(
    (instance) => instance,
    () => cacheInstance,
  );
}
