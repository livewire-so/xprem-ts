// Port of internal/services/update_service.go.

import { getCache } from "../cache/cache.ts";
import { jsonQuote, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import type { ImportUpdateParams } from "../repository/update_postgres.ts";
import { inBucket, updateSalt } from "../rollout/bucketing.ts";
import {
  Update,
  UpdateWithRollout,
  type Platform,
  type PublishGroupMember,
  type PublishGroupsPage,
  type UpdateAssetMapping,
  type UpdateDetails,
  type UpdateFeedItem,
  type UpdateFeedQuery,
  type UpdateStoredMetadata,
  type UpdateType,
  type UpdatesPage,
} from "../types/types.ts";
import {
  decodeUpdateWithRollout,
  marshalUpdateManifest,
  marshalUpdateWithRollout,
} from "../types/types.marshal.ts";
import {
  composeUpdateManifest,
  computeLastUpdateCacheKey,
  computeManifestResponseCacheKey,
  getMetadata,
  immutableCacheTTLSeconds,
} from "../update/updates.ts";
import { name as validationName } from "../validation/validation.ts";
import { wrapError } from "./branch_service.ts";
import {
  extractRawJsonField,
  lastUpdateEnvelopeCacheTtlSeconds,
  lastUpdateGenerationCacheKey,
  resolveCache,
} from "./protocol_cache.ts";
import {
  detachedWithTimeout,
  type ServiceContext,
} from "./request_context.ts";

export interface UpdateRepository {
  markUpdateAsChecked(ctx: AbortSignal, update: Update): Promise<void>;
  getUpdateDetails(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<UpdateDetails>;
  getUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update | null>;
  // getCheckedUpdate is getUpdate restricted to complete updates:
  // null unless the row exists and has been checked.
  getCheckedUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update | null>;
  getLatestUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<Update | null>;
  getLatestUpdateWithRollout(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<UpdateWithRollout | null>;
  getUpdateByUUID(
    ctx: AbortSignal,
    appId: string,
    updateUuid: string,
  ): Promise<Update | null>;
  hasActiveRolloutUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<boolean>;
  getUpdateType(ctx: AbortSignal, update: Update): Promise<UpdateType>;
  isUpdateValid(ctx: AbortSignal, update: Update): Promise<boolean>;
  // publishGroup, when non-null, is the UUID shared by every
  // per-platform update row of one eoas run. Null leaves the rows
  // ungrouped; the bucket repository ignores it entirely.
  createUpdate(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
    publishGroup: string | null,
  ): Promise<Update | null>;
  createUpdateWithRollout(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
    rolloutPercentage: bigint,
    publishGroup: string | null,
  ): Promise<Update | null>;
  createRollback(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
  ): Promise<Update | null>;
  // importUpdate copies one externally-published update row; false
  // means the row already existed. Control-plane only.
  importUpdate(ctx: AbortSignal, params: ImportUpdateParams): Promise<boolean>;
  updateExists(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    updateId: bigint,
  ): Promise<boolean>;
  getUpdatesByPublishGroup(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    publishGroup: string,
  ): Promise<PublishGroupMember[] | null>;
  getPublishGroupsPage(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    cursor: bigint | null,
    limit: bigint,
  ): Promise<PublishGroupsPage>;
  getUpdatesByRunTimeVersionAndBranchName(
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: bigint,
  ): Promise<UpdatesPage>;
  getUpdateFeed(
    ctx: AbortSignal,
    appId: string,
    query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[] | null>;
  retrieveUpdateStoredMetadata(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateStoredMetadata | null>;
  storeUpdateUuidInMetadata(
    ctx: AbortSignal,
    update: Update,
    updateUuid: string,
  ): Promise<void>;
  // getUpdateAssetMapping answers null for an update published
  // before the mapping existed; callers fall back to the
  // update-folder layout.
  getUpdateAssetMapping(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateAssetMapping | null>;
  storeUpdateAssetMapping(
    ctx: AbortSignal,
    update: Update,
    mapping: UpdateAssetMapping | null,
  ): Promise<void>;
  // Control-plane only: the bucket repository answers null, and
  // refuses to store.
  getUpdateSourcemapHash(
    ctx: AbortSignal,
    update: Update,
  ): Promise<string | null>;
  storeUpdateSourcemapHash(
    ctx: AbortSignal,
    update: Update,
    hash: string,
  ): Promise<void>;
}

export class UpdateService {
  updateRepoInternal: UpdateRepository;
  // manifestFlightInternal collapses concurrent composes of one
  // manifest entry: right after a publish, every poll misses the
  // cache at once.
  manifestFlightInternal: Map<string, Promise<ManifestResponseEntry>> = new Map();

  constructor(updateRepo: UpdateRepository) {
    this.updateRepoInternal = updateRepo;
  }

  // getLatestUpdateEnvelope is the cached read underneath
  // getLatestUpdate and getLatestUpdateForClient: the flat
  // UpdateWithRollout envelope stored under the lastUpdate cache
  // key. A null envelope (no checked update yet) is deliberately
  // never cached.
  async getLatestUpdateEnvelope(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<UpdateWithRollout | null> {
    const cache = await resolveCache();
    // Read before the repository, never after: see forgetLastUpdate.
    let generation = "";
    if (cache !== null) {
      try {
        generation = await cache.get(
          lastUpdateGenerationCacheKey(appId, branchName, runtimeVersion, platform),
        );
      } catch {
        generation = "";
      }
    }
    const cacheKey = computeLastUpdateCacheKey(
      appId,
      branchName,
      runtimeVersion,
      platform,
      generation,
    );
    if (cache !== null) {
      try {
        const raw = await cache.get(cacheKey);
        if (raw !== "") {
          return decodeUpdateWithRollout(utf8Bytes(raw));
        }
      } catch {
        // Miss.
      }
    }
    let latestEnvelope: UpdateWithRollout | null;
    try {
      latestEnvelope = await this.updateRepoInternal.getLatestUpdateWithRollout(
        ctx.signal,
        appId,
        branchName,
        runtimeVersion,
        platform,
      );
    } catch (err) {
      throw wrapError("failed to retrieve latest update from store", err);
    }
    if (latestEnvelope === null) {
      return null;
    }
    if (cache !== null) {
      try {
        await cache.set(
          cacheKey,
          marshalUpdateWithRollout(latestEnvelope),
          lastUpdateEnvelopeCacheTtlSeconds,
        );
      } catch {
        // Go discards the Set error.
      }
    }
    return latestEnvelope;
  }

  // cachedManifestResponse is the single owner of the
  // composed-manifest cache; the request path and the publish
  // prewarm both go through it. Composing is what costs the
  // repository reads, so a warm poll never pays one.
  async cachedManifestResponse(
    ctx: ServiceContext,
    update: Update,
    platform: Platform,
  ): Promise<ManifestResponseEntry> {
    const cacheKey = computeManifestResponseCacheKey(
      update.appId,
      update.branch,
      update.runtimeVersion,
      update.updateId,
      platform,
    );
    const cached = await readManifestEntry(cacheKey);
    if (cached !== null) {
      return cached;
    }
    const inFlight = this.manifestFlightInternal.get(cacheKey);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const compose = (async (): Promise<ManifestResponseEntry> => {
      // Shared by every waiting request: one caller leaving must not
      // fail the others (WithoutCancel plus its own timeout).
      const [composeCtx, cancel] = detachedWithTimeout(ctx, manifestComposeTimeoutMs);
      try {
        const stored = await readManifestEntry(cacheKey);
        if (stored !== null) {
          return stored;
        }
        const metadata = await getMetadata(composeCtx.signal, update);
        const storedMetadata =
          await this.updateRepoInternal.retrieveUpdateStoredMetadata(
            composeCtx.signal,
            update,
          );
        const mapping = await this.updateRepoInternal.getUpdateAssetMapping(
          composeCtx.signal,
          update,
        );
        const manifest = await composeUpdateManifest(
          composeCtx.signal,
          metadata,
          update,
          storedMetadata as UpdateStoredMetadata,
          mapping,
          platform,
        );
        // The exact bytes the response body carries; signing signs
        // these bytes, never a re-serialization.
        const manifestJson = marshalUpdateManifest(manifest);
        const entry = new ManifestResponseEntry({
          manifestJson: utf8Bytes(manifestJson),
          updateUuid: manifest.id,
        });
        const cache = await resolveCache();
        if (cache !== null) {
          try {
            await cache.set(
              cacheKey,
              marshalManifestResponseEntry(entry),
              immutableCacheTTLSeconds,
            );
          } catch {
            // Go discards the Set error.
          }
        }
        return entry;
      } finally {
        cancel();
      }
    })();
    this.manifestFlightInternal.set(cacheKey, compose);
    try {
      return await compose;
    } finally {
      if (this.manifestFlightInternal.get(cacheKey) === compose) {
        this.manifestFlightInternal.delete(cacheKey);
      }
    }
  }

  async getUpdateAssetMapping(
    ctx: ServiceContext,
    update: Update,
  ): Promise<UpdateAssetMapping | null> {
    return this.updateRepoInternal.getUpdateAssetMapping(ctx.signal, update);
  }

  async retrieveUpdateStoredMetadata(
    ctx: ServiceContext,
    update: Update,
  ): Promise<UpdateStoredMetadata | null> {
    return this.updateRepoInternal.retrieveUpdateStoredMetadata(ctx.signal, update);
  }

  async getLatestUpdate(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<Update | null> {
    const envelope = await this.getLatestUpdateEnvelope(
      ctx,
      appId,
      branchName,
      runtimeVersion,
      platform,
    );
    if (envelope === null) {
      return null;
    }
    return envelopeAsUpdate(envelope);
  }

  // getLatestUpdateForClient resolves the update a specific device
  // should receive from a branch, applying the per-update rollout
  // decision tree: no rollout or in-bucket => latest update;
  // out-of-bucket => the control update (null control =>
  // noUpdateAvailable). The control substitution happens here,
  // before any response composition.
  async getLatestUpdateForClient(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    clientId: string,
  ): Promise<ClientUpdateResolution> {
    const envelope = await this.getLatestUpdateEnvelope(
      ctx,
      appId,
      branchName,
      runtimeVersion,
      platform,
    );
    if (envelope === null) {
      return new ClientUpdateResolution();
    }
    if (envelope.rolloutPercentage === null) {
      return new ClientUpdateResolution({
        update: envelopeAsUpdate(envelope),
        branchHasUpdate: true,
      });
    }
    const salt = updateSalt(appId, branchName, runtimeVersion, envelope.updateId);
    if (inBucket(clientId, salt, Number(envelope.rolloutPercentage))) {
      return new ClientUpdateResolution({
        update: envelopeAsUpdate(envelope),
        branchHasUpdate: true,
      });
    }
    return new ClientUpdateResolution({
      update: envelope.control,
      branchHasUpdate: true,
    });
  }

  async getUpdateDetails(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<UpdateDetails> {
    validationName("branchName", branchName);
    validationName("runtimeVersion", runtimeVersion);
    validationName("updateId", updateId);
    return this.updateRepoInternal.getUpdateDetails(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
      updateId,
    );
  }

  async getUpdatesByRunTimeVersionAndBranchName(
    ctx: ServiceContext,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: number,
  ): Promise<UpdatesPage> {
    validationName("branchName", branchName);
    validationName("runtimeVersion", runtimeVersion);
    return this.updateRepoInternal.getUpdatesByRunTimeVersionAndBranchName(
      ctx.signal,
      appId,
      runtimeVersion,
      branchName,
      cursor,
      BigInt(limit),
    );
  }

  async getPublishGroupsPage(
    ctx: ServiceContext,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: number,
  ): Promise<PublishGroupsPage> {
    validationName("branchName", branchName);
    validationName("runtimeVersion", runtimeVersion);
    return this.updateRepoInternal.getPublishGroupsPage(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
      cursor,
      BigInt(limit),
    );
  }

  async getUpdateFeed(
    ctx: ServiceContext,
    appId: string,
    query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[]> {
    return (await this.updateRepoInternal.getUpdateFeed(ctx.signal, appId, query)) ?? [];
  }
}

export function newUpdateService(updateRepo: UpdateRepository): UpdateService {
  return new UpdateService(updateRepo);
}

// envelopeAsUpdate is Go's &envelope.Update: the embedded update
// value, without the rollout fields.
export function envelopeAsUpdate(envelope: UpdateWithRollout): Update {
  return new Update({
    appId: envelope.appId,
    branch: envelope.branch,
    runtimeVersion: envelope.runtimeVersion,
    updateId: envelope.updateId,
    createdAt: envelope.createdAt,
    updateUUID: envelope.updateUUID,
  });
}

// manifestComposeTimeoutMs bounds a compose that no longer follows
// any caller.
export const manifestComposeTimeoutMs = 30_000;

// ManifestResponseEntry is the poll-ready form of a composed
// manifest: the exact bytes the response body carries, and the
// update's UUID for the same-version short-circuit.
export class ManifestResponseEntry {
  manifestJson: Uint8Array = new Uint8Array(0);
  updateUuid = "";

  constructor(init?: Partial<ManifestResponseEntry>) {
    Object.assign(this, init);
  }
}

// marshalManifestResponseEntry is the cache payload: manifestJson is
// a json.RawMessage in Go, embedded verbatim.
export function marshalManifestResponseEntry(
  entry: ManifestResponseEntry,
): string {
  const manifest = new TextDecoder().decode(entry.manifestJson);
  return (
    '{"manifestJson":' + manifest + ',"updateUuid":' + jsonQuote(entry.updateUuid) + "}"
  );
}

async function readManifestEntry(
  cacheKey: string,
): Promise<ManifestResponseEntry | null> {
  let cache;
  try {
    cache = await getCache();
  } catch {
    return null;
  }
  if (cache === null) {
    return null;
  }
  let raw: string;
  try {
    raw = await cache.get(cacheKey);
  } catch {
    return null;
  }
  if (raw === "") {
    return null;
  }
  // Slice both fields out of the raw payload: the manifest bytes
  // are signed as served, so they must be the exact stored bytes,
  // never a re-serialization, and a marker search would break on a
  // manifest string containing the marker text or a reordered
  // payload. A payload that is not an object carrying a manifest
  // object and a string updateUuid is a miss.
  const manifestJson = extractRawJsonField(raw, "manifestJson");
  const updateUuidField = extractRawJsonField(raw, "updateUuid");
  if (
    manifestJson === null ||
    !manifestJson.startsWith("{") ||
    updateUuidField === null
  ) {
    return null;
  }
  let updateUuid: unknown;
  try {
    updateUuid = jsonUnmarshal(utf8Bytes(updateUuidField));
  } catch {
    return null;
  }
  if (typeof updateUuid !== "string") {
    return null;
  }
  return new ManifestResponseEntry({
    manifestJson: utf8Bytes(manifestJson),
    updateUuid,
  });
}

// ClientUpdateResolution is the per-device answer of
// getLatestUpdateForClient. branchHasUpdate distinguishes "this
// branch has nothing for the runtime version" (callers may fall back
// to another branch) from "this branch resolved for the device" with
// a possibly null update (out-of-bucket with no control =>
// noUpdateAvailable, no fallback).
export class ClientUpdateResolution {
  update: Update | null = null;
  branchHasUpdate = false;

  constructor(init?: Partial<ClientUpdateResolution>) {
    Object.assign(this, init);
  }
}
