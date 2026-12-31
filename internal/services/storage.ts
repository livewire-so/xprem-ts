// Port of internal/services/storage.go.

import type { UploadRequest } from "../objectstore/store.ts";
import type { BucketFile, Update } from "../types/types.ts";

// BlobStore, PatchStore and UpdateStore are the stores of the updates
// bucket the services use, as bucket.Bucket lays them out. Bodies are
// web-standard streams (Go io.Reader); a null BucketFile is Go's nil.
export interface BlobStore {
  exists(ctx: AbortSignal, appId: string, hash: string): Promise<boolean>;
  get(
    ctx: AbortSignal,
    appId: string,
    hash: string,
  ): Promise<BucketFile | null>;
}

export interface PatchStore {
  exists(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<boolean>;
  get(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<BucketFile | null>;
  put(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void>;
  deleteBranch(ctx: AbortSignal, appId: string, branch: string): Promise<void>;
}

// SourcemapStore holds the source maps of published bundles.
export interface SourcemapStore {
  exists(ctx: AbortSignal, appId: string, hash: string): Promise<boolean>;
  put(
    ctx: AbortSignal,
    appId: string,
    hash: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void>;
  presignPut(
    ctx: AbortSignal,
    update: Update,
    hash: string,
  ): Promise<UploadRequest>;
  promote(ctx: AbortSignal, update: Update, hash: string): Promise<void>;
}

export interface UpdateStore {
  acceptUploads(ctx: AbortSignal, update: Update): Promise<void>;
  discardUploads(ctx: AbortSignal, update: Update): Promise<void>;
  delete(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<void>;
  createFrom(
    ctx: AbortSignal,
    previousUpdate: Update | null,
    newUpdateId: string,
  ): Promise<Update | null>;
}
