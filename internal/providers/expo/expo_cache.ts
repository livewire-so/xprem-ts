// Port of internal/providers/expo/expo_cache.go.
//
// The expo-provider cache namespace: Expo API lookups only this package
// reads. Tokens and session secrets are hashed into the keys, never stored.
//
// Composition: version defaults to internal/version and cache to
// internal/cache getCache() (resolved lazily per operation, wrapped in
// SerializingCache), as Go reads both as package state. initExpoProvider
// overrides either (tests, composition root); an explicit null cache
// disables caching. Until the composition root initializes the cache,
// operations read as misses and writes drop — Go's cache-miss behavior,
// never a fabricated hit.

import { getCache, type Cache } from "../../cache/cache.ts";
import { version as buildVersion } from "../../version/version.ts";
import type { Auth } from "../../types/types.ts";

export type { Auth };
import { sha256HexOfString } from "../../gostd/crypto_sha256.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { PortError } from "../../types/errors.ts";

// FetchLike is the outbound-HTTP seam (PORTING.md section 11): the global
// fetch by default, a fixture in tests. Callers pass redirect:"manual"
// and follow redirects themselves with Go http.Client semantics (see
// followRedirects in expo.ts), so sensitive headers never ride a
// cross-host redirect the way fetch defaults would let expo-session.
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: "manual" | "follow" | "error";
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
  // Bound on one GraphQL request (stage-10 audit A-3). Absent:
  // defaultGraphQLTimeoutMs. A non-positive or non-finite value
  // refuses at init rather than silently unbounding the lookup.
  graphQLTimeoutMs?: number;
}

// defaultGraphQLTimeoutMs bounds every Expo GraphQL request.
// Go sets no deadline, so a hung api.expo.dev hung stateless
// dashboard reads with it (stage7-gates finding 2: branches
// unanswered past 12s). Five seconds is far past a healthy
// GraphQL round-trip and short enough that a dashboard read
// fails closed -- cached fallback or an explicit error --
// instead of hanging. Recorded divergence in
// docs/porting/compatibility.md.
export const defaultGraphQLTimeoutMs = 5000;

export interface ResolvedExpoProviderDeps {
  version: string;
  cache: Cache | null;
  fetch: FetchLike;
  clock: Clock;
  logPrintf: (message: string) => void;
  getAccessToken: ((appId: string) => string) | null;
  graphQLTimeoutMs: number;
}

let initialized = false;

export function expoProviderInitialized(): boolean {
  return initialized;
}

let deps: ResolvedExpoProviderDeps = {
  version: buildVersion,
  // Constructed lazily on first expoProviderDeps() call: the cache
  // classes are declared below.
  cache: null,
  fetch: (input, init) => fetch(input, init),
  clock: systemClock,
  logPrintf: (message) => console.error(message),
  getAccessToken: null,
  graphQLTimeoutMs: defaultGraphQLTimeoutMs,
};

// initExpoProvider is the composition-root seam; call once at startup
// (tests may call again to swap fixtures).
export function initExpoProvider(next: ExpoProviderDeps): void {
  if (
    next.graphQLTimeoutMs !== undefined &&
    (!Number.isFinite(next.graphQLTimeoutMs) || next.graphQLTimeoutMs <= 0)
  ) {
    throw new PortError(
      "expo provider: graphQLTimeoutMs must be a positive finite number",
    );
  }
  initialized = true;
  deps = {
    version: next.version ?? buildVersion,
    // Wrap the cache so this provider's reads/writes/deletes for one
    // key run in issue order (see SerializingCache). Absent an
    // override, the home cache resolves lazily; explicit null
    // disables caching.
    cache:
      next.cache === null
        ? null
        : new SerializingCache(next.cache ?? new LazyHomeCache()),
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    clock: next.clock ?? systemClock,
    logPrintf: next.logPrintf ?? ((message) => console.error(message)),
    getAccessToken: next.getAccessToken ?? null,
    graphQLTimeoutMs: next.graphQLTimeoutMs ?? defaultGraphQLTimeoutMs,
  };
}

export function expoProviderDeps(): ResolvedExpoProviderDeps {
  if (!initialized && deps.cache === null) {
    deps = { ...deps, cache: new SerializingCache(new LazyHomeCache()) };
  }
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
// Permanent async-ordering adapter: internal/cache has no ordered
// per-key operations, and this provider's fire-and-forget
// invalidations depend on issue order.
// LazyHomeCache delegates to internal/cache getCache() per operation
// (Go reads the package-level cache each call, so a cache initialized
// after provider init is picked up). An uninitialized or null home
// cache reads as a miss and drops writes: lookups still work, nothing
// is memoized, and no hit is ever fabricated.
class LazyHomeCache implements Cache {
  async #home(): Promise<Cache | null> {
    try {
      return await getCache();
    } catch {
      return null;
    }
  }
  async get(key: string): Promise<string> {
    return (await this.#home())?.get(key) ?? "";
  }
  async set(key: string, value: string, ttl: number | null): Promise<void> {
    await (await this.#home())?.set(key, value, ttl);
  }
  async delete(key: string): Promise<void> {
    await (await this.#home())?.delete(key);
  }
  async clear(): Promise<void> {
    await (await this.#home())?.clear();
  }
  async tryLock(key: string, ttl: number): Promise<boolean> {
    return (await this.#home())?.tryLock(key, ttl) ?? false;
  }
  async sadd(key: string, members: string[], ttl: number | null): Promise<void> {
    await (await this.#home())?.sadd(key, members, ttl);
  }
  async scard(key: string): Promise<bigint> {
    return (await this.#home())?.scard(key) ?? 0n;
  }
  async incr(key: string, ttl: number): Promise<bigint> {
    return (await this.#home())?.incr(key, ttl) ?? 0n;
  }
}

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
