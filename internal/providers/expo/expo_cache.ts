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
// (stage-5 integration)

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
  deps = {
    version: next.version ?? "development",
    cache: next.cache ?? null,
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    clock: next.clock ?? systemClock,
    logPrintf: next.logPrintf ?? ((message) => console.error(message)),
    getAccessToken: next.getAccessToken ?? null,
  };
}

export function expoProviderDeps(): ResolvedExpoProviderDeps {
  return deps;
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

export function appNameCacheKey(appId: string, token: string): string {
  return `expo-provider:app-name:${deps.version}:${appId}:${sha256HexOfString(token)}`;
}

export function channelMappingCacheKey(appId: string, channelName: string): string {
  return `expo-provider:channel-mapping:${deps.version}:${appId}:${channelName}`;
}

// invalidateChannelMapping drops this provider's cached mapping; callers
// ask for the behavior, the key format stays private. Go's cache Delete
// is fire-and-forget here (the local implementation cannot fail); the
// async Cache interface makes this return a promise callers may ignore.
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
