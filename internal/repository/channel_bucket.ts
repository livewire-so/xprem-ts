// Port of internal/repository/channel_bucket.go.
// TODO(port): internal/types/types.ts is the types shard, not yet
// merged into this base; the import path is the Go signature's path.

import { errorf } from "../gostd/fmt.ts";
import {
  fetchBranchesMapping,
  fetchChannelMapping,
  fetchChannels,
} from "../providers/expo/expo.ts";
import {
  ChannelMapping,
  ChannelResolution,
  type BranchSurfing,
} from "../types/types.ts";
import { errNotSupportedInStatelessMode } from "./errors.ts";

export class BucketChannelRepository {
  async insertChannel(
    _ctx: AbortSignal,
    _appId: string,
    _branchId: bigint | null,
    _channelName: string,
  ): Promise<bigint> {
    throw errNotSupportedInStatelessMode;
  }

  async deleteChannel(
    _ctx: AbortSignal,
    _channelName: string,
    _appId: string,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }

  async getChannelNameByBranchName(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
  ): Promise<string[] | null> {
    throw errNotSupportedInStatelessMode;
  }

  async getChannels(
    _ctx: AbortSignal,
    appId: string,
  ): Promise<ChannelMapping[] | null> {
    let allChannels;
    try {
      allChannels = await fetchChannels(appId);
    } catch (err) {
      throw errorf("failed to fetch expo channels: %w", err);
    }
    let branchesMapping;
    try {
      branchesMapping = await fetchBranchesMapping(appId);
    } catch (err) {
      throw errorf("failed to fetch expo branches mapping: %w", err);
    }
    let channels: ChannelMapping[] | null = null;
    for (const channel of allChannels ?? []) {
      let branchName: string | null = null;
      let branchId: string | null = null;
      for (const mapping of branchesMapping ?? []) {
        if (mapping.channelName !== null && mapping.channelName === channel.name) {
          branchName = mapping.branchName;
          branchId = mapping.branchId;
          break;
        }
      }
      (channels ??= []).push(
        new ChannelMapping({
          releaseChannelId: channel.id,
          releaseChannelName: channel.name,
          branchName,
          branchId,
        }),
      );
    }
    return channels;
  }

  async getChannelBranchMapping(
    _ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<ChannelResolution | null> {
    const resolution = await fetchChannelMapping(appId, channelName);
    if (resolution === null) {
      return null;
    }
    // The Expo provider's ChannelResolution is its own structural
    // mirror (rollout never set in stateless mode); re-home it into
    // the types shard's class so callers see one type.
    return new ChannelResolution({
      id: resolution.id,
      branchName: resolution.branchName,
    });
  }

  async getBranchSurfing(
    _ctx: AbortSignal,
    _appId: string,
    _channelName: string,
  ): Promise<BranchSurfing | null> {
    throw errNotSupportedInStatelessMode;
  }

  async setBranchSurfing(
    _ctx: AbortSignal,
    _appId: string,
    _channelName: string,
    _surfing: BranchSurfing,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }
}

export function newBucketChannelRepository(): BucketChannelRepository {
  return new BucketChannelRepository();
}
