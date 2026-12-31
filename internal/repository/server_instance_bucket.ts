// Port of internal/repository/server_instance_bucket.go.
// TODO(port): internal/bucket/instance.ts is the bucket shard, not
// yet merged into this base; the import path is the Go signature's
// path.

import type { InstanceStore } from "../bucket/instance.ts";
import type { Cache } from "../cache/cache.ts";
import { newUuidString, parsePgUUID } from "./pgtypes.ts";

const instanceIdLockKey = "instance-id-lock";
const instanceIdLockTTLSeconds = 30;
// instanceIDWaitPoll is 2 * time.Second, in nanoseconds.
const instanceIdWaitPoll: bigint = 2_000_000_000n;
const instanceIdMaxWaits = 5;

// BucketServerInstanceRepositoryDeps is the composition-root seam for
// the injected RNG and the poll sleep (PORTING.md sections 6 and 8).
// The default sleep is a plain timer: Go's time.Sleep is not
// context-aware either, so a cancelled ctx does not cut the wait.
export interface BucketServerInstanceRepositoryDeps {
  randomBytes?: (length: number) => Uint8Array;
  sleep?: (durationNs: bigint) => Promise<void>;
}

// BucketServerInstanceRepository is the stateless-mode counterpart of
// PostgresServerInstanceRepository: the deployment id lives in the bucket's
// .instanceid root file.
export class BucketServerInstanceRepository {
  instanceStore: InstanceStore;
  cache: Cache;
  private readonly deps: BucketServerInstanceRepositoryDeps;

  constructor(
    instanceStore: InstanceStore,
    cache: Cache,
    deps?: BucketServerInstanceRepositoryDeps,
  ) {
    this.instanceStore = instanceStore;
    this.cache = cache;
    this.deps = deps ?? {};
  }

  // GetOrCreateInstanceID mints the id on first boot, under the cache lock so
  // concurrent replicas agree on a single one. A replica that cannot get the
  // lock within instanceIDMaxWaits polls mints anyway rather than blocking boot.
  async getOrCreateInstanceId(ctx: AbortSignal): Promise<string> {
    let locked = false;
    for (let attempt = 0; ; attempt++) {
      const id = await this.instanceStore.id(ctx);
      if (id !== "") {
        return id;
      }
      locked = await this.cache.tryLock(
        instanceIdLockKey,
        instanceIdLockTTLSeconds,
      );
      if (locked || attempt >= instanceIdMaxWaits) {
        break;
      }
      await this.sleep(instanceIdWaitPoll);
    }
    try {
      const id = await this.instanceStore.id(ctx);
      if (id !== "") {
        return id;
      }
      const minted = newUuidString(this.deps.randomBytes);
      // The minted id must parse as the UUID Go's uuid.New produces;
      // a broken injected RNG fails here instead of persisting junk.
      parsePgUUID(minted);
      await this.instanceStore.persist(ctx, minted);
      return minted;
    } finally {
      if (locked) {
        // Go defers cache.Delete and discards its error.
        try {
          await this.cache.delete(instanceIdLockKey);
        } catch {
          // Discarded, as in Go.
        }
      }
    }
  }

  private sleep(durationNs: bigint): Promise<void> {
    if (this.deps.sleep !== undefined) {
      return this.deps.sleep(durationNs);
    }
    return new Promise((resolve) =>
      setTimeout(resolve, Number(durationNs / 1_000_000n)),
    );
  }
}

export function newBucketServerInstanceRepository(
  instanceStore: InstanceStore,
  cache: Cache,
  deps?: BucketServerInstanceRepositoryDeps,
): BucketServerInstanceRepository {
  return new BucketServerInstanceRepository(instanceStore, cache, deps);
}
