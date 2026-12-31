// Port of internal/bucket/instance.go.

import { stringFromUtf8, trimSpace } from "../gostd/strings.ts";
import type { Store } from "../objectstore/store.ts";
import {
  closeBucketFile,
  readAllBytes,
  requireReader,
  requireStore,
  stringReader,
} from "./bucket.ts";

export const instanceIdKey = ".instanceid";

// Instance holds the deployment id at the root of the bucket.
export class InstanceStore {
  objectStore: Store | null = null;

  constructor(init?: Partial<InstanceStore>) {
    Object.assign(this, init);
  }

  // ID is empty until Persist has run.
  async id(ctx: AbortSignal): Promise<string> {
    const file = await requireStore(this.objectStore, "InstanceStore").get(ctx, instanceIdKey);
    if (file === null) {
      return "";
    }
    const reader = requireReader(file);
    try {
      const content = await readAllBytes(reader);
      return trimSpace(stringFromUtf8(content));
    } finally {
      await closeBucketFile(file);
    }
  }

  async persist(ctx: AbortSignal, id: string): Promise<void> {
    await requireStore(this.objectStore, "InstanceStore").put(ctx, instanceIdKey, stringReader(id + "\n"));
  }
}
