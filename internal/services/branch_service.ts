// Port of internal/services/branch_service.go.

import {
  actionBranchCreated,
  actionBranchDeleted,
  actionChannelBranchMapped,
  Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import { reservedBranchName } from "../bucket/keys.ts";
import { getCache } from "../cache/cache.ts";
import {
  computeGetBranchesCacheKey,
  computeGetRuntimeVersionsCacheKey,
} from "../dashboard/dashboard.ts";
import {
  ErrBranchHasActiveChannels,
  ErrBranchInActiveRollout,
  ErrChannelHasActiveRollout,
  ErrResourceNotFound,
} from "../repository/errors.ts";
import { errorsAs, PortError } from "../types/errors.ts";
import {
  platformAndroid,
  platformIos,
  type BranchMapping,
  type RuntimeVersionWithStats,
  type SurfableBranch,
  type UpdateRef,
  type Platform,
} from "../types/types.ts";
import { errorf as validationErrorf, name as validationName } from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import {
  forgetLastUpdate,
  forgetSurfableBranches,
} from "./protocol_cache.ts";
import {
  backgroundContext,
  printPrintf,
  supervisedTask,
  type ServiceContext,
} from "./request_context.ts";
import type { ChannelRepository } from "./channel_service.ts";
import type { RolloutRepository } from "./rollout_service.ts";
import type { PatchStore, UpdateStore } from "./storage.ts";
import type { UpdateRepository } from "./update_service.ts";

export interface BranchRepository {
  insertBranch(ctx: AbortSignal, appId: string, branchName: string): Promise<bigint>;
  upsertBranchAndRuntimeVersion(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<void>;
  getUpdateRefsByBranchName(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<UpdateRef[] | null>;
  deleteBranchByName(ctx: AbortSignal, appId: string, branchName: string): Promise<void>;
  getBranches(ctx: AbortSignal, appId: string): Promise<BranchMapping[] | null>;
  getSurfableBranches(
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<SurfableBranch[] | null>;
  getRuntimeVersionsWithUpdateStats(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<RuntimeVersionWithStats[] | null>;
  updateChannelBranchMapping(
    ctx: AbortSignal,
    appId: string,
    channelId: string,
    branchId: string,
  ): Promise<void>;
  createRuntimeVersion(ctx: AbortSignal, appId: string, version: string): Promise<bigint>;
  getBranchByName(ctx: AbortSignal, appId: string, branchName: string): Promise<bigint>;
}

export class BranchService {
  branchRepoInternal: BranchRepository;
  channelRepoInternal: ChannelRepository;
  updateRepoInternal: UpdateRepository;
  // Null in stateless mode, where rollouts do not exist and the
  // guards below are inert.
  rolloutRepoInternal: RolloutRepository | null;
  updateStoreInternal: UpdateStore;
  patchStoreInternal: PatchStore;
  // onAuditEventInternal is the audit emission seam; null (community)
  // means branch changes leave no events.
  onAuditEventInternal: RecordFunc | null = null;

  constructor(
    branchRepo: BranchRepository,
    channelRepo: ChannelRepository,
    updateRepo: UpdateRepository,
    rolloutRepo: RolloutRepository | null,
    updateStore: UpdateStore,
    patchStore: PatchStore,
  ) {
    this.branchRepoInternal = branchRepo;
    this.channelRepoInternal = channelRepo;
    this.updateRepoInternal = updateRepo;
    this.rolloutRepoInternal = rolloutRepo;
    this.updateStoreInternal = updateStore;
    this.patchStoreInternal = patchStore;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  async createBranch(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
  ): Promise<bigint> {
    validateBranchName(branchName);
    const branchId = await this.branchRepoInternal.insertBranch(
      ctx.signal,
      appId,
      branchName,
    );
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionBranchCreated,
        targetType: "branch",
        targetId: branchName,
        targetDisplay: branchName,
        appId,
        // Ids travel as strings in metadata: an int64 as a JSON
        // number corrupts past 2^53 in the dashboard's JavaScript.
        metadata: new Map([["branch_id", branchId.toString()]]),
      }),
    );
    await deleteCacheKey(computeGetBranchesCacheKey(appId));
    return branchId;
  }

  async deleteBranch(
    ctx: ServiceContext,
    branchName: string,
    appId: string,
  ): Promise<void> {
    validationName("branchName", branchName);
    let channels: string[];
    try {
      channels =
        (await this.channelRepoInternal.getChannelNameByBranchName(
        ctx.signal,
        appId,
          branchName,
        )) ?? [];
    } catch (err) {
      throw wrapError("failed to validate branch dependencies", err);
    }
    if (channels.length > 0) {
      throw new ErrBranchHasActiveChannels({ branchName, channelNames: channels });
    }
    // Friendly sibling of the FK RESTRICT on
    // channel_rollouts.rollout_branch_id.
    if (this.rolloutRepoInternal !== null) {
      let rolloutChannels: string[];
      try {
        rolloutChannels =
          (await this.rolloutRepoInternal.getChannelRolloutsByBranch(
            ctx.signal,
            appId,
            branchName,
          )) ?? [];
      } catch (err) {
        throw wrapError("failed to validate branch rollout dependencies", err);
      }
      if (rolloutChannels.length > 0) {
        throw new ErrBranchInActiveRollout({ branchName, channelNames: rolloutChannels });
      }
    }
    let rows: UpdateRef[];
    try {
      rows =
        (await this.branchRepoInternal.getUpdateRefsByBranchName(
          ctx.signal,
          appId,
          branchName,
        )) ?? [];
    } catch (err) {
      throw wrapError(
        "failed to retrieve updates linked to the branch from database",
        err,
      );
    }
    await this.branchRepoInternal.deleteBranchByName(ctx.signal, appId, branchName);
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionBranchDeleted,
        targetType: "branch",
        targetId: branchName,
        targetDisplay: branchName,
        appId,
      }),
    );
    await deleteCacheKey(computeGetBranchesCacheKey(appId));
    await deleteCacheKey(computeGetRuntimeVersionsCacheKey(appId, branchName));
    // Without this a surfing device could still be handed the deleted
    // branch's cached envelope while its files are being removed.
    const purgedRuntimeVersions = new Set<string>();
    for (const row of rows) {
      if (purgedRuntimeVersions.has(row.runtimeVersion)) {
        continue;
      }
      purgedRuntimeVersions.add(row.runtimeVersion);
      for (const platform of [platformIos, platformAndroid]) {
        await forgetLastUpdate(appId, branchName, row.runtimeVersion, platform);
        await forgetSurfableBranches(appId, row.runtimeVersion, platform);
      }
    }
    // Go runs this in a goroutine; the port starts it as a
    // supervised task registered with the request's waitUntil seam
    // so an edge runtime cannot kill the deletion mid-flight and a
    // rejection cannot float (section 6).
    supervisedTask(
      ctx,
      () => this.deleteBranchFiles(appId, branchName, rows),
      (err: unknown) => {
        printPrintf("failed to delete branch files of branch %s: %v\n", branchName, err);
      },
    );
  }

  async deleteBranchFiles(
    appId: string,
    branchName: string,
    rows: UpdateRef[],
  ): Promise<void> {
    const ctx = backgroundContext();
    for (const row of rows) {
      try {
        await this.updateStoreInternal.delete(
          ctx.signal,
          appId,
          branchName,
          row.runtimeVersion,
          row.id.toString(),
        );
      } catch (err) {
        printPrintf("failed to delete update files for update %d: %v\n", row.id, err);
      }
    }
    // No updates, no patches.
    if (rows.length === 0) {
      return;
    }
    try {
      await this.patchStoreInternal.deleteBranch(ctx.signal, appId, branchName);
    } catch (err) {
      printPrintf("failed to delete bundle patches of branch %s: %v\n", branchName, err);
    }
  }

  async getBranches(
    ctx: ServiceContext,
    appId: string,
  ): Promise<BranchMapping[]> {
    return (await this.branchRepoInternal.getBranches(ctx.signal, appId)) ?? [];
  }

  async getRuntimeVersionsWithUpdateStats(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
  ): Promise<RuntimeVersionWithStats[]> {
    validationName("branchName", branchName);
    return (
      (await this.branchRepoInternal.getRuntimeVersionsWithUpdateStats(
        ctx.signal,
        appId,
        branchName,
      )) ?? []
    );
  }

  async updateChannelBranchMapping(
    ctx: ServiceContext,
    appId: string,
    channelId: string,
    channelName: string,
    branchId: string,
  ): Promise<void> {
    // channelId is the release channel's id, not its name. Both ids
    // are backend-dependent, so validate them as safe segments rather
    // than forcing numeric. channelName only exists to disambiguate
    // the rollout-locked case, whose repository is keyed by name.
    validationName("releaseChannelId", channelId);
    validationName("branchId", branchId);
    try {
      await this.branchRepoInternal.updateChannelBranchMapping(
        ctx.signal,
        appId,
        channelId,
        branchId,
      );
    } catch (err) {
      // The guarded UPDATE reports 0 rows for both an unknown channel
      // and a channel locked by an active rollout; tell them apart so
      // the caller gets a 409 with the real reason instead of a 404.
      const notFound = errorsAs(err, ErrResourceNotFound);
      if (
        notFound !== null &&
        notFound.resource === "channel" &&
        this.rolloutRepoInternal !== null &&
        channelName !== ""
      ) {
        let activeRollout = null;
        try {
          activeRollout = await this.rolloutRepoInternal.getChannelRollout(
            ctx.signal,
            appId,
            channelName,
          );
        } catch {
          activeRollout = null;
        }
        if (activeRollout !== null) {
          throw new ErrChannelHasActiveRollout({ channelName });
        }
      }
      throw err;
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionChannelBranchMapped,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
        metadata: new Map<string, unknown>([
          ["channel_id", channelId],
          ["branch_id", branchId],
        ]),
      }),
    );
  }

  async upsertBranchAndRuntimeVersion(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<void> {
    validateBranchName(branchName);
    return this.branchRepoInternal.upsertBranchAndRuntimeVersion(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
    );
  }
}

export function newBranchService(
  branchRepo: BranchRepository,
  channelRepo: ChannelRepository,
  updateRepo: UpdateRepository,
  rolloutRepo: RolloutRepository | null,
  updateStore: UpdateStore,
  patchStore: PatchStore,
): BranchService {
  return new BranchService(
    branchRepo,
    channelRepo,
    updateRepo,
    rolloutRepo,
    updateStore,
    patchStore,
  );
}

// validateBranchName is the one rule for a branch name: a safe path
// segment that does not shadow the bucket's reserved directories.
export function validateBranchName(branchName: string): void {
  validationName("branchName", branchName);
  if (reservedBranchName(branchName)) {
    throw validationErrorf("branchName", "%q is reserved", branchName);
  }
}

export async function deleteCacheKey(key: string): Promise<void> {
  try {
    const cache = await getCache();
    if (cache !== null) {
      await cache.delete(key);
    }
  } catch {
    // Best effort invalidation, as in Go.
  }
}

export function wrapError(prefix: string, err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  return new PortError(`${prefix}: ${detail}`, { causes: [err] });
}
