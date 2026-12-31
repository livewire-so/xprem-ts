// Port of internal/bucket/patches.go.

import type { Store } from "../objectstore/store.ts";
import { requireStore } from "./bucket.ts";
import type { BucketFile } from "../types/types.ts";
import {
  bsDiffBranchPrefix,
  bsDiffObjectKey,
  validateBranch,
  validateSegment,
  validateUpdateUUID,
} from "./keys.ts";

// PatchStore is the bsdiff store: {appId}/bsdiff/{branch}/{target}/{source}.
export class PatchStore {
  objectStore: Store | null = null;

  constructor(init?: Partial<PatchStore>) {
    Object.assign(this, init);
  }

  key(
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): string {
    validateSegment("appId", appId);
    validateBranch(branch);
    validateUpdateUUID("targetUpdateUUID", targetUpdateUUID);
    validateUpdateUUID("sourceUpdateUUID", sourceUpdateUUID);
    return bsDiffObjectKey(appId, branch, targetUpdateUUID, sourceUpdateUUID);
  }

  async exists(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<boolean> {
    const key = this.key(appId, branch, targetUpdateUUID, sourceUpdateUUID);
    return requireStore(this.objectStore, "PatchStore").exists(ctx, key);
  }

  async get(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<BucketFile | null> {
    const key = this.key(appId, branch, targetUpdateUUID, sourceUpdateUUID);
    return requireStore(this.objectStore, "PatchStore").get(ctx, key);
  }

  async put(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const key = this.key(appId, branch, targetUpdateUUID, sourceUpdateUUID);
    await requireStore(this.objectStore, "PatchStore").put(ctx, key, body);
  }

  async deleteBranch(ctx: AbortSignal, appId: string, branch: string): Promise<void> {
    validateSegment("appId", appId);
    validateBranch(branch);
    await requireStore(this.objectStore, "PatchStore").deletePrefix(
      ctx,
      bsDiffBranchPrefix(appId, branch),
    );
  }
}
