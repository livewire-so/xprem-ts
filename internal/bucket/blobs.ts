// Port of internal/bucket/blobs.go.

import type { Store, UploadRequest } from "../objectstore/store.ts";
import type { BucketFile, Update } from "../types/types.ts";
import {
  blobObjectKey,
  stagedUploadKey,
  validateBlobHash,
  validateBranch,
  validateSegment,
} from "./keys.ts";
import { requireStore } from "./bucket.ts";
import { hashCheckedReader, presignUpload, promoteUpload } from "./upload.ts";

// BlobStore is the content-addressed store: {appId}/cas/{hash}.
export class BlobStore {
  objectStore: Store | null = null;
  localUploads = false;

  constructor(init?: Partial<BlobStore>) {
    Object.assign(this, init);
  }

  key(appId: string, hash: string): string {
    validateSegment("appId", appId);
    validateBlobHash(hash);
    return blobObjectKey(appId, hash);
  }

  async exists(ctx: AbortSignal, appId: string, hash: string): Promise<boolean> {
    const key = this.key(appId, hash);
    return requireStore(this.objectStore, "BlobStore").exists(ctx, key);
  }

  async get(
    ctx: AbortSignal,
    appId: string,
    hash: string,
  ): Promise<BucketFile | null> {
    const key = this.key(appId, hash);
    return requireStore(this.objectStore, "BlobStore").get(ctx, key);
  }

  // Put stores bytes at cas/{hash} only if they hash to hash.
  // Divergence from Go (hardening, M2): Go's BlobStore.Put wrote the
  // body unchecked, so any caller bug or hostile writer could plant
  // wrong bytes under a content address every later verification
  // trusts by name. SourcemapStore.Put already hash-checks in Go;
  // the CAS store now does the same. Callers that stored placeholder
  // bytes under a real hash (some Go tests) must store real content.
  async put(
    ctx: AbortSignal,
    appId: string,
    hash: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const key = this.key(appId, hash);
    await requireStore(this.objectStore, "BlobStore").put(
      ctx,
      key,
      hashCheckedReader(body, hash),
    );
  }

  // PresignPut never names cas/ on a cloud store: nothing hashes the bytes until
  // Promote. A local upload goes through the server, which hashes it on the way in.
  async presignPut(
    ctx: AbortSignal,
    update: Update,
    hash: string,
  ): Promise<UploadRequest> {
    let key = this.key(update.appId, hash);
    validateBranch(update.branch);
    if (!this.localUploads) {
      key = stagedUploadKey(update, hash);
    }
    return presignUpload(
      ctx,
      requireStore(this.objectStore, "BlobStore"),
      this.localUploads,
      update.appId,
      update.branch,
      key,
    );
  }

  async promote(ctx: AbortSignal, update: Update, hash: string): Promise<void> {
    const key = this.key(update.appId, hash);
    const staged = stagedUploadKey(update, hash);
    await promoteUpload(ctx, requireStore(this.objectStore, "BlobStore"), staged, key, hash);
  }
}
