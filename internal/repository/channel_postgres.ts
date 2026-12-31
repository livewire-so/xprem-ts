// Port of internal/repository/channel_postgres.go.
// TODO(port): internal/database/database.ts, the generated
// internal/database/postgres/pgdb layer (database shard) and
// internal/types/types.ts (types shard) are not yet merged into this
// base; see blob_postgres.ts for the database shard contract.
// errNoRows is pgx.ErrNoRows' identity, owned by the database shard.
// Import paths are the Go signatures' paths.

import {
  errNoRows,
  isUniqueViolation,
  type Engine,
} from "../database/database.ts";
import type { GetUpdatesByByBranchNameAndRuntimeVersionRow } from "../database/postgres/pgdb/queries.sql.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { formatInt } from "../gostd/strconv.ts";
import { errorsIs } from "../types/errors.ts";
import {
  BranchSurfing,
  ChannelMapping,
  ChannelResolution,
  ChannelRollout,
  ChannelRolloutInfo,
} from "../types/types.ts";
import { branchUpdateState } from "./branch_postgres.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
} from "./errors.ts";
import {
  formatRfc3339,
  uuidParam,
  uuidString,
  timestamptzTime,
} from "./pgtypes.ts";

export class PostgresChannelRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async insertChannel(
    ctx: AbortSignal,
    appId: string,
    branchId: bigint | null,
    channelName: string,
  ): Promise<bigint> {
    const pgAppId = uuidParam(appId);
    let insertedId: bigint;
    try {
      insertedId = await this.engine.queries.insertChannel(ctx, {
        appId: pgAppId,
        name: channelName,
        branchId,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ErrResourceAlreadyExists({
          resource: "channel",
          identifier: sprintf("%s (appId: %s)", channelName, appId),
        });
      }
      throw errorf("failed to create channel in database: %w", err);
    }
    return insertedId;
  }

  async deleteChannel(
    ctx: AbortSignal,
    channelName: string,
    appId: string,
  ): Promise<void> {
    const pgAppId = uuidParam(appId);
    let commandTag;
    try {
      commandTag = await this.engine.queries.deleteChannelByName(ctx, {
        appId: pgAppId,
        name: channelName,
      });
    } catch (err) {
      throw errorf("failed to delete channel from database: %w", err);
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({
        resource: "channel",
        identifier: sprintf("%s (appId: %s)", channelName, appId),
      });
    }
  }

  async getChannelNameByBranchName(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<string[] | null> {
    const pgAppId = uuidParam(appId);
    return this.engine.queries.getChannelNamesByBranchName(ctx, {
      name: branchName,
      appId: pgAppId,
    });
  }

  async getChannels(
    ctx: AbortSignal,
    appId: string,
  ): Promise<ChannelMapping[]> {
    const pgAppId = uuidParam(appId);
    let appChannels;
    try {
      appChannels = await this.engine.queries.getChannelsByAppId(
        ctx,
        pgAppId,
      );
    } catch (err) {
      throw errorf("failed to retrieve channels from database: %w", err);
    }
    appChannels = appChannels ?? [];
    const channels: ChannelMapping[] = new Array(appChannels.length);
    for (let i = 0; i < appChannels.length; i++) {
      const channel = appChannels[i];
      let branchIdPtr: string | null = null;
      if (channel.branchId !== null) {
        branchIdPtr = formatInt(channel.branchId, 10);
      }
      let createdAtStr: string | null = null;
      if (channel.createdAt !== null) {
        createdAtStr = formatRfc3339(timestamptzTime(channel.createdAt));
      }
      const mapping = new ChannelMapping({
        releaseChannelName: channel.name,
        releaseChannelId: formatInt(channel.id, 10),
        branchName: channel.branchName,
        branchId: branchIdPtr,
        createdAt: createdAtStr,
        branchCurrentUpdate: branchUpdateState(
          channel.branchCurrentRuntimeVersion,
          channel.branchCurrentCommitHash,
          channel.branchCurrentUpdateCreatedAt,
          channel.branchCurrentRolloutPercentage,
        ),
        rolloutBranchCurrentUpdate: branchUpdateState(
          channel.rolloutBranchCurrentRuntimeVersion,
          channel.rolloutBranchCurrentCommitHash,
          channel.rolloutBranchCurrentUpdateCreatedAt,
          channel.rolloutBranchCurrentRolloutPercentage,
        ),
        branchSurfing: new BranchSurfing({
          enabled: channel.branchSurfingEnabled,
          pattern: channel.branchSurfingPattern,
        }),
      });
      if (
        channel.rolloutId !== null &&
        channel.branchName !== null &&
        channel.rolloutBranchName !== null &&
        channel.rolloutPercentage !== null
      ) {
        mapping.rollout = new ChannelRollout({
          id: uuidString(channel.rolloutId),
          channelName: channel.name,
          defaultBranchName: channel.branchName,
          rolloutBranchName: channel.rolloutBranchName,
          percentage: BigInt(channel.rolloutPercentage),
          createdAt: formatRfc3339(timestamptzTime(channel.rolloutCreatedAt)),
          updatedAt: formatRfc3339(timestamptzTime(channel.rolloutUpdatedAt)),
        });
      }
      channels[i] = mapping;
    }
    return channels;
  }

  async getBranchSurfing(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<BranchSurfing | null> {
    const pgAppId = uuidParam(appId);
    let row;
    try {
      row = await this.engine.queries.getChannelBranchSurfing(ctx, {
        appId: pgAppId,
        name: channelName,
      });
    } catch (err) {
      // An unknown channel is a 404 for the caller, not a server error; match
      // GetChannelBranchMapping's (nil, nil).
      if (errorsIs(err, errNoRows)) {
        return null;
      }
      throw errorf(
        "failed to retrieve channel branch surfing from database: %w",
        err,
      );
    }
    return new BranchSurfing({
      enabled: row.branchSurfingEnabled,
      pattern: row.branchSurfingPattern,
    });
  }

  async setBranchSurfing(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
    surfing: BranchSurfing,
  ): Promise<void> {
    const pgAppId = uuidParam(appId);
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateChannelBranchSurfing(
        ctx,
        {
          appId: pgAppId,
          name: channelName,
          branchSurfingEnabled: surfing.enabled,
          branchSurfingPattern: surfing.pattern,
        },
      );
    } catch (err) {
      throw errorf(
        "failed to update channel branch surfing in database: %w",
        err,
      );
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({
        resource: "channel",
        identifier: sprintf("%s (appId: %s)", channelName, appId),
      });
    }
  }

  async getUpdatesByRunTimeVersionAndBranchName(
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    branchName: string,
  ): Promise<GetUpdatesByByBranchNameAndRuntimeVersionRow[] | null> {
    const pgAppId = uuidParam(appId);
    return this.engine.queries.getUpdatesByByBranchNameAndRuntimeVersion(
      ctx,
      {
        id: pgAppId,
        version: runtimeVersion,
        name: branchName,
      },
    );
  }

  async getChannelBranchMapping(
    ctx: AbortSignal,
    appId: string,
    channelName: string,
  ): Promise<ChannelResolution | null> {
    const pgAppId = uuidParam(appId);
    let mapping;
    try {
      mapping = await this.engine.queries.getChannelBranchMapping(ctx, {
        appId: pgAppId,
        name: channelName,
      });
    } catch (err) {
      // An unknown channel, or one left unmapped, is a 404 for the caller, not a
      // server error; match the bucket backend's (nil, nil) so ResolveUpdateForDevice's
      // nil-check works in DB mode too.
      if (errorsIs(err, errNoRows)) {
        return null;
      }
      throw errorf(
        "failed to retrieve channel mapping from database: %w",
        err,
      );
    }
    const mappingStr = formatInt(mapping.id, 10);
    const result = new ChannelResolution({
      id: mappingStr,
      branchName: mapping.branchName,
    });
    if (
      mapping.rolloutId !== null &&
      mapping.rolloutBranchName !== null &&
      mapping.rolloutPercentage !== null
    ) {
      result.rollout = new ChannelRolloutInfo({
        id: uuidString(mapping.rolloutId),
        branchName: mapping.rolloutBranchName,
        percentage: BigInt(mapping.rolloutPercentage),
      });
    }
    return result;
  }
}

export function newPostgresChannelRepository(
  engine: Engine,
): PostgresChannelRepository {
  return new PostgresChannelRepository(engine);
}
