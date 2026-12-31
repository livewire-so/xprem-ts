// Port of internal/services/branch_rules.go.

import { matchPattern } from "../branch/pattern.ts";
import { inBucket } from "../rollout/bucketing.ts";
import {
  BranchSurfing,
  type ChannelResolution,
  type Platform,
} from "../types/types.ts";
import type { ServiceContext } from "./request_context.ts";

// BranchResolutionRequest carries everything a rule needs to decide
// which branches a device may be served from. mapping is the channel's
// resolved mapping, including the active channel rollout when one
// exists (control-plane mode only).
export class BranchResolutionRequest {
  appId = "";
  channelName = "";
  clientId = "";
  platform: Platform = "";
  runtimeVersion = "";
  mapping: ChannelResolution | null = null;
  // requestedBranch is the xprem-branch header, empty when the device
  // asks for nothing in particular. surfing is the channel's setting
  // for it.
  requestedBranch = "";
  surfing: BranchSurfing = new BranchSurfing();

  constructor(init?: Partial<BranchResolutionRequest>) {
    Object.assign(this, init);
  }
}

// BranchRule is one step of the ordered channel-resolution chain
// evaluated at manifest/asset time. The first rule that matches wins
// and returns the branch candidates in priority order; the candidate
// order IS the runtime-version fallback. Future enterprise targeting
// rules are prepended to the slice in the composition root, ahead of
// the default rules.
export interface BranchRule {
  evaluate(
    ctx: ServiceContext,
    req: BranchResolutionRequest,
  ): Promise<[string[] | null, boolean]>;
}

// defaultBranchRules is the MIT rule chain: the branch the device
// asked for when the channel allows it, then the channel-rollout
// percentage split when one is active, then the plain mapped branch.
export function defaultBranchRules(): BranchRule[] {
  return [
    new BranchSurfRule(),
    new ChannelRolloutPercentRule(),
    new DefaultBranchRule(),
  ];
}

// resolveBranchCandidates evaluates the rules in order and returns the
// first match's candidates. The mapped branch is the safety net should
// no rule match (the default rule always does).
export async function resolveBranchCandidates(
  ctx: ServiceContext,
  rules: BranchRule[],
  req: BranchResolutionRequest,
): Promise<string[]> {
  for (const rule of rules) {
    const [candidates, matched] = await rule.evaluate(ctx, req);
    if (matched) {
      return candidates as string[];
    }
  }
  return [(req.mapping as ChannelResolution).branchName];
}

// BranchSurfRule serves the branch the device asked for. Ahead of the
// rollout rule: a surf is an explicit choice and does not go back
// through the bucket draw. Asking for the mapped branch is not a surf,
// so it falls through and keeps the rollout.
export class BranchSurfRule implements BranchRule {
  async evaluate(
    _ctx: ServiceContext,
    req: BranchResolutionRequest,
  ): Promise<[string[] | null, boolean]> {
    if (!honoursSurf(req)) {
      return [null, false];
    }
    // The mapped branch stays a candidate: a surfed branch with no
    // update for the device's runtime version falls back instead of
    // stranding it.
    return [
      [req.requestedBranch, (req.mapping as ChannelResolution).branchName],
      true,
    ];
  }
}

// honoursSurf reports whether the chain will serve the branch the
// device asked for. Anything downstream that needs to know "is this
// poll actually surfing" must ask here rather than re-test the header,
// or it treats declined requests as surfs.
export function honoursSurf(req: BranchResolutionRequest): boolean {
  return (
    req.requestedBranch !== "" &&
    req.surfing.enabled &&
    req.requestedBranch !== (req.mapping as ChannelResolution).branchName &&
    matchPattern(req.surfing.pattern, req.requestedBranch)
  );
}

// ChannelRolloutPercentRule implements the channel rollout split:
// devices bucketed under the rollout percentage get the rollout
// branch, everyone else the mapped branch. The rollout row's UUID is
// the bucketing salt, fixed for the rollout's life. In-bucket devices
// keep the mapped branch as a second candidate so a rollout branch
// with no update for the device's runtime version falls back.
export class ChannelRolloutPercentRule implements BranchRule {
  async evaluate(
    _ctx: ServiceContext,
    req: BranchResolutionRequest,
  ): Promise<[string[] | null, boolean]> {
    const mapping = req.mapping as ChannelResolution;
    const channelRollout = mapping.rollout;
    if (channelRollout === null) {
      return [null, false];
    }
    if (
      inBucket(req.clientId, channelRollout.id, Number(channelRollout.percentage))
    ) {
      return [[channelRollout.branchName, mapping.branchName], true];
    }
    return [[mapping.branchName], true];
  }
}

// DefaultBranchRule terminates the chain: every device gets the
// channel's mapped branch.
export class DefaultBranchRule implements BranchRule {
  async evaluate(
    _ctx: ServiceContext,
    req: BranchResolutionRequest,
  ): Promise<[string[] | null, boolean]> {
    return [[(req.mapping as ChannelResolution).branchName], true];
  }
}
