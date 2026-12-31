// Port of internal/repository/blob_bucket.go.
// TODO(port): internal/bucket/blobs.ts is the bucket shard, not yet
// merged into this base; the import path is the Go signature's path.

import type { BlobStore } from "../bucket/blobs.ts";

export class BucketBlobRepository {
  blobStore: BlobStore;

  constructor(blobStore: BlobStore) {
    this.blobStore = blobStore;
  }

  async filterExistingHashes(
    ctx: AbortSignal,
    appId: string,
    hashes: string[] | null,
  ): Promise<string[] | null> {
    let existing: string[] | null = null;
    for (const hash of hashes ?? []) {
      const ok = await this.blobStore.exists(ctx, appId, hash);
      if (ok) {
        (existing ??= []).push(hash);
      }
    }
    return existing;
  }
}

export function newBucketBlobRepository(
  blobStore: BlobStore,
): BucketBlobRepository {
  return new BucketBlobRepository(blobStore);
}
