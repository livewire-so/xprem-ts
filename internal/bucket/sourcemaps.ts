// Port of internal/bucket/sourcemaps.go.

import { configLogger, isSourcemapUploadEnabled } from "../../config/config.ts";
import {
  locationKind,
  modeAzure,
  modeGcs,
  modeLocal,
  modeS3,
  openFeatureStore,
  resolveMode,
  type Mode,
  type Store,
  type UploadRequest,
} from "../objectstore/store.ts";
import { withPrefix } from "../objectstore/prefixed.ts";
import type { BucketFile, Update } from "../types/types.ts";
import { errorsIs } from "../types/errors.ts";
import {
  resolveKeyPrefix,
  sourcemapObjectKey,
  sourcemapsDir,
  uploadsDir,
  validateBlobHash,
  validateBranch,
  validateSegment,
  validateUpdate,
} from "./keys.ts";
import { requireStore } from "./bucket.ts";
import {
  errBlobHashMismatch,
  hashCheckedReader,
  presignUpload,
  promoteUpload,
} from "./upload.ts";

export const sourcemapsLocationEnv = new Map<Mode, string>([
  [modeS3, "S3_BUCKET_SOURCEMAPS_NAME"],
  [modeGcs, "GCS_BUCKET_SOURCEMAPS_NAME"],
  [modeAzure, "AZURE_BLOB_SOURCEMAPS_CONTAINER_NAME"],
  [modeLocal, "LOCAL_SOURCEMAPS_BASE_PATH"],
]);

// SourcemapStore holds the source maps of published bundles at
// sourcemaps/{appId}/{hash}.map, under the bucket key prefix. Its location
// may be the updates one without taking a name from any app's branches.
export class SourcemapStore {
  objectStore: Store | null = null;
  localUploads = false;
  sharesUpdates = false;

  constructor(init?: Partial<SourcemapStore>) {
    Object.assign(this, init);
  }

  // SharesUpdatesLocation reports whether the maps live in the updates bucket.
  sharesUpdatesLocation(): boolean {
    return this.sharesUpdates;
  }

  key(appId: string, hash: string): string {
    validateSegment("appId", appId);
    validateBlobHash(hash);
    return sourcemapObjectKey(appId, hash);
  }

  // indexKey is the map's index, sourcemaps/{appId}/{hash}.map.idx.
  indexKey(appId: string, hash: string): string {
    return this.key(appId, hash) + ".idx";
  }

  async exists(ctx: AbortSignal, appId: string, hash: string): Promise<boolean> {
    const key = this.key(appId, hash);
    return requireStore(this.objectStore, "SourcemapStore").exists(ctx, key);
  }

  // Get returns nil, nil when the store holds no map with that hash.
  async get(
    ctx: AbortSignal,
    appId: string,
    hash: string,
  ): Promise<BucketFile | null> {
    const key = this.key(appId, hash);
    return requireStore(this.objectStore, "SourcemapStore").get(ctx, key);
  }

  async indexExists(
    ctx: AbortSignal,
    appId: string,
    hash: string,
  ): Promise<boolean> {
    const key = this.indexKey(appId, hash);
    return requireStore(this.objectStore, "SourcemapStore").exists(ctx, key);
  }

  // GetIndex returns nil, nil when the map has no index yet.
  async getIndex(
    ctx: AbortSignal,
    appId: string,
    hash: string,
  ): Promise<BucketFile | null> {
    const key = this.indexKey(appId, hash);
    return requireStore(this.objectStore, "SourcemapStore").get(ctx, key);
  }

  async putIndex(
    ctx: AbortSignal,
    appId: string,
    hash: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const key = this.indexKey(appId, hash);
    await requireStore(this.objectStore, "SourcemapStore").put(ctx, key, body);
  }

  // Put stores a source map, refusing bytes that do not hash to hash.
  async put(
    ctx: AbortSignal,
    appId: string,
    hash: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const key = this.key(appId, hash);
    await requireStore(this.objectStore, "SourcemapStore").put(ctx, key, hashCheckedReader(body, hash));
  }

  stagedKey(update: Update, hash: string): string {
    validateUpdate(update);
    validateBlobHash(hash);
    return (
      sourcemapsDir +
      "/" +
      update.appId +
      "/" +
      uploadsDir +
      "/" +
      update.branch +
      "/" +
      update.runtimeVersion +
      "/" +
      update.updateId +
      "/" +
      hash +
      ".map"
    );
  }

  async presignPut(
    ctx: AbortSignal,
    update: Update,
    hash: string,
  ): Promise<UploadRequest> {
    let key = this.key(update.appId, hash);
    validateBranch(update.branch);
    if (!this.localUploads) {
      key = this.stagedKey(update, hash);
    }
    return presignUpload(
      ctx,
      requireStore(this.objectStore, "SourcemapStore"),
      this.localUploads,
      update.appId,
      update.branch,
      key,
    );
  }

  async promote(ctx: AbortSignal, update: Update, hash: string): Promise<void> {
    const key = this.key(update.appId, hash);
    const staged = this.stagedKey(update, hash);
    try {
      await promoteUpload(ctx, requireStore(this.objectStore, "SourcemapStore"), staged, key, hash);
    } catch (err) {
      if (errorsIs(err, errBlobHashMismatch)) {
        try {
          await requireStore(this.objectStore, "SourcemapStore").delete(ctx, staged);
        } catch {
          // Go discards the delete error.
        }
      }
      throw err;
    }
    try {
      await requireStore(this.objectStore, "SourcemapStore").delete(ctx, staged);
    } catch {
      // Go discards the delete error.
    }
  }
}

// OpenSourcemapStore opens the store UPLOAD_SOURCEMAPS points at; nil when the
// feature is off.
export async function openSourcemapStore(): Promise<SourcemapStore | null> {
  if (!isSourcemapUploadEnabled()) {
    return null;
  }
  const mode = resolveMode();
  const [objectStore, sharesUpdates] = await openFeatureStore(
    sourcemapsLocationEnv,
    true,
  );
  if (sharesUpdates) {
    const kind = locationKind(mode);
    configLogger().printf(
      "WARNING: source maps share the updates %s (%s). They embed the app's source code: this %s must not be publicly readable",
      kind,
      sourcemapsLocationEnv.get(mode) ?? "",
      kind,
    );
  }
  return new SourcemapStore({
    objectStore: withPrefix(objectStore, resolveKeyPrefix()),
    localUploads: mode === modeLocal,
    sharesUpdates,
  });
}
