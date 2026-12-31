// Port of internal/services/deployment_service.go.

import {
  actionUpdatePublished,
  actionUpdateRepublished,
  actionUpdateRollback,
  Event,
  type Action,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import {
  FileUploadRequest,
  requestUploadUrlsForFileUpdates,
  UploadFile,
} from "../bucket/bucket.ts";
import {
  errBlobHashMismatch,
  errUploadMissing,
  handleUpload,
  sourcemapKeyHash,
} from "../bucket/upload.ts";
import { convertSHA256HashToUUID } from "../crypto/crypto.ts";
import {
  computeGetBranchesCacheKey,
  computeGetChannelsCacheKey,
  computeGetRuntimeVersionsCacheKey,
} from "../dashboard/dashboard.ts";
import { isUniqueViolation } from "../database/database.ts";
import { sprintf } from "../gostd/fmt.ts";
import { strconvParseInt } from "../gostd/strconv.ts";
import { modeLocal, resolveMode } from "../objectstore/store.ts";
import {
  errPublishBlockedByActiveRollout,
  errRolloutSupersededByNewerUpdate,
  ErrResourceNotFound,
} from "../repository/errors.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import {
  ConfigFile,
  normalUpdate,
  platformAndroid,
  platformIos,
  rollback as rollbackUpdateType,
  ShapedAsset,
  Update,
  UpdateAssetMapping,
  type Platform,
  type UpdateType,
} from "../types/types.ts";
import { assetContentType } from "../update/asset_content_type.ts";
import {
  areUpdatesIdentical,
  convertUpdateTimestampToString,
  errBlobVerificationUnavailable,
  errExpoConfigUnreadable,
  errInvalidExpoConfig,
  generateUpdateTimestamp,
  getMetadata,
  verifyUploadedUpdate,
} from "../update/updates.ts";
import { recordManagementEvent } from "./audit_events.ts";
import { deleteCacheKey, type BranchService } from "./branch_service.ts";
import type { BsDiffService } from "./bsdiff_service.ts";
import { preWarmControlManifest, preWarmManifestCache } from "./prewarm.ts";
import { forgetLastUpdate } from "./protocol_cache.ts";
import {
  backgroundContext,
  logPrintf,
  newUuidString,
  supervisedTask,
  withTimeout,
  withoutCancel,
  type ServiceContext,
} from "./request_context.ts";
import {
  normalizeRolloutPercentage,
  RolloutRequestError,
} from "./rollout_service.ts";
import type { BlobStore, SourcemapStore, UpdateStore } from "./storage.ts";
import type { UpdateRepository, UpdateService } from "./update_service.ts";

export const errInvalidUpdate = new PortError("invalid update", {
  code: "ErrInvalidUpdate",
});
export const errNoChangesDetected = new PortError(
  "no changes detected in the update from the previous one",
  { code: "ErrNoChangesDetected" },
);
export const errInvalidStorageMode = new PortError(
  "the configured storage engine does not support local uploads",
  { code: "ErrInvalidStorageMode" },
);
export const errInvalidToken = new PortError(
  "the provided upload token is invalid or expired",
  { code: "ErrInvalidToken" },
);
export const errTokenAppMismatch = new PortError(
  "upload token does not match the requested application context",
  { code: "ErrTokenAppMismatch" },
);
export const errUploadFailed = new PortError(
  "failed to write upload file stream to destination storage",
  { code: "ErrUploadFailed" },
);
export const errUploadHashMismatch = new PortError(
  "uploaded file does not match its hash",
  { code: "ErrUploadHashMismatch" },
);
// errSourcemapVerificationUnavailable preserves the upload while the
// map store or its metadata cannot be checked. The caller can retry
// finalization.
export const errSourcemapVerificationUnavailable = new PortError(
  "source map verification is temporarily unavailable",
  { code: "ErrSourcemapVerificationUnavailable" },
);
// errActiveRolloutBlocksPublish refuses any publish, republish or
// rollback on a (branch, runtime version) that has an active
// per-update rollout.
export const errActiveRolloutBlocksPublish = new PortError(
  "a progressive rollout is active on this branch and runtime version; finish or revert it from the dashboard first",
  { code: "ErrActiveRolloutBlocksPublish" },
);
// errRolloutSuperseded refuses activation of a rollout update
// superseded by a newer checked update on the same (branch, runtime
// version, platform).
export const errRolloutSuperseded = new PortError(
  "another update was published on this branch while this one was uploading; the rollout was not started, republish to retry",
  { code: "ErrRolloutSuperseded" },
);
// errPublishGroupNotFound refuses a group operation whose target has
// no checked member on this branch and runtime version.
export const errPublishGroupNotFound = new PortError(
  "no published updates found for this publish group on this branch and runtime version",
  { code: "ErrPublishGroupNotFound" },
);
// errLaunchAssetRequired refuses a publish whose file list names no
// bundle, or names several: neither can produce a manifest.
export const errLaunchAssetRequired = new PortError(
  "expected exactly one launch asset in the file list",
  { code: "ErrLaunchAssetRequired" },
);

export class ProcessUpdateParams {
  requestId = "";
  appId = "";
  branchName = "";
  platform: Platform = "";
  runtimeVersion = "";
  updateId = "";

  constructor(init?: Partial<ProcessUpdateParams>) {
    Object.assign(this, init);
  }
}

export class RequestLocalFileUploadParams {
  requestId = "";
  appId = "";
  token = "";
  tokenAppId = "";
  key = "";
  body: ReadableStream<Uint8Array> | null = null;

  constructor(init?: Partial<RequestLocalFileUploadParams>) {
    Object.assign(this, init);
  }
}

// FileRole is what a published file is to the update. Only the launch
// asset and the assets end up in the manifest; the config files are
// stored and served as-is.
export type FileRole = string;
export const fileRoleLaunch: FileRole = "launch";
export const fileRoleAsset: FileRole = "asset";
export const fileRoleConfig: FileRole = "config";

// FileUploadItem is one file of one platform's publish. Key and Ext
// are the manifest data the CLI already computed; the server derives
// contentType and fileExtension from Ext so a single mime table
// decides them. JSON fields: path, hash, key?, ext?, role.
export class FileUploadItem {
  path = "";
  hash = "";
  key = "";
  ext = "";
  role: FileRole = "";

  constructor(init?: Partial<FileUploadItem>) {
    Object.assign(this, init);
  }
}

// SourcemapUploadItem is the launch asset's source map, sent beside
// the file list: only its path and hash matter, it has no place in
// the manifest. JSON fields: path, hash.
export class SourcemapUploadItem {
  path = "";
  hash = "";

  constructor(init?: Partial<SourcemapUploadItem>) {
    Object.assign(this, init);
  }
}

// assetMapping is the manifest half of the file list: the roles the
// CLI stamped on each file are what says which platform's bundle this
// is, so nothing has to be inferred from a file name.
export function assetMapping(files: FileUploadItem[]): UpdateAssetMapping {
  const mapping = new UpdateAssetMapping({ assets: [] });
  let launchAssets = 0;
  for (const file of files) {
    switch (file.role) {
      case fileRoleLaunch:
        mapping.launchAsset = shapeAsset(file, true);
        launchAssets++;
        break;
      case fileRoleAsset:
        (mapping.assets as ShapedAsset[]).push(shapeAsset(file, false));
        break;
      case fileRoleConfig:
        if (mapping.configFiles === null) mapping.configFiles = [];
        mapping.configFiles.push(new ConfigFile({ path: file.path, hash: file.hash }));
        break;
    }
  }
  if (launchAssets !== 1) {
    throw new PortError(sprintf("%s: got %d", errLaunchAssetRequired.message, launchAssets), {
      causes: [errLaunchAssetRequired],
    });
  }
  return mapping;
}

export function shapeAsset(file: FileUploadItem, isLaunchAsset: boolean): ShapedAsset {
  let extension = file.ext;
  if (isLaunchAsset) {
    extension = "bundle";
  }
  return new ShapedAsset({
    hash: file.hash,
    key: file.key,
    fileExtension: "." + extension,
    contentType: assetContentType(file.ext, isLaunchAsset),
  });
}

export class RequestUploadURLParams {
  requestId = "";
  appId = "";
  branchName = "";
  platform: Platform = "";
  commitHash = "";
  runtimeVersion = "";
  // Files is one platform's publish: its launch asset, its assets,
  // and the config files. Never the other platform's.
  files: FileUploadItem[] = [];
  // Sourcemap is the launch asset's source map, when the export has
  // one. Ignored unless the server stores source maps.
  sourcemap: SourcemapUploadItem | null = null;
  message = "";
  // Non-null publishes the update as a progressive rollout served to
  // this share of devices (1-99). A JSON number is accepted at this
  // boundary and normalized to bigint before any write; NaN and
  // fractions are a 400 (see normalizeRolloutPercentage).
  rolloutPercentage: bigint | number | null = null;
  // Non-null groups this update row with the other per-platform rows
  // of the same eoas run. Control-plane only: the bucket repository
  // ignores it.
  publishGroupId: string | null = null;

  constructor(init?: Partial<RequestUploadURLParams>) {
    Object.assign(this, init);
  }
}

export class RequestUploadURLResponse {
  updateId: bigint = 0n;
  uploadRequests: FileUploadRequest[] = [];

  constructor(init?: Partial<RequestUploadURLResponse>) {
    Object.assign(this, init);
  }
}

// SourcemapIndexer schedules the index of an update's source map.
// The enterprise index job plugs in here; null means no indexing.
export interface SourcemapIndexer {
  scheduleIndex(ctx: AbortSignal, update: Update, hash: string): Promise<void>;
}

export class DeploymentService {
  branchServiceInternal: BranchService;
  updateServiceInternal: UpdateService;
  updateRepoInternal: UpdateRepository;
  bsDiffServiceInternal: BsDiffService | null;
  blobStoreInternal: BlobStore;
  updateStoreInternal: UpdateStore;
  // sourcemapStore is null unless UPLOAD_SOURCEMAPS is on.
  sourcemapStoreInternal: SourcemapStore | null = null;
  // sourcemapIndexer is null unless the enterprise index job is wired.
  sourcemapIndexerInternal: SourcemapIndexer | null = null;
  // onAuditEvent is null in community edition, where publishes,
  // rollbacks and republishes leave no events.
  onAuditEventInternal: RecordFunc | null = null;

  constructor(
    branchService: BranchService,
    updateService: UpdateService,
    updateRepo: UpdateRepository,
    blobStore: BlobStore,
    updateStore: UpdateStore,
    bsDiffService: BsDiffService | null,
  ) {
    this.branchServiceInternal = branchService;
    this.updateServiceInternal = updateService;
    this.updateRepoInternal = updateRepo;
    this.bsDiffServiceInternal = bsDiffService;
    this.blobStoreInternal = blobStore;
    this.updateStoreInternal = updateStore;
  }

  // setSourcemapStore turns on source map uploads.
  setSourcemapStore(store: SourcemapStore | null): void {
    this.sourcemapStoreInternal = store;
  }

  // setSourcemapIndexer plugs the index job seam.
  setSourcemapIndexer(indexer: SourcemapIndexer | null): void {
    this.sourcemapIndexerInternal = indexer;
  }

  // setOnAuditEvent plugs the audit emission seam. Null-safe.
  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  // recordDeliveryEvent reports one delivery action on an update
  // that just went live.
  recordDeliveryEvent(
    ctx: ServiceContext,
    action: Action,
    update: Update,
    metadata: Map<string, unknown> | null,
  ): void {
    if (this.onAuditEventInternal === null) {
      return;
    }
    const meta = metadata ?? new Map<string, unknown>();
    meta.set("branch", update.branch);
    meta.set("runtime_version", update.runtimeVersion);
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action,
        targetType: "update",
        targetId: update.updateId,
        targetDisplay: update.updateId,
        appId: update.appId,
        metadata: meta,
      }),
    );
  }

  // processUploadedUpdate verifies and publishes an uploaded update,
  // and returns its manifest id (the value expo-updates exposes as
  // Updates.updateId).
  async processUploadedUpdate(
    ctx: ServiceContext,
    params: ProcessUpdateParams,
  ): Promise<string> {
    // Once started, publishing runs to the end even if the CLI
    // disconnects.
    const detached = withoutCancel(ctx);
    try {
      return await this.verifyAndPublishUploadedUpdate(detached, params);
    } catch (err) {
      // Deleting the branch meanwhile can fail any step, each with
      // its own error.
      let remainingUpdate: Update | null = null;
      let lookupFailed = false;
      try {
        remainingUpdate = await this.updateRepoInternal.getUpdate(
          detached.signal,
          params.appId,
          params.branchName,
          params.runtimeVersion,
          params.updateId,
        );
      } catch {
        lookupFailed = true;
      }
      if (!lookupFailed && remainingUpdate === null) {
        throw new ErrResourceNotFound({ resource: "update", identifier: params.updateId });
      }
      throw err;
    }
  }

  async verifyAndPublishUploadedUpdate(
    ctx: ServiceContext,
    params: ProcessUpdateParams,
  ): Promise<string> {
    // Read before the upsert, which would bring a branch deleted
    // during the upload back, empty.
    let currentUpdate: Update | null;
    try {
      currentUpdate = await this.updateRepoInternal.getUpdate(
        ctx.signal,
        params.appId,
        params.branchName,
        params.runtimeVersion,
        params.updateId,
      );
    } catch (err) {
      logPrintf("[RequestID: %s] Error getting update: %v", params.requestId, err);
      throw err;
    }
    if (currentUpdate === null) {
      throw new ErrResourceNotFound({ resource: "update", identifier: params.updateId });
    }

    try {
      await this.branchServiceInternal.upsertBranchAndRuntimeVersion(
        ctx,
        params.appId,
        params.branchName,
        params.runtimeVersion,
      );
    } catch (err) {
      logPrintf(
        "[RequestID: %s] Error upserting branch and runtime version: %v",
        params.requestId,
        err,
      );
      throw err;
    }

    // Upload URLs can outlive the publish: a published update takes
    // nothing more.
    let published: boolean;
    try {
      published = await this.updateRepoInternal.isUpdateValid(ctx.signal, currentUpdate);
    } catch (err) {
      logPrintf("[RequestID: %s] Error reading the update state: %v", params.requestId, err);
      throw err;
    }
    if (!published) {
      try {
        await this.updateStoreInternal.acceptUploads(ctx.signal, currentUpdate);
      } catch (err) {
        logPrintf(
          "[RequestID: %s] Error accepting the uploaded config files: %v",
          params.requestId,
          err,
        );
        throw err;
      }
    }

    let mapping: UpdateAssetMapping | null;
    try {
      mapping = await this.updateRepoInternal.getUpdateAssetMapping(ctx.signal, currentUpdate);
    } catch (err) {
      logPrintf("[RequestID: %s] Error getting asset mapping: %v", params.requestId, err);
      throw err;
    }
    let errorVerify: unknown = null;
    try {
      await verifyUploadedUpdate(ctx.signal, currentUpdate, mapping);
    } catch (err) {
      errorVerify = err;
    }
    let sourcemapHash: string | null = null;
    if (errorVerify === null) {
      try {
        sourcemapHash = await this.verifySourcemapUploaded(ctx, currentUpdate);
      } catch (err) {
        errorVerify = err;
      }
    }
    if (errorVerify !== null) {
      if (errorsIs(errorVerify, errInvalidExpoConfig)) {
        // Malformed content: fail the publish and clear the folder
        // so a re-publish starts from a clean slate.
        logPrintf("[RequestID: %s] Invalid expoConfig.json, deleting folder...", params.requestId);
        try {
          await this.updateStoreInternal.delete(
            ctx.signal,
            params.appId,
            params.branchName,
            params.runtimeVersion,
            params.updateId,
          );
          logPrintf("[RequestID: %s] Invalid expoConfig.json, folder deleted", params.requestId);
        } catch (err) {
          logPrintf("[RequestID: %s] Error deleting update folder: %v", params.requestId, err);
        }
        throw invalidUpdateError(errorVerify);
      }
      if (
        errorsIs(errorVerify, errExpoConfigUnreadable) ||
        errorsIs(errorVerify, errBlobVerificationUnavailable) ||
        errorsIs(errorVerify, errSourcemapVerificationUnavailable)
      ) {
        // A transient storage/read failure must not destroy the
        // uploaded files: surface it as a retryable error and keep
        // the folder.
        logPrintf(
          "[RequestID: %s] Update verification unavailable, keeping folder: %v",
          params.requestId,
          errorVerify,
        );
        throw errorVerify;
      }
      logPrintf("[RequestID: %s] Invalid update, deleting folder...", params.requestId);
      try {
        await this.updateStoreInternal.delete(
          ctx.signal,
          params.appId,
          params.branchName,
          params.runtimeVersion,
          params.updateId,
        );
        logPrintf("[RequestID: %s] Invalid update, folder deleted", params.requestId);
      } catch (err) {
        logPrintf("[RequestID: %s] Error deleting update folder: %v", params.requestId, err);
      }
      throw invalidUpdateError(errorVerify);
    }

    let updateUuid: string;
    try {
      updateUuid = await this.markUpdateAsChecked(ctx, currentUpdate, normalUpdate);
    } catch (err) {
      logPrintf("[RequestID: %s] Error marking update as checked: %v", params.requestId, err);
      throw err;
    }
    try {
      await this.updateStoreInternal.discardUploads(ctx.signal, currentUpdate);
    } catch (err) {
      logPrintf("[RequestID: %s] Error deleting the staged uploads: %v", params.requestId, err);
    }
    await this.scheduleSourcemapIndex(ctx, currentUpdate, sourcemapHash);
    logPrintf("[RequestID: %s] Update marked as checked", params.requestId);
    this.recordDeliveryEvent(
      ctx,
      actionUpdatePublished,
      currentUpdate,
      new Map<string, unknown>([["platform", params.platform]]),
    );
    return updateUuid;
  }

  // verifySourcemapUploaded is the update's source map hash, null
  // without one. It stores the staged map when the store does not
  // hold it yet.
  async verifySourcemapUploaded(
    ctx: ServiceContext,
    update: Update,
  ): Promise<string | null> {
    let hash: string | null;
    try {
      hash = await this.updateRepoInternal.getUpdateSourcemapHash(ctx.signal, update);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf(
          "%s: reading source map metadata: %s",
          errSourcemapVerificationUnavailable.message,
          detail,
        ),
        { causes: [errSourcemapVerificationUnavailable, err] },
      );
    }
    if (hash === null) {
      return null;
    }
    if (this.sourcemapStoreInternal === null) {
      throw new PortError(
        sprintf("sourcemap %s declared but sourcemap uploads are disabled", hash),
      );
    }
    let exists: boolean;
    try {
      exists = await this.sourcemapStoreInternal.exists(ctx.signal, update.appId, hash);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf(
          "%s: checking sourcemap %s: %s",
          errSourcemapVerificationUnavailable.message,
          hash,
          detail,
        ),
        { causes: [errSourcemapVerificationUnavailable, err] },
      );
    }
    if (exists) {
      return hash;
    }
    try {
      await this.sourcemapStoreInternal.promote(ctx.signal, update, hash);
    } catch (err) {
      if (errorsIs(err, errUploadMissing)) {
        throw new PortError(sprintf("missing sourcemap %s in update", hash));
      }
      if (errorsIs(err, errBlobHashMismatch)) {
        throw new PortError(sprintf("sourcemap %s: %s", hash, (err as Error).message), {
          causes: [err],
        });
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf(
          "%s: storing sourcemap %s: %s",
          errSourcemapVerificationUnavailable.message,
          hash,
          detail,
        ),
        { causes: [errSourcemapVerificationUnavailable, err] },
      );
    }
    return hash;
  }

  // scheduleSourcemapIndex is best effort: the update is live with
  // or without its index.
  async scheduleSourcemapIndex(
    ctx: ServiceContext,
    update: Update,
    hash: string | null,
  ): Promise<void> {
    if (hash === null || this.sourcemapIndexerInternal === null) {
      return;
    }
    try {
      await this.sourcemapIndexerInternal.scheduleIndex(ctx.signal, update, hash);
    } catch (err) {
      logPrintf("[sourcemap] scheduling the index of update %s: %v", update.updateId, err);
    }
  }

  // markUpdateAsChecked publishes the update and returns its
  // manifest id, empty for a rollback.
  async markUpdateAsChecked(
    ctx: ServiceContext,
    update: Update,
    updateType: UpdateType,
  ): Promise<string> {
    const branchesCacheKey = computeGetBranchesCacheKey(update.appId);
    const channelsCacheKey = computeGetChannelsCacheKey(update.appId);
    const runTimeVersionsCacheKey = computeGetRuntimeVersionsCacheKey(
      update.appId,
      update.branch,
    );
    const storedMetadata = await this.updateRepoInternal.retrieveUpdateStoredMetadata(
      ctx.signal,
      update,
    );
    if (storedMetadata === null) {
      // Go returns the nil error with the empty UUID here.
      return "";
    }
    let updateUuid = "";
    if (updateType === normalUpdate) {
      // Rollbacks have no stored metadata to derive a UUID from.
      updateUuid = await getUpdateUuidFromMetadata(ctx, update);
      await this.updateRepoInternal.storeUpdateUuidInMetadata(ctx.signal, update, updateUuid);
    }
    // Must happen before the cache invalidation below, or a
    // concurrent /manifest request could re-cache the stale previous
    // update.
    try {
      await this.updateRepoInternal.markUpdateAsChecked(ctx.signal, update);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw errActiveRolloutBlocksPublish;
      }
      if (errorsIs(err, errPublishBlockedByActiveRollout)) {
        throw errActiveRolloutBlocksPublish;
      }
      if (errorsIs(err, errRolloutSupersededByNewerUpdate)) {
        throw errRolloutSuperseded;
      }
      throw err;
    }
    await forgetLastUpdate(update.appId, update.branch, update.runtimeVersion, storedMetadata.platform);
    for (const cacheKey of [branchesCacheKey, channelsCacheKey, runTimeVersionsCacheKey]) {
      await deleteCacheKey(cacheKey);
    }
    // Background prewarm and patch planning: supervised tasks
    // registered with the request's waitUntil seam, so an edge
    // runtime keeps them alive past the publish response and a
    // rejection can never crash the publish that spawned them.
    for (const platform of [platformIos, platformAndroid]) {
      supervisedTask(ctx, () =>
        preWarmManifestCache(
          this.updateServiceInternal,
          update.appId,
          update.branch,
          update.runtimeVersion,
          platform,
        ),
      );
      // No-op unless the checked update activated a per-update rollout.
      supervisedTask(ctx, () =>
        preWarmControlManifest(
          this.updateServiceInternal,
          update.appId,
          update.branch,
          update.runtimeVersion,
          platform,
        ),
      );
    }
    if (updateType === normalUpdate && this.bsDiffServiceInternal !== null) {
      const bsDiff = this.bsDiffServiceInternal;
      const platform = storedMetadata.platform;
      supervisedTask(ctx, async () => {
        const [bgCtx, cancel] = withTimeout(backgroundContext(), 60_000);
        try {
          await bsDiff.computeBsDiffForPreviousUpdates(bgCtx, update, updateUuid, platform);
        } catch (err) {
          logPrintf("[bsdiff] scheduling patches for update %s: %v", update.updateId, err);
        } finally {
          cancel();
        }
      });
    }
    return updateUuid;
  }

  async requestUploadLocalFile(
    ctx: ServiceContext,
    params: RequestLocalFileUploadParams,
  ): Promise<void> {
    const storageMode = resolveMode();
    if (storageMode !== modeLocal) {
      logPrintf("[RequestID: %s] Invalid storage mode: %s", params.requestId, storageMode);
      throw errInvalidStorageMode;
    }
    // The token claim must match the app id on the URL, or a token
    // leaked from AppA could be replayed to write into AppB's bucket
    // tree.
    if (params.tokenAppId !== params.appId) {
      logPrintf(
        "[RequestID: %s] Token appId mismatch: token=%q url=%q",
        params.requestId,
        params.tokenAppId,
        params.appId,
      );
      throw errTokenAppMismatch;
    }
    try {
      await this.handleLocalUpload(ctx, params);
    } catch (err) {
      logPrintf("[RequestID: %s] Error handling upload file: %v", params.requestId, err);
      if (errorsIs(err, errBlobHashMismatch)) {
        throw errUploadHashMismatch;
      }
      throw errUploadFailed;
    }
  }

  // handleLocalUpload writes a local upload to the store its key
  // belongs to.
  async handleLocalUpload(
    ctx: ServiceContext,
    params: RequestLocalFileUploadParams,
  ): Promise<void> {
    const [hash, isSourcemap] = sourcemapKeyHash(params.key, params.appId);
    const body = params.body ?? new ReadableStream<Uint8Array>();
    if (!isSourcemap) {
      await handleUpload(ctx.signal, params.appId, params.key, body);
      return;
    }
    if (this.sourcemapStoreInternal === null) {
      throw new PortError("sourcemap uploads are disabled");
    }
    await this.sourcemapStoreInternal.put(ctx.signal, params.appId, hash, body);
  }

  // requestSourcemapUpload records the source map on the update and
  // hands back the request that uploads it; null when the store
  // already holds it.
  async requestSourcemapUpload(
    ctx: ServiceContext,
    params: RequestUploadURLParams,
    update: Update,
  ): Promise<FileUploadRequest | null> {
    const sourcemap = params.sourcemap as SourcemapUploadItem;
    const store = this.sourcemapStoreInternal as SourcemapStore;
    await this.updateRepoInternal.storeUpdateSourcemapHash(ctx.signal, update, sourcemap.hash);
    const exists = await store.exists(ctx.signal, params.appId, sourcemap.hash);
    if (exists) {
      logPrintf(
        "[RequestID: %s] Reusing sourcemap %s already stored",
        params.requestId,
        sourcemap.hash,
      );
      return null;
    }
    const upload = await store.presignPut(ctx.signal, update, sourcemap.hash);
    return new FileUploadRequest({
      requestUploadUrl: upload.url,
      fileName: pathBase(sourcemap.path),
      filePath: sourcemap.path,
      originalFileName: sourcemap.path,
      hash: sourcemap.hash,
      headers: upload.headers,
    });
  }

  // dedupExistingUploadAssets returns the hashes whose blob is
  // already in cas, so the caller can skip requesting an upload for
  // them. Any failure falls back to uploading: the returned set just
  // omits the hash.
  async dedupExistingUploadAssets(
    ctx: ServiceContext,
    appId: string,
    requestId: string,
    files: UploadFile[],
  ): Promise<Set<string>> {
    const storedBlobs = new Set<string>();
    // The list repeats assets shared by both platforms; check each
    // once.
    const seen = new Set<string>();
    const checks: Promise<void>[] = [];
    for (const file of files) {
      if (file.inUpdateFolder) {
        continue;
      }
      if (seen.has(file.hash)) {
        continue;
      }
      seen.add(file.hash);
      checks.push(
        (async () => {
          let exists: boolean;
          try {
            exists = await this.blobStoreInternal.exists(ctx.signal, appId, file.hash);
          } catch (err) {
            logPrintf(
              "[RequestID: %s] Error while checking if blob exists, uploading %s: %v",
              requestId,
              file.name,
              err,
            );
            return;
          }
          if (exists) {
            storedBlobs.add(file.hash);
          }
        })(),
      );
    }
    await Promise.all(checks);
    return storedBlobs;
  }

  // isIdenticalToLatest reports whether this publish would re-ship
  // the content the branch already serves for the platform. A store
  // that cannot answer never blocks the publish.
  async isIdenticalToLatest(
    ctx: ServiceContext,
    params: RequestUploadURLParams,
    incoming: UpdateAssetMapping,
  ): Promise<boolean> {
    // Straight to the repo: refusing a publish over a stale cached
    // envelope would block re-shipping the previous good build after
    // a bad one.
    let latest: Update | null;
    try {
      latest = await this.updateRepoInternal.getLatestUpdate(
        ctx.signal,
        params.appId,
        params.branchName,
        params.runtimeVersion,
        params.platform,
      );
    } catch (err) {
      logPrintf(
        "[RequestID: %s] Warning: GetLatestUpdate returned error, skipping identical check: %v",
        params.requestId,
        err,
      );
      return false;
    }
    if (latest === null) {
      return false;
    }
    let stored: UpdateAssetMapping | null;
    try {
      stored = await this.updateRepoInternal.getUpdateAssetMapping(ctx.signal, latest);
    } catch (err) {
      logPrintf(
        "[RequestID: %s] Warning: GetUpdateAssetMapping returned error, skipping identical check: %v",
        params.requestId,
        err,
      );
      return false;
    }
    return areUpdatesIdentical(stored, incoming);
  }

  async requestUploadUrls(
    ctx: ServiceContext,
    params: RequestUploadURLParams,
  ): Promise<RequestUploadURLResponse> {
    // Validate the rollout share before any write: an out-of-range,
    // NaN or fractional percentage must not create the branch,
    // runtime version or update row it would have ridden on.
    let rolloutPercentage: bigint | null = null;
    if (params.rolloutPercentage !== null) {
      rolloutPercentage = normalizeRolloutPercentage(
        params.rolloutPercentage,
        "the rollout percentage must be between 1 and 99",
      );
      if (rolloutPercentage < 1n || rolloutPercentage > 99n) {
        throw new RolloutRequestError({
          status: 400,
          messageText: "the rollout percentage must be between 1 and 99",
        });
      }
    }
    try {
      await this.branchServiceInternal.upsertBranchAndRuntimeVersion(
        ctx,
        params.appId,
        params.branchName,
        params.runtimeVersion,
      );
    } catch (err) {
      logPrintf(
        "[RequestID: %s] Error upserting branch and runtime version: %v",
        params.requestId,
        err,
      );
      throw err;
    }

    let hasActiveRollout: boolean;
    try {
      hasActiveRollout = await this.updateRepoInternal.hasActiveRolloutUpdate(
        ctx.signal,
        params.appId,
        params.branchName,
        params.runtimeVersion,
      );
    } catch (err) {
      logPrintf("[RequestID: %s] Error checking active rollout state: %v", params.requestId, err);
      throw err;
    }
    if (hasActiveRollout) {
      logPrintf(
        "[RequestID: %s] Publish blocked: active rollout on branch %s (runtime version %s)",
        params.requestId,
        params.branchName,
        params.runtimeVersion,
      );
      throw errActiveRolloutBlocksPublish;
    }

    // Refused here rather than at markUpdateAsUploaded, where the
    // same publish would die on the missing bundle after the CLI
    // uploaded everything.
    let mapping: UpdateAssetMapping;
    try {
      mapping = assetMapping(params.files);
    } catch (err) {
      logPrintf("[RequestID: %s] %v", params.requestId, err);
      throw err;
    }
    if (await this.isIdenticalToLatest(ctx, params, mapping)) {
      logPrintf("[RequestID: %s] Updates are identical, refusing upload", params.requestId);
      throw errNoChangesDetected;
    }

    const updateId = generateUpdateTimestamp(params.platform);
    let files = uploadFiles(params.files);

    const storedBlobs = await this.dedupExistingUploadAssets(
      ctx,
      params.appId,
      params.requestId,
      files,
    );
    if (storedBlobs.size > 0) {
      logPrintf("[RequestID: %s] Reusing %d blobs already in cas", params.requestId, storedBlobs.size);
      files = files.filter((file) => !(storedBlobs.has(file.hash) && !file.inUpdateFolder));
    }

    let updateRequests: FileUploadRequest[];
    try {
      const requested = await requestUploadUrlsForFileUpdates(
        ctx.signal,
        params.appId,
        params.branchName,
        params.runtimeVersion,
        convertUpdateTimestampToString(updateId),
        files,
      );
      updateRequests = requested ?? [];
    } catch (err) {
      logPrintf("[RequestID: %s] Error requesting upload urls: %v", params.requestId, err);
      throw err;
    }

    let newUpdate: Update | null;
    try {
      if (rolloutPercentage !== null) {
        newUpdate = await this.updateRepoInternal.createUpdateWithRollout(
          ctx.signal,
          params.appId,
          updateId,
          params.branchName,
          params.runtimeVersion,
          params.platform,
          params.commitHash,
          params.message,
          rolloutPercentage,
          params.publishGroupId,
        );
      } else {
        newUpdate = await this.updateRepoInternal.createUpdate(
          ctx.signal,
          params.appId,
          updateId,
          params.branchName,
          params.runtimeVersion,
          params.platform,
          params.commitHash,
          params.message,
          params.publishGroupId,
        );
      }
    } catch (err) {
      logPrintf("[RequestID: %s] Error uploading file update metadata: %v", params.requestId, err);
      throw err;
    }
    if (newUpdate === null) {
      logPrintf("[RequestID: %s] Error creating update record: no update returned", params.requestId);
      throw new PortError("failed to create update record: no update returned");
    }
    // Stored before the blobs it names exist. Every reader of a
    // mapping goes through getLatestUpdate, which only ever answers
    // a checked update, so an abandoned publish leaves a mapping
    // nobody can reach.
    try {
      await this.updateRepoInternal.storeUpdateAssetMapping(ctx.signal, newUpdate, mapping);
    } catch (err) {
      logPrintf("[RequestID: %s] Error storing update asset mapping: %v", params.requestId, err);
      throw err;
    }
    if (params.sourcemap !== null && this.sourcemapStoreInternal !== null) {
      let sourcemapRequest: FileUploadRequest | null;
      try {
        sourcemapRequest = await this.requestSourcemapUpload(ctx, params, newUpdate);
      } catch (err) {
        logPrintf("[RequestID: %s] Error requesting sourcemap upload: %v", params.requestId, err);
        throw err;
      }
      if (sourcemapRequest !== null) {
        updateRequests = [...updateRequests, sourcemapRequest];
      }
    }
    let updateIdInt = 0n;
    try {
      updateIdInt = strconvParseInt(newUpdate.updateId, 10, 64);
    } catch {
      // Go discards the parse error.
    }
    return new RequestUploadURLResponse({
      updateId: updateIdInt,
      uploadRequests: updateRequests,
    });
  }

  async createRollback(
    ctx: ServiceContext,
    appId: string,
    platform: Platform,
    commitHash: string,
    runtimeVersion: string,
    branchName: string,
    message: string,
  ): Promise<Update> {
    const hasActiveRollout = await this.updateRepoInternal.hasActiveRolloutUpdate(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
    );
    if (hasActiveRollout) {
      throw errActiveRolloutBlocksPublish;
    }
    const rollback = await this.createRollbackInternal(
      ctx,
      appId,
      platform,
      commitHash,
      runtimeVersion,
      branchName,
      message,
    );
    const metadata = new Map<string, unknown>([
      ["platform", platform],
      ["commit_hash", commitHash],
    ]);
    if (message !== "") {
      metadata.set("message", message);
    }
    this.recordDeliveryEvent(ctx, actionUpdateRollback, rollback, metadata);
    return rollback;
  }

  // republishUpdateById republishes a single update the caller names
  // by id only, reading its platform and commit hash back from the
  // stored update rather than from the request.
  async republishUpdateById(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update> {
    // A null result (not an error) means the update wasn't found; a
    // thrown error is always infrastructure and travels unwrapped as
    // a 500.
    let previousUpdate: Update | null;
    try {
      previousUpdate = await this.updateRepoInternal.getUpdate(
        ctx.signal,
        appId,
        branchName,
        runtimeVersion,
        updateId,
      );
    } catch (err) {
      throw wrapWithPrefix("failed to read the update to republish", err);
    }
    if (previousUpdate === null) {
      throw new RepublishError({ status: 404, messageText: "No update found" });
    }
    let metadata;
    try {
      metadata = await this.updateRepoInternal.retrieveUpdateStoredMetadata(
        ctx.signal,
        previousUpdate,
      );
    } catch (err) {
      throw wrapWithPrefix("failed to read the stored metadata of the update to republish", err);
    }
    if (metadata === null) {
      throw new RepublishError({
        status: 404,
        messageText: "No stored metadata found for update",
      });
    }
    return this.republishUpdate(ctx, previousUpdate, metadata.platform, metadata.commitHash, null);
  }

  // republishPublishGroup republishes every member of one publish
  // group, each on its own platform, under a new server-minted group.
  async republishPublishGroup(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    publishGroup: string,
  ): Promise<GroupOperationResult> {
    const members =
      (await this.updateRepoInternal.getUpdatesByPublishGroup(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
        publishGroup,
      )) ?? [];
    if (members.length === 0) {
      throw errPublishGroupNotFound;
    }
    const result = new GroupOperationResult({ publishGroup: newUuidString(), updates: [] });
    for (const member of members) {
      const previousUpdate = new Update({
        appId,
        branch: branchName,
        runtimeVersion,
        updateId: member.updateId,
      });
      let newUpdate: Update;
      try {
        newUpdate = await this.republishUpdate(
          ctx,
          previousUpdate,
          member.platform,
          member.commitHash,
          result.publishGroup,
        );
      } catch (err) {
        throw wrapWithPrefix(sprintf("republish of platform %s failed", member.platform), err);
      }
      result.updates.push(newUpdate);
    }
    return result;
  }

  // createRollbackInternal is createRollback without the
  // active-rollout guard; the guard-free path exists for
  // RolloutService, whose revert legitimately writes while the
  // rollout is still active.
  async createRollbackInternal(
    ctx: ServiceContext,
    appId: string,
    platform: Platform,
    commitHash: string,
    runtimeVersion: string,
    branchName: string,
    message: string,
  ): Promise<Update> {
    const updateId = generateUpdateTimestamp(platform);
    const rollback = await this.updateRepoInternal.createRollback(
      ctx.signal,
      appId,
      updateId,
      branchName,
      runtimeVersion,
      platform,
      commitHash,
      message,
    );
    if (rollback === null) {
      throw new PortError("failed to create rollback: no update returned");
    }
    await this.markUpdateAsChecked(ctx, rollback, rollbackUpdateType);
    return rollback;
  }

  async republishUpdate(
    ctx: ServiceContext,
    previousUpdate: Update,
    platform: Platform,
    commitHash: string,
    publishGroup: string | null,
  ): Promise<Update> {
    const hasActiveRollout = await this.updateRepoInternal.hasActiveRolloutUpdate(
      ctx.signal,
      previousUpdate.appId,
      previousUpdate.branch,
      previousUpdate.runtimeVersion,
    );
    if (hasActiveRollout) {
      throw errActiveRolloutBlocksPublish;
    }
    const newUpdate = await this.republishUpdateInternal(
      ctx,
      previousUpdate,
      platform,
      commitHash,
      publishGroup,
    );
    this.recordDeliveryEvent(
      ctx,
      actionUpdateRepublished,
      newUpdate,
      new Map<string, unknown>([
        ["platform", platform],
        ["source_update_id", previousUpdate.updateId],
      ]),
    );
    return newUpdate;
  }

  // republishUpdateInternal is republishUpdate without the
  // active-rollout guard.
  async republishUpdateInternal(
    ctx: ServiceContext,
    previousUpdate: Update,
    platform: Platform,
    commitHash: string,
    publishGroup: string | null,
  ): Promise<Update> {
    let existing: Update | null;
    try {
      existing = await this.updateRepoInternal.getUpdate(
        ctx.signal,
        previousUpdate.appId,
        previousUpdate.branch,
        previousUpdate.runtimeVersion,
        previousUpdate.updateId,
      );
    } catch {
      throw new RepublishError({ status: 400, messageText: "Error getting update" });
    }
    if (existing === null) {
      throw new RepublishError({ status: 404, messageText: "No update found" });
    }
    let updateType: UpdateType;
    try {
      updateType = await this.updateRepoInternal.getUpdateType(ctx.signal, existing);
    } catch (err) {
      throw wrapWithPrefix("failed to resolve update type", err);
    }
    if (updateType !== normalUpdate) {
      throw new RepublishError({
        status: 400,
        messageText: "Update type is not normal update",
      });
    }
    let valid: boolean;
    try {
      valid = await this.updateRepoInternal.isUpdateValid(ctx.signal, existing);
    } catch (err) {
      throw wrapWithPrefix("failed to check update validity", err);
    }
    if (!valid) {
      throw new RepublishError({ status: 400, messageText: "Update is not valid" });
    }
    let metadata;
    try {
      metadata = await this.updateRepoInternal.retrieveUpdateStoredMetadata(ctx.signal, existing);
    } catch {
      throw new RepublishError({
        status: 500,
        messageText: "Error retrieving update commit hash and platform",
      });
    }
    if (metadata === null) {
      throw new RepublishError({
        status: 404,
        messageText: "No stored metadata found for update",
      });
    }
    if (metadata.platform !== platform) {
      throw new RepublishError({ status: 400, messageText: "Update platform mismatch" });
    }
    let mapping: UpdateAssetMapping | null;
    try {
      mapping = await this.updateRepoInternal.getUpdateAssetMapping(ctx.signal, existing);
    } catch (err) {
      throw wrapWithPrefix("failed to read the source update asset mapping", err);
    }
    let sourcemapHash: string | null;
    try {
      sourcemapHash = await this.updateRepoInternal.getUpdateSourcemapHash(ctx.signal, existing);
    } catch (err) {
      throw wrapWithPrefix("failed to read the source update sourcemap", err);
    }

    const updateId = generateUpdateTimestamp(platform);
    await this.updateStoreInternal.createFrom(
      ctx.signal,
      previousUpdate,
      convertUpdateTimestampToString(updateId),
    );
    const newUpdate = await this.updateRepoInternal.createUpdate(
      ctx.signal,
      previousUpdate.appId,
      updateId,
      previousUpdate.branch,
      previousUpdate.runtimeVersion,
      platform,
      commitHash,
      "",
      publishGroup,
    );
    if (newUpdate === null) {
      throw new PortError("failed to create update record: no update returned");
    }
    // Shared blobs are not copied with the update folder. Preserve
    // their mapping before publishing the new update; legacy updates
    // have no mapping to copy.
    if (mapping !== null) {
      try {
        await this.updateRepoInternal.storeUpdateAssetMapping(ctx.signal, newUpdate, mapping);
      } catch (err) {
        throw wrapWithPrefix("failed to store the republished update asset mapping", err);
      }
    }
    if (sourcemapHash !== null) {
      try {
        await this.updateRepoInternal.storeUpdateSourcemapHash(ctx.signal, newUpdate, sourcemapHash);
      } catch (err) {
        throw wrapWithPrefix("failed to store the republished update sourcemap", err);
      }
    }
    await this.markUpdateAsChecked(ctx, newUpdate, normalUpdate);
    await this.scheduleSourcemapIndex(ctx, newUpdate, sourcemapHash);
    return newUpdate;
  }
}

export function newDeploymentService(
  branchService: BranchService,
  updateService: UpdateService,
  updateRepo: UpdateRepository,
  blobStore: BlobStore,
  updateStore: UpdateStore,
  bsDiffService: BsDiffService | null,
): DeploymentService {
  return new DeploymentService(
    branchService,
    updateService,
    updateRepo,
    blobStore,
    updateStore,
    bsDiffService,
  );
}

// GroupOperationResult carries the outcome of a publish-group-wide
// republish: the server-minted group shared by the created rows, and
// the rows themselves.
export class GroupOperationResult {
  publishGroup = "";
  updates: Update[] = [];

  constructor(init?: Partial<GroupOperationResult>) {
    Object.assign(this, init);
  }
}

// RepublishError rejects a republish request because the source
// update is unusable: missing, a rollback, incomplete, or built for
// another platform. It carries the HTTP status the handler should
// surface.
export class RepublishError extends PortError {
  status = 0;
  messageText = "";

  constructor(init?: Partial<RepublishError>) {
    super(init?.messageText ?? "");
    this.status = init?.status ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

export async function getUpdateUuidFromMetadata(
  ctx: ServiceContext,
  update: Update,
): Promise<string> {
  let metadata;
  try {
    metadata = await getMetadata(ctx.signal, update);
  } catch {
    return "";
  }
  return convertSHA256HashToUUID(metadata.id);
}

// uploadFiles translates the publish's file list for the storage
// layer: only the config files stay in the update folder.
export function uploadFiles(files: FileUploadItem[]): UploadFile[] {
  return files.map(
    (file) =>
      new UploadFile({
        name: file.path,
        hash: file.hash,
        inUpdateFolder: file.role === fileRoleConfig,
      }),
  );
}

function invalidUpdateError(err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  return new PortError(sprintf("%s: %s", errInvalidUpdate.message, detail), {
    causes: [errInvalidUpdate, err],
  });
}

function wrapWithPrefix(prefix: string, err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  return new PortError(sprintf("%s: %s", prefix, detail), { causes: [err] });
}

// pathBase is path.Base for the slash-separated upload paths.
export function pathBase(p: string): string {
  if (p === "") return ".";
  let end = p.length;
  while (end > 0 && p[end - 1] === "/") end--;
  if (end === 0) return "/";
  const slash = p.lastIndexOf("/", end - 1);
  return p.slice(slash + 1, end);
}
