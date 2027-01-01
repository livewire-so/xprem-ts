// Port of internal/services/rollout_service.go.

import {
  actionChannelRolloutEnded,
  actionChannelRolloutStarted,
  actionChannelRolloutUpdated,
  actionUpdateRolloutReverted,
  actionUpdateRolloutSet,
  Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import { sprintf } from "../gostd/fmt.ts";
import { ErrResourceNotFound } from "../repository/errors.ts";
import { PortError } from "../types/errors.ts";
import {
  rollback as rollbackUpdateType,
  type ChannelRollout,
  type RolloutUpdate,
} from "../types/types.ts";
import { name as validationName } from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import { wrapError } from "./branch_service.ts";
import type { ChannelRepository } from "./channel_service.ts";
import type { DeploymentService } from "./deployment_service.ts";
import { newUuidString, type ServiceContext } from "./request_context.ts";
import type { UpdateRepository } from "./update_service.ts";

// errRolloutsRequireControlPlane refuses every rollout operation in
// stateless mode, where the rollout repository stays null. Handlers
// map it to a 400.
export const errRolloutsRequireControlPlane = new PortError(
  "progressive rollouts require the database control plane",
  { code: "ErrRolloutsRequireControlPlane" },
);

// RolloutRequestError rejects a rollout mutation with a
// client-facing message and the HTTP status the handler should
// surface (400 invalid request, 404 nothing active, 409 concurrent
// modification).
export class RolloutRequestError extends PortError {
  status = 0;
  messageText = "";

  constructor(init?: Partial<RolloutRequestError>) {
    super(init?.messageText ?? "");
    this.status = init?.status ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}


// normalizeRolloutPercentage is the one percentage boundary:
// percentages are bigint end to end (the repository and types
// already carry them so), and a caller handing over a JSON number
// gets it validated here — NaN, infinities and fractions are a
// 400, never a BigInt() RangeError or a silently truncated split.
// Range itself is each operation's rule, checked by the caller.
export function normalizeRolloutPercentage(
  percentage: bigint | number,
  messageText: string,
): bigint {
  if (typeof percentage === "bigint") {
    return percentage;
  }
  if (!Number.isInteger(percentage)) {
    throw new RolloutRequestError({ status: 400, messageText });
  }
  return BigInt(percentage);
}

export interface RolloutRepository {
  createChannelRollout(
    ctx: AbortSignal,
    id: string,
    appId: string,
    channelName: string,
    rolloutBranchName: string,
    percentage: bigint,
  ): Promise<bigint>;
  getChannelRollout(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<ChannelRollout | null>;
  updateChannelRolloutPercentage(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
    percentage: bigint,
  ): Promise<bigint>;
  deleteChannelRollout(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<bigint>;
  promoteChannelRollout(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<bigint>;
  getChannelRolloutsByBranch(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<string[] | null>;
  getActiveRolloutUpdates(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<RolloutUpdate[]>;
  // setUpdateRolloutPercentage / clearUpdateRollout carry the
  // caller's expectedUpdateId into the write itself: the claim is
  // bound to the rollout the caller saw, so a rollout that ended
  // and was replaced between the service's read and this write
  // matches zero rows (409) instead of being progressed or ended
  // by a stale tab. Null means no expectation was stated.
  setUpdateRolloutPercentage(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    percentage: bigint,
    expectedUpdateId: string | null,
  ): Promise<bigint>;
  clearUpdateRollout(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    expectedUpdateId: string | null,
  ): Promise<bigint>;
}

// RolloutService drives the dashboard-facing rollout lifecycle for
// both mechanisms: channel rollouts (start / edit percentage /
// promote / revert) and per-update rollouts (progress / finish /
// revert). It shares the DeploymentService so per-update revert can
// reuse the guard-free republish and rollback internals.
export class RolloutService {
  rolloutRepoInternal: RolloutRepository | null;
  channelRepoInternal: ChannelRepository;
  updateRepoInternal: UpdateRepository;
  deploymentServiceInternal: DeploymentService;
  onAuditEventInternal: RecordFunc | null = null;

  constructor(
    rolloutRepo: RolloutRepository | null,
    channelRepo: ChannelRepository,
    updateRepo: UpdateRepository,
    deploymentService: DeploymentService,
  ) {
    this.rolloutRepoInternal = rolloutRepo;
    this.channelRepoInternal = channelRepo;
    this.updateRepoInternal = updateRepo;
    this.deploymentServiceInternal = deploymentService;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  requireRepo(): RolloutRepository {
    if (this.rolloutRepoInternal === null) {
      throw errRolloutsRequireControlPlane;
    }
    return this.rolloutRepoInternal;
  }

  async startChannelRollout(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    branchName: string,
    percentageInput: bigint | number,
  ): Promise<ChannelRollout | null> {
    const repo = this.requireRepo();
    validationName("channelName", channelName);
    validationName("branchName", branchName);
    const percentage = normalizeRolloutPercentage(
      percentageInput,
      "the rollout percentage must be between 1 and 99",
    );
    if (percentage < 1n || percentage > 99n) {
      throw new RolloutRequestError({
        status: 400,
        messageText: "the rollout percentage must be between 1 and 99",
      });
    }
    // The rollout row's UUID doubles as the bucketing salt, fixed
    // for its life.
    const rolloutId = newUuidString();
    const rows = await repo.createChannelRollout(
      ctx.signal,
      rolloutId,
      appId,
      channelName,
      branchName,
      percentage,
    );
    if (rows === 0n) {
      throw await this.disambiguateStartRefusal(ctx, appId, channelName, branchName);
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionChannelRolloutStarted,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
        metadata: new Map<string, unknown>([
          ["branch", branchName],
          ["percentage", percentage],
        ]),
      }),
    );
    return repo.getChannelRollout(ctx.signal, appId, channelName);
  }

  // disambiguateStartRefusal turns the 0-rows result of the guarded
  // channel rollout INSERT into a precise client error.
  async disambiguateStartRefusal(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    branchName: string,
  ): Promise<PortError> {
    let channels;
    try {
      channels = (await this.channelRepoInternal.getChannels(ctx.signal, appId)) ?? [];
    } catch (err) {
      return wrapError("failed to disambiguate rollout start refusal", err);
    }
    for (const channel of channels) {
      if (channel.releaseChannelName !== channelName) {
        continue;
      }
      if (channel.branchName === null) {
        return new RolloutRequestError({
          status: 400,
          messageText: sprintf(
            "channel %q has no branch mapped; map a default branch before starting a rollout",
            channelName,
          ),
        });
      }
      if (channel.branchName === branchName) {
        return new RolloutRequestError({
          status: 400,
          messageText: sprintf(
            "the rollout branch must differ from the channel's current branch %q",
            branchName,
          ),
        });
      }
      return new ErrResourceNotFound({
        resource: "branch",
        identifier: sprintf("%s (appId: %s)", branchName, appId),
      });
    }
    return new ErrResourceNotFound({
      resource: "channel",
      identifier: sprintf("%s (appId: %s)", channelName, appId),
    });
  }

  async updateChannelRolloutPercentage(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    percentageInput: bigint | number,
  ): Promise<ChannelRollout | null> {
    const repo = this.requireRepo();
    validationName("channelName", channelName);
    const percentage = normalizeRolloutPercentage(
      percentageInput,
      "the rollout percentage must be between 1 and 99",
    );
    if (percentage === 100n) {
      throw new RolloutRequestError({
        status: 400,
        messageText: "a channel rollout cannot be set to 100%; promote it to end it",
      });
    }
    if (percentage < 1n || percentage > 99n) {
      throw new RolloutRequestError({
        status: 400,
        messageText: "the rollout percentage must be between 1 and 99",
      });
    }
    const rows = await repo.updateChannelRolloutPercentage(
      ctx.signal,
      appId,
      channelName,
      percentage,
    );
    if (rows === 0n) {
      throw new RolloutRequestError({
        status: 404,
        messageText: sprintf("channel %q has no active rollout", channelName),
      });
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionChannelRolloutUpdated,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
        metadata: new Map([["percentage", percentage]]),
      }),
    );
    return repo.getChannelRollout(ctx.signal, appId, channelName);
  }

  async endChannelRollout(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    outcome: string,
  ): Promise<void> {
    const repo = this.requireRepo();
    validationName("channelName", channelName);
    let rows: bigint;
    switch (outcome) {
      case channelRolloutOutcomePromote:
        rows = await repo.promoteChannelRollout(ctx.signal, appId, channelName);
        break;
      case channelRolloutOutcomeRevert:
        rows = await repo.deleteChannelRollout(ctx.signal, appId, channelName);
        break;
      default:
        throw new RolloutRequestError({
          status: 400,
          messageText: 'outcome must be "promote" or "revert"',
        });
    }
    if (rows === 0n) {
      throw new RolloutRequestError({
        status: 404,
        messageText: sprintf("channel %q has no active rollout", channelName),
      });
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionChannelRolloutEnded,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
        metadata: new Map([["result", outcome]]),
      }),
    );
  }

  async getUpdateRollout(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<RolloutUpdate[]> {
    const repo = this.requireRepo();
    validationName("branchName", branchName);
    validationName("runtimeVersion", runtimeVersion);
    return repo.getActiveRolloutUpdates(ctx.signal, appId, branchName, runtimeVersion);
  }

  // getActiveRolloutForMutation loads the active per-update rollout
  // rows and applies the optional stale-tab guard.
  async getActiveRolloutForMutation(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    expectedUpdateId: string | null,
  ): Promise<RolloutUpdate[]> {
    const repo = this.requireRepo();
    const activeRollouts = await repo.getActiveRolloutUpdates(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
    );
    if (activeRollouts.length === 0) {
      throw new RolloutRequestError({
        status: 404,
        messageText: "no active rollout for this branch and runtime version",
      });
    }
    if (expectedUpdateId !== null) {
      const matched = activeRollouts.some((r) => r.updateId === expectedUpdateId);
      if (!matched) {
        throw new RolloutRequestError({
          status: 409,
          messageText: "the rollout changed since this page was loaded; reload and retry",
        });
      }
    }
    return activeRollouts;
  }

  // setUpdateRolloutPercentage progresses a per-update rollout.
  // Progression is monotonic increase only; 100 ends the rollout for
  // every device. Returns the rows as they were before the change.
  async setUpdateRolloutPercentage(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    percentageInput: bigint | number,
    expectedUpdateId: string | null,
  ): Promise<RolloutUpdate[]> {
    const repo = this.requireRepo();
    validationName("branchName", branchName);
    validationName("runtimeVersion", runtimeVersion);
    const percentage = normalizeRolloutPercentage(
      percentageInput,
      "the rollout percentage must be between 1 and 100",
    );
    if (percentage < 1n || percentage > 100n) {
      throw new RolloutRequestError({
        status: 400,
        messageText: "the rollout percentage must be between 1 and 100",
      });
    }
    const activeRollouts = await this.getActiveRolloutForMutation(
      ctx,
      appId,
      branchName,
      runtimeVersion,
      expectedUpdateId,
    );
    if (percentage === 100n) {
      const rows = await repo.clearUpdateRollout(
        ctx.signal,
        appId,
        branchName,
        runtimeVersion,
        expectedUpdateId,
      );
      if (rows === 0n) {
        throw new RolloutRequestError({
          status: 409,
          messageText: "the rollout ended concurrently; reload and retry",
        });
      }
      return activeRollouts;
    }
    let currentMax = 0n;
    for (const activeRollout of activeRollouts) {
      if (activeRollout.percentage > currentMax) {
        currentMax = activeRollout.percentage;
      }
    }
    if (percentage <= currentMax) {
      throw new RolloutRequestError({
        status: 400,
        messageText: sprintf(
          "the rollout percentage can only increase (currently %d%%)",
          Number(currentMax),
        ),
      });
    }
    const rows = await repo.setUpdateRolloutPercentage(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
      percentage,
      expectedUpdateId,
    );
    if (rows === 0n) {
      throw new RolloutRequestError({
        status: 409,
        messageText: "the rollout ended or was progressed concurrently; reload and retry",
      });
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionUpdateRolloutSet,
        targetType: "branch",
        targetId: branchName,
        targetDisplay: branchName,
        appId,
        metadata: new Map<string, unknown>([
          ["runtime_version", runtimeVersion],
          ["percentage", percentage],
        ]),
      }),
    );
    return activeRollouts;
  }

  // revertUpdateRollout returns every device to the pre-rollout
  // state. The rollout is cleared FIRST as an atomic claim; if a
  // republish fails mid-way the rollout stays ended and the error
  // names the platforms still serving the rolled-out update.
  async revertUpdateRollout(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    expectedUpdateId: string | null,
  ): Promise<RolloutUpdate[]> {
    const repo = this.requireRepo();
    validationName("branchName", branchName);
    validationName("runtimeVersion", runtimeVersion);
    const activeRollouts = await this.getActiveRolloutForMutation(
      ctx,
      appId,
      branchName,
      runtimeVersion,
      expectedUpdateId,
    );
    // Preflight every control update BEFORE clearing: clearing
    // lifts the percentage restriction, so discovering a missing
    // control afterwards would leave the rolled-out (possibly
    // broken) update served to every device. A preflight failure
    // leaves the rollout untouched. Recorded divergence from Go,
    // which clears first as its concurrency claim; the claim
    // below still guards the clear itself.
    for (const activeRollout of activeRollouts) {
      if (activeRollout.controlUpdateId !== null) {
        const controlUpdate = await this.updateRepoInternal.getUpdate(
          ctx.signal,
          appId,
          branchName,
          runtimeVersion,
          activeRollout.controlUpdateId,
        );
        if (controlUpdate === null) {
          throw new PortError(
            sprintf(
              "control update %s not found for rollout revert",
              activeRollout.controlUpdateId,
            ),
          );
        }
      }
    }
    const rows = await repo.clearUpdateRollout(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
      expectedUpdateId,
    );
    if (rows === 0n) {
      throw new RolloutRequestError({
        status: 409,
        messageText: "the rollout ended concurrently; reload and retry",
      });
    }
    // Restoration runs on a bounded context detached from the
    // caller: a client disconnect after the claim must not stop
    // the republish half-way and leave the rolled-out update
    // unrestricted.
    const restoreCtx: ServiceContext = {
      ...ctx,
      signal: AbortSignal.timeout(60_000),
    };
    for (let i = 0; i < activeRollouts.length; i++) {
      const activeRollout = activeRollouts[i];
      try {
        await this.revertSingleRolloutUpdate(restoreCtx, appId, branchName, runtimeVersion, activeRollout);
      } catch (err) {
        const remaining = activeRollouts.slice(i).map((r) => r.platform);
        throw new RolloutRequestError({
          status: 500,
          messageText: sprintf(
            "the rollout was ended but republishing the previous update failed for %s: %v. Update %s is now served to all devices on: %s. Republish the previous update (or publish a rollback) for those platforms to finish the revert",
            activeRollout.platform,
            err,
            activeRollout.updateId,
            remaining.join(", "),
          ),
        });
      }
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionUpdateRolloutReverted,
        targetType: "branch",
        targetId: branchName,
        targetDisplay: branchName,
        appId,
        metadata: new Map([["runtime_version", runtimeVersion]]),
      }),
    );
    return activeRollouts;
  }

  async revertSingleRolloutUpdate(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    activeRollout: RolloutUpdate,
  ): Promise<void> {
    if (activeRollout.controlUpdateId === null) {
      await this.deploymentServiceInternal.createRollbackInternal(
        ctx,
        appId,
        activeRollout.platform,
        "",
        runtimeVersion,
        branchName,
        "",
      );
      return;
    }
    const controlUpdate = await this.updateRepoInternal.getUpdate(
      ctx.signal,
      appId,
      branchName,
      runtimeVersion,
      activeRollout.controlUpdateId,
    );
    if (controlUpdate === null) {
      throw new PortError(
        sprintf(
          "control update %s not found for rollout revert",
          activeRollout.controlUpdateId,
        ),
      );
    }
    const controlType = await this.updateRepoInternal.getUpdateType(ctx.signal, controlUpdate);
    // A rollback control cannot be republished (it has no files).
    if (controlType === rollbackUpdateType) {
      await this.deploymentServiceInternal.createRollbackInternal(
        ctx,
        appId,
        activeRollout.platform,
        "",
        runtimeVersion,
        branchName,
        "",
      );
      return;
    }
    await this.deploymentServiceInternal.republishUpdateInternal(
      ctx,
      controlUpdate,
      activeRollout.platform,
      "",
      null,
    );
  }
}

export function newRolloutService(
  rolloutRepo: RolloutRepository | null,
  channelRepo: ChannelRepository,
  updateRepo: UpdateRepository,
  deploymentService: DeploymentService,
): RolloutService {
  return new RolloutService(rolloutRepo, channelRepo, updateRepo, deploymentService);
}

export const channelRolloutOutcomePromote = "promote";
export const channelRolloutOutcomeRevert = "revert";
