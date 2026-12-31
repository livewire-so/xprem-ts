// Port of internal/providers/expo/expo_cache.go.
//
// The expo-provider cache namespace: Expo API lookups only this package
// reads. Tokens and session secrets are hashed into the keys, never stored.
//
// Seam: Go reads internal/cache.GetCache() and internal/version.Version as
// package state. Neither is importable yet in this base (cache.GetCache is
// async and needs composition-root init; version.ts is another shard), so
// the composition root injects both through initExpoProvider below, which
// also carries the fetch/clock/logger seams the rest of the package uses
// (expo.ts, history.ts, import.ts). Until init runs, the defaults are the
// Go zero-build version and no cache (every lookup goes to the network,
// which is Go's behavior on a cache miss); fetch defaults to the global
// fetch and the clock to systemClock.
// TODO(port): replace the injected version/cache with the ported
// internal/version and internal/cache.GetCache() once those shards land
// (stage-5 integration). Until then the composition root MUST call
// initExpoProvider with the real version and cache: without it the
// defaults below are the Go zero-build version ("development") and no
// cache, so lookups still work but nothing is memoized and
// invalidations have nothing to drop. That is a composition bug, not a
// supported mode; expoProviderInitialized lets the root assert it.

import type { Cache } from "../../cache/cache.ts";
import { sha256HexOfString } from "../../gostd/crypto_sha256.ts";
import { systemClock, type Clock } from "../../types/clock.ts";

// Auth mirrors internal/types.Auth (types.ts is another shard; the field
// shape is the contract other shards code against). A null field is Go's
// nil *string, distinct from a pointer to "".
export interface Auth {
  token: string | null;
  sessionSecret: string | null;
}

// FetchLike is the outbound-HTTP seam (PORTING.md section 11): the global
// fetch by default, a fixture in tests. Redirects follow fetch defaults
// (follow, up to 20); Go's http.Client follows up to 10 with method
// rewriting — recorded divergence, see expo.ts makeGraphQLRequest.
// TODO(port): redirect header handling — fetch strips Authorization on
// a cross-origin redirect but custom headers (expo-session) may ride
// along, where Go's client drops sensitive headers outside the
// original domain tree; record/verify against the runtime fetch
// before relying on redirects from api.expo.dev
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<Response>;

export interface ExpoProviderDeps {
  // internal/version.Version; Go's zero-build value is "development".
  version?: string;
  // internal/cache.GetCache() result; null disables caching.
  cache?: Cache | null;
  fetch?: FetchLike;
  clock?: Clock;
  // log.Printf sink for the package's log lines (message only; the entry
  // point owns the Go log prefix/redaction wrapper, PORTING.md section 14).
  logPrintf?: (message: string) => void;
  // config.GetAppConfig(appId).AccessToken override for tests/composition;
  // default reads config/apps.ts.
  getAccessToken?: (appId: string) => string;
}

export interface ResolvedExpoProviderDeps {
  version: string;
  cache: Cache | null;
  fetch: FetchLike;
  clock: Clock;
  logPrintf: (message: string) => void;
  getAccessToken: ((appId: string) => string) | null;
}

let initialized = false;

export function expoProviderInitialized(): boolean {
  return initialized;
}

let deps: ResolvedExpoProviderDeps = {
  version: "development",
  cache: null,
  fetch: (input, init) => fetch(input, init),
  clock: systemClock,
  logPrintf: (message) => console.error(message),
  getAccessToken: null,
};

// initExpoProvider is the composition-root seam; call once at startup
// (tests may call again to swap fixtures).
export function initExpoProvider(next: ExpoProviderDeps): void {
  initialized = true;
  deps = {
    version: next.version ?? "development",
    // Wrap the cache so this provider's reads/writes/deletes for one
    // key run in issue order (see SerializingCache).
    cache:
      next.cache === null || next.cache === undefined
        ? null
        : new SerializingCache(next.cache),
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    clock: next.clock ?? systemClock,
    logPrintf: next.logPrintf ?? ((message) => console.error(message)),
    getAccessToken: next.getAccessToken ?? null,
  };
}

export function expoProviderDeps(): ResolvedExpoProviderDeps {
  return deps;
}

// SerializingCache orders this provider's get/set/delete operations
// per key in issue order. Go's cache Delete is synchronous, so an
// invalidation issued before a later fetch can never land after that
// fetch's Set and drop the fresh value; the async Cache interface
// would allow exactly that race when a caller does not await the
// invalidation. Chaining every operation for a key onto the previous
// one restores the Go ordering without requiring callers to await.
// Other Cache methods pass through unserialized (this provider does
// not use them).
// TODO(port): drop this wrapper if internal/cache grows ordered
// per-key operations (stage-5 integration)
class SerializingCache implements Cache {
  #inner: Cache;
  #chains = new Map<string, Promise<unknown>>();

  constructor(inner: Cache) {
    this.#inner = inner;
  }

  #enqueue<T>(key: string, op: () => Promise<T>): Promise<T> {
    const previous = this.#chains.get(key) ?? Promise.resolve();
    const result = previous.then(op, op);
    this.#chains.set(key, result);
    void result.then(
      () => {
        if (this.#chains.get(key) === result) this.#chains.delete(key);
      },
      () => {
        if (this.#chains.get(key) === result) this.#chains.delete(key);
      },
    );
    return result;
  }

  get(key: string): Promise<string> {
    return this.#enqueue(key, () => this.#inner.get(key));
  }

  set(key: string, value: string, ttl: number | null): Promise<void> {
    return this.#enqueue(key, () => this.#inner.set(key, value, ttl));
  }

  delete(key: string): Promise<void> {
    return this.#enqueue(key, () => this.#inner.delete(key));
  }

  clear(): Promise<void> {
    return this.#inner.clear();
  }

  tryLock(key: string, ttl: number): Promise<boolean> {
    return this.#inner.tryLock(key, ttl);
  }

  sadd(key: string, members: string[], ttl: number | null): Promise<void> {
    return this.#inner.sadd(key, members, ttl);
  }

  scard(key: string): Promise<bigint> {
    return this.#inner.scard(key);
  }

  incr(key: string, ttl: number): Promise<bigint> {
    return this.#inner.incr(key, ttl);
  }
}

export const userAccountCacheTTLSeconds = 300;
export const selfUsernameCacheTTLSeconds = 86400;
export const appNameCacheTTLSeconds = 86400;
export const unknownAppNameCacheTTLSeconds = 300;
export const channelMappingCacheTTLSeconds = 60;
export const accountAppsCacheTTLSeconds = 300;
export const projectStructureCacheTTLSeconds = 60;

export function userAccountTokenCacheKey(token: string): string {
  return `expo-provider:user-account:${deps.version}:token:${sha256HexOfString(token)}`;
}

export function userAccountSessionCacheKey(sessionSecret: string): string {
  return `expo-provider:user-account:${deps.version}:session:${sha256HexOfString(sessionSecret)}`;
}

export function selfUsernameCacheKey(token: string): string {
  return `expo-provider:self-username:${deps.version}:${sha256HexOfString(token)}`;
}

// appNameCacheKey embeds the appId, so an empty token cannot collide
// across apps; same-app tokenless lookups share the entry exactly as
// in Go.
export function appNameCacheKey(appId: string, token: string): string {
  return `expo-provider:app-name:${deps.version}:${appId}:${sha256HexOfString(token)}`;
}

export function channelMappingCacheKey(appId: string, channelName: string): string {
  return `expo-provider:channel-mapping:${deps.version}:${appId}:${channelName}`;
}

// invalidateChannelMapping drops this provider's cached mapping; callers
// ask for the behavior, the key format stays private. Go's cache Delete
// is fire-and-forget here (the local implementation cannot fail); the
// async Cache interface makes this return a promise callers may ignore
// — per-key ordering against later provider reads/writes is guaranteed
// by SerializingCache even when they do.
export async function invalidateChannelMapping(
  appId: string,
  channelName: string,
): Promise<void> {
  if (deps.cache !== null) {
    await deps.cache.delete(channelMappingCacheKey(appId, channelName));
  }
}

// credentialFingerprint hashes whichever credential the auth carries; ""
// when it carries none, which disables caching for the call.
export function credentialFingerprint(auth: Auth): string {
  if (auth.token !== null && auth.token !== "") {
    return `token:${sha256HexOfString(auth.token)}`;
  }
  if (auth.sessionSecret !== null && auth.sessionSecret !== "") {
    return `session:${sha256HexOfString(auth.sessionSecret)}`;
  }
  return "";
}

export function accountAppsCacheKey(fingerprint: string): string {
  return `expo-provider:account-apps:${deps.version}:${fingerprint}`;
}

export function projectStructureCacheKey(appId: string, fingerprint: string): string {
  return `expo-provider:project-structure:${deps.version}:${appId}:${fingerprint}`;
}

// invalidateAccountApps drops the cached account listing for this credential.
export async function invalidateAccountApps(auth: Auth): Promise<void> {
  const fingerprint = credentialFingerprint(auth);
  if (fingerprint !== "" && deps.cache !== null) {
    await deps.cache.delete(accountAppsCacheKey(fingerprint));
  }
}

// invalidateProjectStructure drops the cached project structure for this
// credential and project.
export async function invalidateProjectStructure(
  auth: Auth,
  expoAppId: string,
): Promise<void> {
  const fingerprint = credentialFingerprint(auth);
  if (fingerprint !== "" && deps.cache !== null) {
    await deps.cache.delete(projectStructureCacheKey(expoAppId, fingerprint));
  }
}
