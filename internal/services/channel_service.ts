// Port of internal/services/channel_service.go.

import {
  actionBranchSurfingUpdated,
  actionChannelCreated,
  actionChannelDeleted,
  Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import { collapseWildcards, matchPattern } from "../branch/pattern.ts";
import {
  computeGetBranchesCacheKey,
  computeGetChannelsCacheKey,
} from "../dashboard/dashboard.ts";
import {
  BranchSurfing,
  SurfableBranchList,
  type ChannelMapping,
  type ChannelResolution,
  type Platform,
} from "../types/types.ts";
import {
  name as validationName,
  namePattern as validationNamePattern,
} from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import { deleteCacheKey, wrapError, type BranchRepository } from "./branch_service.ts";
import { ExpoProtocolError } from "./expo_protocol_service.ts";
import {
  cachedBranchSurfing,
  cachedChannelMapping,
  cachedSurfableBranches,
  forgetBranchSurfing,
} from "./protocol_cache.ts";
import type { ServiceContext } from "./request_context.ts";

// invalidateChannelCaches drops the dashboard list caches a channel
// write stales, so every write surface (dashboard, MCP) stays
// coherent.
export async function invalidateChannelCaches(appId: string): Promise<void> {
  await deleteCacheKey(computeGetChannelsCacheKey(appId));
  await deleteCacheKey(computeGetBranchesCacheKey(appId));
}

export interface ChannelRepository {
  insertChannel(
    ctx: AbortSignal,
    appId: string,
    branchId: bigint | null,
    channelName: string,
  ): Promise<bigint>;
  deleteChannel(ctx: AbortSignal, channelName: string, appId: string): Promise<void>;
  getChannelNameByBranchName(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<string[] | null>;
  getChannels(ctx: AbortSignal, appId: string): Promise<ChannelMapping[] | null>;
  getChannelBranchMapping(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<ChannelResolution | null>;
  // getBranchSurfing returns null when the channel does not exist.
  getBranchSurfing(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<BranchSurfing | null>;
  setBranchSurfing(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
    surfing: BranchSurfing,
  ): Promise<void>;
}

export class ChannelService {
  branchRepoInternal: BranchRepository;
  channelRepoInternal: ChannelRepository;
  onAuditEventInternal: RecordFunc | null = null;

  constructor(branchRepo: BranchRepository, channelRepo: ChannelRepository) {
    this.branchRepoInternal = branchRepo;
    this.channelRepoInternal = channelRepo;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  async createChannel(
    ctx: ServiceContext,
    appId: string,
    branchName: string | null,
    channelName: string,
  ): Promise<bigint> {
    validationName("channelName", channelName);
    let branchIdPtr: bigint | null = null;
    if (branchName !== null) {
      validationName("branchName", branchName);
      let branchId: bigint;
      try {
        branchId = await this.branchRepoInternal.getBranchByName(
          ctx.signal,
          appId,
          branchName,
        );
      } catch (err) {
        throw wrapError(
          `failed to map channel: target branch '${branchName}' does not exist`,
          err,
        );
      }
      branchIdPtr = branchId;
    }
    const channelId = await this.channelRepoInternal.insertChannel(
      ctx.signal,
      appId,
      branchIdPtr,
      channelName,
    );
    // Channels are addressed by name everywhere: the name is the
    // target id, the numeric id an annotation. Ids travel as strings
    // in metadata.
    const metadata = new Map<string, unknown>([
      ["channel_id", channelId.toString()],
    ]);
    if (branchName !== null) {
      metadata.set("branch", branchName);
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionChannelCreated,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
        metadata,
      }),
    );
    await invalidateChannelCaches(appId);
    // A channel that did not exist is now cached as "no surfing" for
    // the TTL, so creating one under a name that was ever asked for
    // would answer 404 until that entry aged out.
    await forgetBranchSurfing(appId, channelName);
    return channelId;
  }

  async deleteChannel(
    ctx: ServiceContext,
    channelName: string,
    appId: string,
  ): Promise<void> {
    validationName("channelName", channelName);
    await this.channelRepoInternal.deleteChannel(ctx.signal, channelName, appId);
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionChannelDeleted,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
      }),
    );
    await invalidateChannelCaches(appId);
    // The surfing setting is cached per channel name, not per channel
    // row, so a deleted channel would keep answering for the rest of
    // the TTL — and a channel recreated under the same name would
    // inherit the permission it was never given.
    await forgetBranchSurfing(appId, channelName);
  }

  async getChannels(
    ctx: ServiceContext,
    appId: string,
  ): Promise<ChannelMapping[]> {
    return (await this.channelRepoInternal.getChannels(ctx.signal, appId)) ?? [];
  }

  async getBranchSurfing(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
  ): Promise<BranchSurfing | null> {
    validationName("channelName", channelName);
    return this.channelRepoInternal.getBranchSurfing(ctx.signal, appId, channelName);
  }

  async setBranchSurfing(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    surfing: BranchSurfing,
  ): Promise<void> {
    validationName("channelName", channelName);
    validationNamePattern("branchSurfingPattern", surfing.pattern);
    // Collapsed on write, as API key access rules are, so patterns
    // naming the same set of branches are stored identically. Go
    // mutates its by-value copy; the port copies first.
    const stored = new BranchSurfing({
      enabled: surfing.enabled,
      pattern: collapseWildcards(surfing.pattern),
    });
    await this.channelRepoInternal.setBranchSurfing(
      ctx.signal,
      appId,
      channelName,
      stored,
    );
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionBranchSurfingUpdated,
        targetType: "channel",
        targetId: channelName,
        targetDisplay: channelName,
        appId,
        metadata: new Map<string, unknown>([
          ["enabled", stored.enabled],
          ["pattern", stored.pattern],
        ]),
      }),
    );
    await invalidateChannelCaches(appId);
    await forgetBranchSurfing(appId, channelName);
  }

  // listSurfableBranches returns the branches a device polling
  // channelName may ask to be served: those matching the channel's
  // pattern that have a published update for the device's runtime
  // version AND platform, newest first. Only the first page is
  // returned unless all is set, but total always counts every match.
  // It refuses a channel that does not exist or has branch surfing
  // off.
  async listSurfableBranches(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    runtimeVersion: string,
    platform: Platform,
    all: boolean,
  ): Promise<SurfableBranchList> {
    validationName("channelName", channelName);
    const [enabled, pattern] = await cachedBranchSurfing(
      ctx,
      this.channelRepoInternal,
      appId,
      channelName,
    );
    // An unknown channel and a channel with surfing off answer the
    // same way, so the endpoint never reveals which channels exist.
    if (!enabled) {
      throw new ExpoProtocolError({
        statusCode: 404,
        messageText: "Branch surfing is not enabled for this channel",
      });
    }
    const branches = await cachedSurfableBranches(
      ctx,
      this.branchRepoInternal,
      appId,
      runtimeVersion,
      platform,
    );
    // The channel's own branch is left out because asking for it is
    // deliberately treated as asking for nothing. Failing rather than
    // degrading on the mapping read: swallowing the error would
    // silently put the unselectable branch back in the picker.
    const mapping = await cachedChannelMapping(
      ctx,
      this.channelRepoInternal,
      appId,
      channelName,
    );
    const mappedBranch = mapping === null ? "" : mapping.branchName;
    const limit = all ? maxAllSurfableBranches : maxSurfableBranches;
    // The cap lands after the pattern filter.
    const matched = [];
    let total = 0;
    for (const candidate of branches) {
      if (candidate.name === mappedBranch || !matchPattern(pattern, candidate.name)) {
        continue;
      }
      total++;
      if (matched.length < limit) {
        matched.push(candidate);
      }
    }
    return new SurfableBranchList({ branches: matched, total: BigInt(total) });
  }
}

export function newChannelService(
  branchRepo: BranchRepository,
  channelRepo: ChannelRepository,
): ChannelService {
  return new ChannelService(branchRepo, channelRepo);
}

// The page every device gets at launch, and the ceiling when one asks
// for the whole list.
export const maxSurfableBranches = 10;
export const maxAllSurfableBranches = 500;

