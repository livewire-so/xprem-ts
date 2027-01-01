// Port of internal/services/protocol_cache.go.
//
// The read-through caches of the update-delivery hot path: in steady
// state a manifest or asset poll is answered without a single
// repository read. The short TTLs below bound freshness across
// replicas with local caches. Signing-key writes also invalidate the
// app config, see forgetAppConfig. Signatures can live longer: their
// key embeds the signing key fingerprint and the content hash, so a
// stale entry can never be served.
//
// The Go methods on ExpoProtocolService are free functions here taking
// the repositories they read (the class in expo_protocol_service.ts
// delegates), which keeps this module out of the class's import cycle.
// Cache access is async in the port (the Redis implementation does
// I/O); a cache that cannot be constructed reads as a miss and writes
// are dropped, never as a failed poll.

import { AppConfig } from "../../config/apps.ts";
import { decodeAppConfig, marshalAppConfig } from "../../config/apps.marshal.ts";
import { isDbMode } from "../../config/config.ts";
import { getCache, key as cacheKeyJoin, type Cache } from "../cache/cache.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import {
  BranchSurfing,
  ChannelResolution,
  SurfableBranch,
  Update,
  type Platform,
  type UpdateType,
} from "../types/types.ts";
import {
  decodeChannelResolution,
  decodeSurfableBranch,
  decodeUpdate,
  marshalChannelResolution,
  marshalSurfableBranch,
  marshalUpdate,
} from "../types/types.marshal.ts";
import {
  computeLastUpdateCacheKey,
  immutableCacheTTLSeconds,
} from "../update/updates.ts";
import { version } from "../version/version.ts";
import type { AppRepository } from "./app_service.ts";
import type { BranchRepository } from "./branch_service.ts";
import type { ChannelRepository } from "./channel_service.ts";
import {
  logPrintf,
  newUuidString,
  type ServiceContext,
} from "./request_context.ts";
import type { PatchStore } from "./storage.ts";
import type { UpdateRepository } from "./update_service.ts";

export const signatureCacheTtlSeconds = 3600;
export const appConfigCacheTtlSeconds = 10;
// Past appConfigCacheTtlSeconds this TTL only reclaims storage.
export const appConfigGenerationCacheTtlSeconds = 3600;
// 5s keeps a channel remap or rollout promote near-instant for devices.
export const channelMappingCacheTtlSeconds = 5;
// An update's type never changes once published; the TTL only
// reclaims storage.
export const updateTypeCacheTtlSeconds = immutableCacheTTLSeconds;
export const updateByUuidCacheTtlSeconds = immutableCacheTTLSeconds;
export const unknownUpdateByUuidCacheTtlSeconds = 60;
// A patch only disappears with its branch; a missing one is usually
// being computed by the job that the publish just enqueued.
export const patchExistsCacheTtlSeconds = immutableCacheTTLSeconds;
export const missingPatchCacheTtlSeconds = 60;
export const channelBranchSurfingCacheTtlSeconds = 30;
export const surfableBranchesCacheTtlSeconds = 15;
export const lastUpdateEnvelopeCacheTtlSeconds = 60;
// Past lastUpdateEnvelopeCacheTtlSeconds this TTL only reclaims storage.
export const lastUpdateGenerationCacheTtlSeconds = 3600;

export async function resolveCache(): Promise<Cache | null> {
  try {
    return await getCache();
  } catch (err) {
    logPrintf("[cache] unavailable, reading through: %v", err);
    return null;
  }
}

async function cacheGet(cache: Cache | null, key: string): Promise<string> {
  if (cache === null) return "";
  try {
    return await cache.get(key);
  } catch {
    return "";
  }
}

async function cacheSet(
  cache: Cache | null,
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  if (cache === null) return;
  try {
    await cache.set(key, value, ttlSeconds);
  } catch {
    // Go discards the Set error.
  }
}

async function cacheDelete(cache: Cache | null, key: string): Promise<void> {
  if (cache === null) return;
  try {
    await cache.delete(key);
  } catch {
    // Best effort, as in Go.
  }
}

export function appConfigCacheKey(appId: string, generation: string): string {
  return cacheKeyJoin("app-config", version, appId, generation);
}

// Not release-scoped: a signing-key write has to move the readers of
// every replica, whatever version it runs.
export function appConfigGenerationCacheKey(appId: string): string {
  return cacheKeyJoin("app-config-generation", appId);
}

// forgetAppConfig moves the app to a new cache key. Deleting the
// entry is not enough: a refill that read the row before the write
// committed can store it after the delete, and a retired key would
// keep signing for a whole TTL.
export async function forgetAppConfig(appId: string): Promise<void> {
  const cache = await resolveCache();
  await cacheSet(
    cache,
    appConfigGenerationCacheKey(appId),
    newUuidString(),
    appConfigGenerationCacheTtlSeconds,
  );
}

export function lastUpdateGenerationCacheKey(
  appId: string,
  branchName: string,
  runtimeVersion: string,
  platform: Platform,
): string {
  return cacheKeyJoin(
    "lastUpdate-generation",
    appId,
    branchName,
    runtimeVersion,
    platform,
  );
}

// forgetLastUpdate moves the readers to a new cache key, for the same
// reason as forgetAppConfig.
export async function forgetLastUpdate(
  appId: string,
  branchName: string,
  runtimeVersion: string,
  platform: Platform,
): Promise<void> {
  const cache = await resolveCache();
  await cacheSet(
    cache,
    lastUpdateGenerationCacheKey(appId, branchName, runtimeVersion, platform),
    newUuidString(),
    lastUpdateGenerationCacheTtlSeconds,
  );
  // Where readers land when Redis evicts the generation or fails to
  // read it.
  await cacheDelete(
    cache,
    computeLastUpdateCacheKey(appId, branchName, runtimeVersion, platform, ""),
  );
}

export function updateTypeCacheKey(update: Update): string {
  return cacheKeyJoin(
    "update-type",
    version,
    update.appId,
    update.branch,
    update.runtimeVersion,
    update.updateId,
  );
}

export function updateByUuidCacheKey(appId: string, updateUuid: string): string {
  return cacheKeyJoin("update-by-uuid", version, appId, updateUuid);
}

export function patchExistsCacheKey(
  appId: string,
  branch: string,
  targetUpdateUUID: string,
  sourceUpdateUUID: string,
): string {
  return cacheKeyJoin(
    "patch-exists",
    version,
    appId,
    branch,
    targetUpdateUUID,
    sourceUpdateUUID,
  );
}

export function channelMappingCacheKey(appId: string, channelName: string): string {
  return cacheKeyJoin("channel-mapping", version, appId, channelName);
}

export function channelBranchSurfingCacheKey(
  appId: string,
  channelName: string,
): string {
  return cacheKeyJoin("channel-branch-surfing", version, appId, channelName);
}

// Keyed without the channel: the list is per app, runtime version and
// platform, and the channel's pattern filters it afterwards, so
// channels share one entry.
export function surfableBranchesCacheKey(
  appId: string,
  runtimeVersion: string,
  platform: Platform,
): string {
  return cacheKeyJoin("surfable-branches", version, appId, runtimeVersion, platform);
}

export async function cachedSurfableBranches(
  ctx: ServiceContext,
  branchRepo: BranchRepository,
  appId: string,
  runtimeVersion: string,
  platform: Platform,
): Promise<SurfableBranch[]> {
  const cache = await resolveCache();
  const cacheKey = surfableBranchesCacheKey(appId, runtimeVersion, platform);
  const raw = await cacheGet(cache, cacheKey);
  if (raw !== "") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((entry) =>
          decodeSurfableBranch(utf8Bytes(JSON.stringify(entry))),
        );
      }
    } catch {
      // A stale entry that no longer decodes is a miss.
    }
  }
  const branches = await branchRepo.getSurfableBranches(
    ctx.signal,
    appId,
    runtimeVersion,
    platform,
  );
  // An empty answer is cached too: a runtime version with nothing
  // built for it is exactly the request an attacker repeats.
  const payload =
    branches === null
      ? "null"
      : "[" + branches.map((b) => marshalSurfableBranch(b)).join(",") + "]";
  await cacheSet(cache, cacheKey, payload, surfableBranchesCacheTtlSeconds);
  return branches ?? [];
}

export function signatureCacheKey(
  appId: string,
  keyFingerprint: string,
  contentHash: string,
): string {
  return cacheKeyJoin("manifest-signature", version, appId, keyFingerprint, contentHash);
}

// carriesPlaintextSecret reports whether an app config holds material
// that must never reach a shared cache: the Expo access token, or a
// signing key passed in the clear through the environment. Sealed
// keys are encrypted with the master key and secret ids and paths are
// references, not secrets.
export function carriesPlaintextSecret(appConfig: AppConfig): boolean {
  if (appConfig.accessToken !== "" || appConfig.keys.privateB64 !== "") {
    return true;
  }
  // Additional signing keys serialize into the same cached config:
  // a plaintext private key on any of them must keep the whole
  // config out of the shared cache, exactly as the main key does.
  if (appConfig.additionalSigningKeys !== null) {
    for (const key of appConfig.additionalSigningKeys.values()) {
      if (key.keys.privateB64 !== "") {
        return true;
      }
    }
  }
  return false;
}

// cachedAppConfig is the hot-path read of an app: manifest and asset
// requests go through it on every poll. Stateless mode skips the
// cache entirely: the repo read is an in-memory map, and its configs
// carry plaintext secrets that must never reach a shared cache anyway.
export async function cachedAppConfig(
  ctx: ServiceContext,
  appRepo: AppRepository,
  appId: string,
): Promise<AppConfig> {
  if (!isDbMode()) {
    return appRepo.getAppById(ctx.signal, appId);
  }
  const cache = await resolveCache();
  // Read before the repository, never after: see forgetAppConfig.
  const generation = await cacheGet(cache, appConfigGenerationCacheKey(appId));
  const cacheKey = appConfigCacheKey(appId, generation);
  const raw = await cacheGet(cache, cacheKey);
  if (raw !== "") {
    try {
      return decodeAppConfig(utf8Bytes(raw));
    } catch {
      // Miss.
    }
  }
  const appConfig = await appRepo.getAppById(ctx.signal, appId);
  if (carriesPlaintextSecret(appConfig)) {
    return appConfig;
  }
  await cacheSet(
    cache,
    cacheKey,
    marshalAppConfig(appConfig),
    appConfigCacheTtlSeconds,
  );
  return appConfig;
}

export async function cachedUpdateType(
  ctx: ServiceContext,
  updateRepo: UpdateRepository,
  update: Update,
): Promise<UpdateType> {
  const cache = await resolveCache();
  const cacheKey = updateTypeCacheKey(update);
  const cached = await cacheGet(cache, cacheKey);
  if (cached !== "" && /^-?[0-9]+$/.test(cached)) {
    return BigInt(cached);
  }
  const updateType = await updateRepo.getUpdateType(ctx.signal, update);
  await cacheSet(cache, cacheKey, updateType.toString(), updateTypeCacheTtlSeconds);
  return updateType;
}

// CachedUpdate is one UUID lookup; a null update records that the
// UUID is unknown, so devices on the embedded update do not hit the
// repository.
export class CachedUpdate {
  update: Update | null = null;

  constructor(init?: Partial<CachedUpdate>) {
    Object.assign(this, init);
  }
}

// extractRawJsonField returns the raw JSON text of one top-level
// field of a JSON object payload, or null when the payload is not
// an object, the field is absent, or the value does not scan as
// one JSON value. Cache payloads embed int64 fields a JSON.parse
// round-trip would silently round past 2^53, so readers decode the
// raw slice with the bigint-aware marshal decoders instead of
// re-serializing a parsed value. The scan is string- and
// nesting-aware, so braces or the field name inside string values
// cannot truncate or fake the slice.
export function extractRawJsonField(raw: string, field: string): string | null {
  let i = 0;
  const skipSpace = (): void => {
    while (i < raw.length && " \t\n\r".includes(raw[i])) i++;
  };
  // scanString consumes a JSON string starting at raw[i] === '"'
  // and returns its decoded value, or null when unterminated.
  const scanString = (): string | null => {
    const start = i;
    i++;
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
      i++;
    }
    return null;
  };
  // scanValue consumes one JSON value starting at i; false when it
  // does not scan.
  const scanValue = (): boolean => {
    skipSpace();
    if (i >= raw.length) return false;
    const ch = raw[i];
    if (ch === '"') return scanString() !== null;
    if (ch === "{" || ch === "[") {
      let depth = 0;
      while (i < raw.length) {
        const c = raw[i];
        if (c === '"') {
          if (scanString() === null) return false;
          continue;
        }
        if (c === "{" || c === "[") depth++;
        if (c === "}" || c === "]") {
          depth--;
          i++;
          if (depth === 0) return true;
          continue;
        }
        i++;
      }
      return false;
    }
    const start = i;
    while (i < raw.length && !" \t\n\r,}]".includes(raw[i])) i++;
    return i > start;
  };
  skipSpace();
  if (raw[i] !== "{") return null;
  i++;
  skipSpace();
  if (raw[i] === "}") return null;
  for (;;) {
    skipSpace();
    if (raw[i] !== '"') return null;
    const key = scanString();
    if (key === null) return null;
    skipSpace();
    if (raw[i] !== ":") return null;
    i++;
    skipSpace();
    const valueStart = i;
    if (!scanValue()) return null;
    if (key === field) {
      return raw.slice(valueStart, i);
    }
    skipSpace();
    if (raw[i] === ",") {
      i++;
      continue;
    }
    return null;
  }
}

export async function cachedUpdateByUuid(
  ctx: ServiceContext,
  updateRepo: UpdateRepository,
  appId: string,
  updateUuid: string,
): Promise<Update | null> {
  const cache = await resolveCache();
  const cacheKey = updateByUuidCacheKey(appId, updateUuid);
  const raw = await cacheGet(cache, cacheKey);
  if (raw !== "") {
    // Decode the raw slice: a JSON.parse round-trip rounds int64
    // fields (createdAt nanoseconds) past 2^53. A payload that is
    // not an object carrying an update object or explicit null is
    // a miss, never an authoritative "unknown UUID".
    const field = extractRawJsonField(raw, "update");
    if (field === "null") {
      return null;
    }
    if (field !== null && field.startsWith("{")) {
      try {
        return decodeUpdate(utf8Bytes(field));
      } catch {
        // Miss.
      }
    }
  }
  const update = await updateRepo.getUpdateByUUID(ctx.signal, appId, updateUuid);
  const ttl =
    update === null
      ? unknownUpdateByUuidCacheTtlSeconds
      : updateByUuidCacheTtlSeconds;
  const payload =
    '{"update":' + (update === null ? "null" : marshalUpdate(update)) + "}";
  await cacheSet(cache, cacheKey, payload, ttl);
  return update;
}

export async function cachedPatchExists(
  ctx: ServiceContext,
  patchStore: PatchStore,
  appId: string,
  branch: string,
  targetUpdateUUID: string,
  sourceUpdateUUID: string,
): Promise<boolean> {
  const cache = await resolveCache();
  const cacheKey = patchExistsCacheKey(appId, branch, targetUpdateUUID, sourceUpdateUUID);
  const cached = await cacheGet(cache, cacheKey);
  if (cached !== "") {
    return cached === "1";
  }
  const exists = await patchStore.exists(
    ctx.signal,
    appId,
    branch,
    targetUpdateUUID,
    sourceUpdateUUID,
  );
  await cacheSet(
    cache,
    cacheKey,
    exists ? "1" : "0",
    exists ? patchExistsCacheTtlSeconds : missingPatchCacheTtlSeconds,
  );
  return exists;
}

export async function cachedChannelMapping(
  ctx: ServiceContext,
  channelRepo: ChannelRepository,
  appId: string,
  channelName: string,
): Promise<ChannelResolution | null> {
  if (!isDbMode()) {
    // The expo provider keeps its own cached, invalidated-on-remap
    // entry; a second layer here would only delay remaps by its TTL.
    return channelRepo.getChannelBranchMapping(ctx.signal, appId, channelName);
  }
  const cache = await resolveCache();
  const cacheKey = channelMappingCacheKey(appId, channelName);
  const raw = await cacheGet(cache, cacheKey);
  if (raw !== "") {
    try {
      return decodeChannelResolution(utf8Bytes(raw));
    } catch {
      // Miss.
    }
  }
  const mapping = await channelRepo.getChannelBranchMapping(
    ctx.signal,
    appId,
    channelName,
  );
  if (mapping === null) {
    return mapping;
  }
  await cacheSet(
    cache,
    cacheKey,
    marshalChannelResolution(mapping),
    channelMappingCacheTtlSeconds,
  );
  return mapping;
}

// cachedBranchSurfing answers whether the channel lets devices ask
// for another branch. It is on the manifest hot path, so it never
// fails the poll: any error, and stateless mode where the setting
// does not exist, answer false.
export async function cachedBranchSurfing(
  ctx: ServiceContext,
  channelRepo: ChannelRepository,
  appId: string,
  channelName: string,
): Promise<[boolean, string]> {
  if (!isDbMode() || channelName === "") {
    return [false, ""];
  }
  const cache = await resolveCache();
  const cacheKey = channelBranchSurfingCacheKey(appId, channelName);
  // "<0|1>:<pattern>". A value without the separator predates this
  // format, so it falls through to the read below, which rewrites it.
  const cached = await cacheGet(cache, cacheKey);
  if (cached !== "") {
    const separator = cached.indexOf(":");
    if (separator >= 0) {
      return [cached.slice(0, separator) === "1", cached.slice(separator + 1)];
    }
  }
  let surfing: BranchSurfing | null;
  try {
    surfing = await channelRepo.getBranchSurfing(ctx.signal, appId, channelName);
  } catch {
    // Deliberately not cached: an error is not an answer.
    return [false, ""];
  }
  if (surfing === null) {
    // A channel that does not exist is cached exactly like one with
    // surfing off, so response time cannot tell which channels exist.
    await cacheSet(
      cache,
      cacheKey,
      boolCacheValue(false) + ":",
      channelBranchSurfingCacheTtlSeconds,
    );
    return [false, ""];
  }
  await cacheSet(
    cache,
    cacheKey,
    boolCacheValue(surfing.enabled) + ":" + surfing.pattern,
    channelBranchSurfingCacheTtlSeconds,
  );
  return [surfing.enabled, surfing.pattern];
}

// forgetBranchSurfing drops the delivery-path entry a setting write
// stales. Best effort.
export async function forgetBranchSurfing(
  appId: string,
  channelName: string,
): Promise<void> {
  const cache = await resolveCache();
  await cacheDelete(cache, channelBranchSurfingCacheKey(appId, channelName));
}

export async function forgetSurfableBranches(
  appId: string,
  runtimeVersion: string,
  platform: Platform,
): Promise<void> {
  const cache = await resolveCache();
  await cacheDelete(
    cache,
    surfableBranchesCacheKey(appId, runtimeVersion, platform),
  );
}

export function boolCacheValue(value: boolean): string {
  return value ? "1" : "0";
}
