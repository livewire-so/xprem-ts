// Port of internal/bucket/instance.go.

import { stringFromUtf8, trimSpace } from "../gostd/strings.ts";
import type { Store } from "../objectstore/store.ts";
import { closeReader, readAllBytes, stringReader } from "./bucket.ts";

export const instanceIdKey = ".instanceid";

// Instance holds the deployment id at the root of the bucket.
export class InstanceStore {
  objectStore: Store | null = null;

  constructor(init?: Partial<InstanceStore>) {
    Object.assign(this, init);
  }

  // ID is empty until Persist has run.
  async id(ctx: AbortSignal): Promise<string> {
    const file = await (this.objectStore as Store).get(ctx, instanceIdKey);
    if (file === null) {
      return "";
    }
    try {
      const content = await readAllBytes(file.reader);
      return trimSpace(stringFromUtf8(content));
    } finally {
      await closeReader(file.reader);
    }
  }

  async persist(ctx: AbortSignal, id: string): Promise<void> {
    await (this.objectStore as Store).put(ctx, instanceIdKey, stringReader(id + "\n"));
  }
}
