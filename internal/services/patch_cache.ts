// Port of internal/services/patch_cache.go.

import { closeBucketFile, readAllBytes, requireReader } from "../bucket/bucket.ts";
import { key as cacheKeyJoin } from "../cache/cache.ts";
import {
  detachedWithTimeout,
  type ServiceContext,
} from "./request_context.ts";
import type { PatchStore } from "./storage.ts";

export const patchReadTimeoutMs = 60_000;

// PatchCache keeps the most recently served patches in memory, up to
// maxBytes for all apps together.
//
// Nothing invalidates it: an update UUID always names the same bundle,
// so any patch ever stored for a pair of UUIDs rebuilds the right one,
// even once its branch is deleted or the patch is computed again.
export class PatchCache {
  patchStoreInternal: PatchStore;
  maxBytesInternal: bigint;
  readsInternal: Map<string, Promise<Uint8Array | null>> = new Map();
  usedBytesInternal: bigint = 0n;
  // mostRecentFirst is the LRU order, front = most recent.
  orderInternal: string[] = [];
  elementsByKeyInternal: Map<string, CachedPatch> = new Map();

  constructor(patchStore: PatchStore, maxBytes: bigint) {
    this.patchStoreInternal = patchStore;
    this.maxBytesInternal = maxBytes;
  }

  // get returns null when the patch does not exist. The returned
  // bytes are shared between requests and must not be modified.
  async get(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<Uint8Array | null> {
    const cacheKey = patchCacheKey(appId, branch, targetUpdateUUID, sourceUpdateUUID);
    const hit = this.lookup(cacheKey);
    if (hit !== null) {
      return hit;
    }
    const inFlight = this.readsInternal.get(cacheKey);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const read = (async (): Promise<Uint8Array | null> => {
      // A read that ended since the lookup above has stored the patch.
      const stored = this.lookup(cacheKey);
      if (stored !== null) {
        return stored;
      }
      // The read outlives the request that started it: others wait
      // for it (WithoutCancel plus its own timeout, section 7).
      const [readCtx, cancel] = detachedWithTimeout(ctx, patchReadTimeoutMs);
      try {
        const body = await this.readFromStorage(
          readCtx,
          appId,
          branch,
          targetUpdateUUID,
          sourceUpdateUUID,
        );
        this.store(cacheKey, body);
        return body;
      } finally {
        cancel();
      }
    })();
    this.readsInternal.set(cacheKey, read);
    try {
      return await read;
    } finally {
      if (this.readsInternal.get(cacheKey) === read) {
        this.readsInternal.delete(cacheKey);
      }
    }
  }

  async readFromStorage(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<Uint8Array | null> {
    const patch = await this.patchStoreInternal.get(
      ctx.signal,
      appId,
      branch,
      targetUpdateUUID,
      sourceUpdateUUID,
    );
    if (patch === null) {
      return null;
    }
    try {
      // A stored patch with no reader is corrupt, not empty:
      // fail closed instead of caching/serving zero bytes.
      return await readAllBytes(requireReader(patch));
    } finally {
      await closeBucketFile(patch);
    }
  }

  lookup(cacheKey: string): Uint8Array | null {
    const element = this.elementsByKeyInternal.get(cacheKey);
    if (element === undefined) {
      return null;
    }
    this.orderInternal = this.orderInternal.filter((k) => k !== cacheKey);
    this.orderInternal.unshift(cacheKey);
    return element.body;
  }

  store(cacheKey: string, body: Uint8Array | null): void {
    if (body === null) {
      return;
    }
    const size = BigInt(body.length);
    if (size === 0n || size > this.maxBytesInternal) {
      return;
    }
    const existing = this.elementsByKeyInternal.get(cacheKey);
    if (existing !== undefined) {
      this.usedBytesInternal -= BigInt(existing.body.length);
      this.orderInternal = this.orderInternal.filter((k) => k !== cacheKey);
    }
    this.elementsByKeyInternal.set(cacheKey, { cacheKey, body });
    this.orderInternal.unshift(cacheKey);
    this.usedBytesInternal += size;
    while (this.usedBytesInternal > this.maxBytesInternal) {
      const leastRecentKey = this.orderInternal.pop() as string;
      const leastRecent = this.elementsByKeyInternal.get(
        leastRecentKey,
      ) as CachedPatch;
      this.elementsByKeyInternal.delete(leastRecentKey);
      this.usedBytesInternal -= BigInt(leastRecent.body.length);
    }
  }
}

export interface CachedPatch {
  cacheKey: string;
  body: Uint8Array;
}

export function patchCacheKey(
  appId: string,
  branch: string,
  targetUpdateUUID: string,
  sourceUpdateUUID: string,
): string {
  return cacheKeyJoin("patch", appId, branch, targetUpdateUUID, sourceUpdateUUID);
}

export function newPatchCache(
  patchStore: PatchStore,
  maxBytes: bigint,
): PatchCache {
  return new PatchCache(patchStore, maxBytes);
}
