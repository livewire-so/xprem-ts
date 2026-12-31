// Port of internal/bucket/updates.go.

import { errorf } from "../gostd/fmt.ts";
import { formatRFC3339Nano } from "../gostd/time.ts";
import { formatInt, strconvParseInt } from "../gostd/strconv.ts";
import {
  normalizeTimestamp,
  normalizeTimestampToDuration,
} from "../helpers/time.ts";
import type { Store, UploadRequest } from "../objectstore/store.ts";
import {
  RuntimeVersionWithStats,
  Update,
  type BucketFile,
} from "../types/types.ts";
import {
  bucketNumCpu,
  copyObject,
  ErrGroup,
  requireStore,
} from "./bucket.ts";
import {
  reservedBranchName,
  stagedUploadKey,
  updatePrefix,
  uploadsDir,
  validateBranch,
  validateRelativePath,
  validateSegment,
  validateUpdate,
  validateUpdateRef,
} from "./keys.ts";
import { presignUpload } from "./upload.ts";

// formatRFC3339 is time.Time.Format(time.RFC3339) in UTC: seconds
// precision, no fraction. gostd carries only the Nano form; stripping
// its fraction is exact because the layout has no fractional field.
function formatRFC3339(unixNanos: bigint): string {
  const nano = formatRFC3339Nano(unixNanos);
  const dot = nano.indexOf(".");
  return dot === -1 ? nano : nano.slice(0, dot) + "Z";
}

// UpdateStore is the update folder store: {appId}/{branch}/{runtimeVersion}/{updateId}/.
export class UpdateStore {
  objectStore: Store | null = null;
  localUploads = false;

  constructor(init?: Partial<UpdateStore>) {
    Object.assign(this, init);
  }

  // Branches lists the branches of an app; the reserved directories that share
  // their level are not branches.
  async branches(ctx: AbortSignal, appId: string): Promise<string[] | null> {
    validateSegment("appId", appId);
    const names = await requireStore(this.objectStore, "UpdateStore").listPrefixes(ctx, appId + "/");
    if (names === null) {
      return null;
    }
    const branches: string[] = [];
    for (const name of names) {
      if (!reservedBranchName(name)) {
        branches.push(name);
      }
    }
    return branches;
  }

  // RuntimeVersions describes the runtime versions of a branch by their
  // published updates; a runtime version with none is left out.
  async runtimeVersions(
    ctx: AbortSignal,
    appId: string,
    branch: string,
  ): Promise<RuntimeVersionWithStats[] | null> {
    validateSegment("appId", appId);
    validateBranch(branch);
    const branchPrefix = appId + "/" + branch + "/";
    const runtimeVersions =
      (await requireStore(this.objectStore, "UpdateStore").listPrefixes(ctx, branchPrefix)) ?? [];
    let stats: RuntimeVersionWithStats[] | null = null;
    for (const runtimeVersion of runtimeVersions) {
      const updates =
        (await requireStore(this.objectStore, "UpdateStore").listPrefixes(
          ctx,
          branchPrefix + runtimeVersion + "/",
        )) ?? [];
      const timestamps: bigint[] = [];
      for (const updateId of updates) {
        const checked = await requireStore(this.objectStore, "UpdateStore").exists(
          ctx,
          updatePrefix(appId, branch, runtimeVersion, updateId) + ".check",
        );
        if (!checked) {
          continue;
        }
        let timestamp: bigint;
        try {
          timestamp = strconvParseInt(updateId, 10, 64);
        } catch {
          continue;
        }
        timestamps.push(timestamp);
      }
      if (timestamps.length === 0) {
        continue;
      }
      timestamps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (stats === null) {
        stats = [];
      }
      stats.push(
        new RuntimeVersionWithStats({
          runtimeVersion,
          createdAt: formatRFC3339(normalizeTimestamp(timestamps[0])),
          lastUpdatedAt: formatRFC3339(
            normalizeTimestamp(timestamps[timestamps.length - 1]),
          ),
          // types.RuntimeVersionWithStats.numberOfUpdates is a Go
          // int: bigint in TS, never a JS number.
          numberOfUpdates: BigInt(timestamps.length),
        }),
      );
    }
    return stats;
  }

  async list(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    runtimeVersion: string,
  ): Promise<Update[] | null> {
    validateSegment("appId", appId);
    validateBranch(branch);
    validateSegment("runtimeVersion", runtimeVersion);
    const names =
      (await requireStore(this.objectStore, "UpdateStore").listPrefixes(
        ctx,
        appId + "/" + branch + "/" + runtimeVersion + "/",
      )) ?? [];
    let updates: Update[] | null = null;
    for (const name of names) {
      let updateId: bigint;
      try {
        updateId = strconvParseInt(name, 10, 64);
      } catch {
        continue;
      }
      if (updates === null) {
        updates = [];
      }
      updates.push(
        new Update({
          appId,
          branch,
          runtimeVersion,
          updateId: formatInt(updateId, 10),
          createdAt: normalizeTimestampToDuration(updateId),
        }),
      );
    }
    return updates;
  }

  // GetFile returns nil, nil when the update has no such file.
  async getFile(
    ctx: AbortSignal,
    update: Update,
    path: string,
  ): Promise<BucketFile | null> {
    const key = updateFileKey(update, path);
    return requireStore(this.objectStore, "UpdateStore").get(ctx, key);
  }

  async putFile(
    ctx: AbortSignal,
    update: Update,
    path: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const key = updateFileKey(update, path);
    await requireStore(this.objectStore, "UpdateStore").put(ctx, key, body);
  }

  async presignPut(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    path: string,
  ): Promise<UploadRequest> {
    const key = stagedUploadKey(
      new Update({ appId, branch, runtimeVersion, updateId }),
      path,
    );
    return presignUpload(
      ctx,
      requireStore(this.objectStore, "UpdateStore"),
      this.localUploads,
      appId,
      branch,
      key,
    );
  }

  // AcceptUploads copies the staged config files into the update folder.
  async acceptUploads(ctx: AbortSignal, update: Update): Promise<void> {
    for (const name of uploadedConfigFiles) {
      const staged = stagedUploadKey(update, name);
      const exists = await requireStore(this.objectStore, "UpdateStore").exists(ctx, staged);
      if (!exists) {
        continue;
      }
      const key = updateFileKey(update, name);
      await copyObject(ctx, requireStore(this.objectStore, "UpdateStore"), staged, key);
    }
  }

  async discardUploads(ctx: AbortSignal, update: Update): Promise<void> {
    validateUpdate(update);
    await requireStore(this.objectStore, "UpdateStore").deletePrefix(
      ctx,
      updatePrefix(update.appId, update.branch, update.runtimeVersion, update.updateId) +
        uploadsDir +
        "/",
    );
  }

  async delete(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<void> {
    validateUpdateRef(appId, branch, runtimeVersion, updateId);
    await requireStore(this.objectStore, "UpdateStore").deletePrefix(
      ctx,
      updatePrefix(appId, branch, runtimeVersion, updateId),
    );
  }

  // CreateFrom copies an update's files into a new update id, leaving out the
  // markers the new update earns on its own, .check and update-metadata.json,
  // and anything still staged.
  async createFrom(
    ctx: AbortSignal,
    previousUpdate: Update | null,
    newUpdateId: string,
  ): Promise<Update> {
    validateUpdate(previousUpdate);
    const previous = previousUpdate as Update;
    validateSegment("newUpdateId", newUpdateId);
    let updateId: bigint;
    try {
      updateId = strconvParseInt(newUpdateId, 10, 64);
    } catch {
      throw errorf("newUpdateId must be a timestamp");
    }
    const sourcePrefix = updatePrefix(
      previous.appId,
      previous.branch,
      previous.runtimeVersion,
      previous.updateId,
    );
    const targetPrefix = updatePrefix(
      previous.appId,
      previous.branch,
      previous.runtimeVersion,
      newUpdateId,
    );

    const group = new ErrGroup(ctx);
    const keys = (await requireStore(this.objectStore, "UpdateStore").list(ctx, sourcePrefix)) ?? [];
    group.setLimit(bucketNumCpu());
    for (const key of keys) {
      const relative = key.startsWith(sourcePrefix)
        ? key.slice(sourcePrefix.length)
        : key;
      if (
        relative === "update-metadata.json" ||
        relative === ".check" ||
        relative.startsWith(uploadsDir + "/")
      ) {
        continue;
      }
      await group.go(async (groupCtx) => {
        await copyObject(groupCtx, requireStore(this.objectStore, "UpdateStore"), key, targetPrefix + relative);
      });
    }
    await group.wait();
    return new Update({
      appId: previous.appId,
      branch: previous.branch,
      runtimeVersion: previous.runtimeVersion,
      updateId: newUpdateId,
      createdAt: normalizeTimestampToDuration(updateId),
    });
  }
}

export function updateFileKey(update: Update, path: string): string {
  validateUpdate(update);
  validateRelativePath("assetPath", path);
  return (
    updatePrefix(update.appId, update.branch, update.runtimeVersion, update.updateId) +
    path
  );
}

export const uploadedConfigFiles = ["metadata.json", "expoConfig.json"];
