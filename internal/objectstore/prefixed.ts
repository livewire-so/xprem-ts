// Port of internal/objectstore/prefixed.go.

import { trimPrefix } from "../gostd/strings.ts";
import {
  requirePrefix,
  type BucketFile,
  type Store,
  type UploadRequest,
} from "./store.ts";

// withPrefix returns a view of store where every key lives under
// prefix. An empty prefix returns the store itself, unwrapped.
export function withPrefix(store: Store, prefix: string): Store {
  if (prefix === "") {
    return store;
  }
  return new Prefixed({ inner: store, prefix });
}

// Go's unexported prefixed type; exported only because the driver
// files are separate modules (recorded rename).
export class Prefixed implements Store {
  inner: Store;
  prefix: string;

  constructor(partial?: Partial<Prefixed>) {
    this.inner = partial?.inner as Store;
    this.prefix = partial?.prefix ?? "";
  }

  exists(ctx: AbortSignal, key: string): Promise<boolean> {
    return this.inner.exists(ctx, this.prefix + key);
  }

  get(ctx: AbortSignal, key: string): Promise<BucketFile | null> {
    return this.inner.get(ctx, this.prefix + key);
  }

  put(
    ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    return this.inner.put(ctx, this.prefix + key, body);
  }

  delete(ctx: AbortSignal, key: string): Promise<void> {
    return this.inner.delete(ctx, this.prefix + key);
  }

  async deletePrefix(ctx: AbortSignal, prefix: string): Promise<void> {
    // The guard runs on the caller's prefix, before the store prefix
    // is prepended: deleting a root-spelling prefix ("", ".", ".//",
    // "././", "/", ...) behind a tenant prefix would name the whole
    // tenant and must be refused just the same. requirePrefix
    // judges by filepathClean, so every respelling is caught.
    requirePrefix(prefix);
    return this.inner.deletePrefix(ctx, this.prefix + prefix);
  }

  copy(ctx: AbortSignal, from: string, to: string): Promise<void> {
    return this.inner.copy(ctx, this.prefix + from, this.prefix + to);
  }

  async list(ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    const keys = await this.inner.list(ctx, this.prefix + prefix);
    if (keys === null) {
      return null;
    }
    for (let i = 0; i < keys.length; i++) {
      keys[i] = trimPrefix(keys[i], this.prefix);
    }
    return keys;
  }

  listPrefixes(ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    return this.inner.listPrefixes(ctx, this.prefix + prefix);
  }

  presignPut(ctx: AbortSignal, key: string): Promise<UploadRequest> {
    return this.inner.presignPut(ctx, this.prefix + key);
  }
}
