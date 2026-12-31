// Executed SQL from the sqlc-generated constants.
export const insertChannel = `-- name: InsertChannel :one
INSERT INTO channels (app_id, branch_id, name)
VALUES ($1, $2, $3)
RETURNING id
`

export const deleteChannelByName = `-- name: DeleteChannelByName :execresult
DELETE FROM channels
WHERE name = $1 AND app_id = $2
`

export const getChannelNamesByBranchName = `-- name: GetChannelNamesByBranchName :many
SELECT c.name
FROM channels c
INNER JOIN branches b ON c.branch_id = b.id AND b.app_id = c.app_id
WHERE b.name = $1 AND b.app_id = $2
ORDER BY c.created_at ASC
`

export const getChannelsByAppId = `-- name: GetChannelsByAppID :many
WITH latest_runtime AS (
    SELECT DISTINCT ON (u.branch_id)
        u.branch_id,
        u.runtime_version_id,
        rv.version
    FROM updates u
    JOIN branches b ON b.id = u.branch_id
    JOIN runtime_versions rv ON rv.id = u.runtime_version_id
    WHERE b.app_id = $1 AND u.checked_at IS NOT NULL
    ORDER BY u.branch_id, rv.created_at DESC, rv.id DESC
),
current_updates AS (
    SELECT DISTINCT ON (u.branch_id)
        u.branch_id,
        lr.version AS runtime_version,
        u.commit_hash,
        u.created_at,
        u.rollout_percentage
    FROM latest_runtime lr
    JOIN updates u
      ON u.branch_id = lr.branch_id
     AND u.runtime_version_id = lr.runtime_version_id
    WHERE u.checked_at IS NOT NULL
    ORDER BY
        u.branch_id,
        (u.rollout_percentage IS NOT NULL) DESC,
        u.created_at DESC,
        u.id DESC
)
SELECT channels.id, channels.app_id, channels.branch_id, channels.name, channels.created_at, channels.branch_surfing_enabled, channels.branch_surfing_pattern, branches.name as branch_name,
    cr.id AS rollout_id,
    rb.name AS rollout_branch_name,
    cr.percentage AS rollout_percentage,
    cr.created_at AS rollout_created_at,
    cr.updated_at AS rollout_updated_at,
    bcu.runtime_version AS branch_current_runtime_version,
    bcu.commit_hash AS branch_current_commit_hash,
    bcu.created_at AS branch_current_update_created_at,
    bcu.rollout_percentage AS branch_current_rollout_percentage,
    rcu.runtime_version AS rollout_branch_current_runtime_version,
    rcu.commit_hash AS rollout_branch_current_commit_hash,
    rcu.created_at AS rollout_branch_current_update_created_at,
    rcu.rollout_percentage AS rollout_branch_current_rollout_percentage
FROM channels
LEFT JOIN branches ON channels.branch_id = branches.id AND branches.app_id = channels.app_id
LEFT JOIN channel_rollouts cr ON cr.channel_id = channels.id
LEFT JOIN branches rb ON cr.rollout_branch_id = rb.id
LEFT JOIN current_updates bcu ON bcu.branch_id = channels.branch_id
LEFT JOIN current_updates rcu ON rcu.branch_id = cr.rollout_branch_id
WHERE channels.app_id = $1
ORDER BY channels.created_at ASC
`

export const getChannelBranchSurfing = `-- name: GetChannelBranchSurfing :one
SELECT branch_surfing_enabled, branch_surfing_pattern
FROM channels
WHERE app_id = $1 AND name = $2
`

export const updateChannelBranchSurfing = `-- name: UpdateChannelBranchSurfing :execresult
UPDATE channels
SET branch_surfing_enabled = $3, branch_surfing_pattern = $4
WHERE app_id = $1 AND name = $2
`

export const getUpdatesByByBranchNameAndRuntimeVersion = `-- name: GetUpdatesByByBranchNameAndRuntimeVersion :many
SELECT u.id, u.update_uuid, u.update_type, u.created_at, u.commit_hash, u.platform, u.message, u.checked_at, u.rollout_percentage, u.control_update_id, u.publish_group
FROM updates u
JOIN runtime_versions rv ON u.runtime_version_id = rv.id
JOIN branches b ON u.branch_id = b.id
JOIN apps a ON b.app_id = a.id
WHERE a.id = $1\x20
  AND rv.version = $2\x20
  AND b.name = $3
  AND u.checked_at IS NOT NULL
ORDER BY u.created_at DESC
`

export const getChannelBranchMapping = `-- name: GetChannelBranchMapping :one
SELECT c.id, b.name AS branch_name,
    cr.id AS rollout_id,
    rb.name AS rollout_branch_name,
    cr.percentage AS rollout_percentage
FROM channels c
JOIN branches b ON c.branch_id = b.id AND b.app_id = c.app_id
LEFT JOIN channel_rollouts cr ON cr.channel_id = c.id
LEFT JOIN branches rb ON cr.rollout_branch_id = rb.id
WHERE c.app_id = $1 AND c.name = $2
`

export interface RequestContext {
  readonly signal: AbortSignal;
  readonly values?: ReadonlyMap<unknown, unknown>;
}

// Finite values arrive as RFC3339Nano text with their offset. For
// "infinity" and "-infinity", pgtype marks the value valid but leaves
// its Time field at Go's zero time.
type Timestamptz = string | null;

interface BranchUpdateState {
  runtimeVersion: string;
  commitHash: string;
  createdAt: string;
  rolloutPercentage: bigint | null;
}

interface ChannelRollout {
  id: string;
  channelName: string;
  defaultBranchName: string;
  rolloutBranchName: string;
  percentage: bigint;
  createdAt: string;
  updatedAt: string;
}

interface BranchSurfing {
  enabled: boolean;
  pattern: string;
}

interface ChannelMapping {
  releaseChannelName: string;
  releaseChannelId: string;
  branchName: string | null;
  branchId: string | null;
  createdAt: string | null;
  branchCurrentUpdate: BranchUpdateState | null;
  rolloutBranchCurrentUpdate: BranchUpdateState | null;
  rollout: ChannelRollout | null;
  branchSurfing: BranchSurfing | null;
}

interface ChannelRolloutInfo {
  id: string;
  branchName: string;
  percentage: bigint;
}

interface ChannelResolution {
  id: string;
  branchName: string;
  rollout: ChannelRolloutInfo | null;
}

export interface GetChannelsByAppIdRow {
  id: bigint;
  appId: string | null;
  branchId: bigint | null;
  name: string;
  createdAt: Timestamptz;
  branchSurfingEnabled: boolean;
  branchSurfingPattern: string;
  branchName: string | null;
  rolloutId: string | null;
  rolloutBranchName: string | null;
  rolloutPercentage: number | null;
  rolloutCreatedAt: Timestamptz;
  rolloutUpdatedAt: Timestamptz;
  branchCurrentRuntimeVersion: string | null;
  branchCurrentCommitHash: string | null;
  branchCurrentUpdateCreatedAt: Timestamptz;
  branchCurrentRolloutPercentage: number | null;
  rolloutBranchCurrentRuntimeVersion: string | null;
  rolloutBranchCurrentCommitHash: string | null;
  rolloutBranchCurrentUpdateCreatedAt: Timestamptz;
  rolloutBranchCurrentRolloutPercentage: number | null;
}

interface GetChannelBranchSurfingRow {
  branchSurfingEnabled: boolean;
  branchSurfingPattern: string;
}

export interface GetUpdatesByByBranchNameAndRuntimeVersionRow {
  id: bigint;
  updateUuid: string | null;
  updateType: number;
  createdAt: Timestamptz;
  commitHash: string;
  platform: string;
  message: string | null;
  checkedAt: Timestamptz;
  rolloutPercentage: number | null;
  controlUpdateId: bigint | null;
  publishGroup: string | null;
}

interface GetChannelBranchMappingRow {
  id: bigint;
  branchName: string;
  rolloutId: string | null;
  rolloutBranchName: string | null;
  rolloutPercentage: number | null;
}

interface QueryContract {
  [insertChannel]: { params: [appId: string | null, branchId: bigint | null, name: string]; result: bigint };
  [deleteChannelByName]: { params: [name: string, appId: string | null]; result: bigint };
  [getChannelNamesByBranchName]: { params: [name: string, appId: string | null]; result: string[] | null };
  [getChannelsByAppId]: { params: [appId: string | null]; result: GetChannelsByAppIdRow[] | null };
  [getChannelBranchSurfing]: { params: [appId: string | null, name: string]; result: GetChannelBranchSurfingRow };
  [updateChannelBranchSurfing]: { params: [appId: string | null, name: string, enabled: boolean, pattern: string]; result: bigint };
  [getUpdatesByByBranchNameAndRuntimeVersion]: { params: [id: string | null, version: string, name: string]; result: GetUpdatesByByBranchNameAndRuntimeVersionRow[] | null };
  [getChannelBranchMapping]: { params: [appId: string | null, name: string]; result: GetChannelBranchMappingRow };
}

export interface QueryExecutor {
  // TODO(port): generated query executor and runtime driver, including cancellation and RowsAffected (PORTING D-4 / G-06)
  // TODO(port): generated timestamptz representation per column (PORTING D-13)
  execute<Sql extends keyof QueryContract>(
    ctx: RequestContext,
    sql: Sql,
    params: QueryContract[Sql]["params"],
  ): Promise<QueryContract[Sql]["result"]>;
}

interface PortErrorShape extends Error {
  readonly code: string;
  readonly causes: unknown[];
}

interface ResourceError<Code extends string> extends PortErrorShape {
  readonly code: Code;
  readonly resource: string;
  readonly identifier: string;
}

export interface ChannelPostgresDependencies {
  // TODO(port): repository.ToPgUUID and its nullable query parameter mapping (PORTING D-4 / G-06)
  toPgUuid(id: string): string | null;
  // TODO(port): database.IsUniqueViolation and pgx.ErrNoRows (PORTING D-4 / G-06)
  isUniqueViolation(err: unknown): boolean;
  readonly errNoRows: Error;
  // TODO(port): shared PortError wrapping/traversal and repository error types (PORTING D-1)
  errorsIs(err: unknown, target: Error): boolean;
  wrapError(message: string, cause: unknown): PortErrorShape;
  errResourceAlreadyExists(resource: string, identifier: string): ResourceError<"ErrResourceAlreadyExists">;
  errResourceNotFound(resource: string, identifier: string): ResourceError<"ErrResourceNotFound">;
  // TODO(port): repository.branchUpdateState (PORTING D-13 / §8)
  branchUpdateState(
    runtimeVersion: string | null,
    commitHash: string | null,
    createdAt: Timestamptz,
    rolloutPercentage: number | null,
  ): BranchUpdateState | null;
}

export class PostgresChannelRepository {
  private readonly engine: QueryExecutor;
  private readonly deps: ChannelPostgresDependencies;

  constructor(engine: QueryExecutor, deps: ChannelPostgresDependencies) {
    this.engine = engine;
    this.deps = deps;
  }

  async insertChannel(ctx: RequestContext, appId: string, branchId: bigint | null, channelName: string): Promise<bigint> {
    const pgAppId = this.deps.toPgUuid(appId);
    try {
      return await this.engine.execute(ctx, insertChannel, [pgAppId, branchId, channelName]);
    } catch (err) {
      if (this.deps.isUniqueViolation(err)) {
        throw this.deps.errResourceAlreadyExists("channel", `${channelName} (appId: ${appId})`);
      }
      throw this.deps.wrapError(`failed to create channel in database: ${errorMessage(err)}`, err);
    }
  }

  async deleteChannel(ctx: RequestContext, channelName: string, appId: string): Promise<void> {
    const pgAppId = this.deps.toPgUuid(appId);
    let commandTag: bigint;
    try {
      commandTag = await this.engine.execute(ctx, deleteChannelByName, [channelName, pgAppId]);
    } catch (err) {
      throw this.deps.wrapError(`failed to delete channel from database: ${errorMessage(err)}`, err);
    }
    if (commandTag === 0n) {
      throw this.deps.errResourceNotFound("channel", `${channelName} (appId: ${appId})`);
    }
  }

  getChannelNameByBranchName(ctx: RequestContext, appId: string, branchName: string): Promise<string[] | null> {
    const pgAppId = this.deps.toPgUuid(appId);
    return this.engine.execute(ctx, getChannelNamesByBranchName, [branchName, pgAppId]);
  }

  async getChannels(ctx: RequestContext, appId: string): Promise<ChannelMapping[]> {
    const pgAppId = this.deps.toPgUuid(appId);
    let appChannels: GetChannelsByAppIdRow[] | null;
    try {
      appChannels = await this.engine.execute(ctx, getChannelsByAppId, [pgAppId]);
    } catch (err) {
      throw this.deps.wrapError(`failed to retrieve channels from database: ${errorMessage(err)}`, err);
    }
    const channels: ChannelMapping[] = [];
    for (const channel of appChannels ?? []) {
      let branchIdPtr = null;
      if (channel.branchId !== null) {
        branchIdPtr = channel.branchId.toString(10);
      }
      let createdAtStr = null;
      if (channel.createdAt !== null) {
        createdAtStr = formatRfc3339(channel.createdAt);
      }
      const mapping: ChannelMapping = {
        releaseChannelName: channel.name,
        releaseChannelId: channel.id.toString(10),
        branchName: channel.branchName,
        branchId: branchIdPtr,
        createdAt: createdAtStr,
        branchCurrentUpdate: this.deps.branchUpdateState(
          channel.branchCurrentRuntimeVersion,
          channel.branchCurrentCommitHash,
          channel.branchCurrentUpdateCreatedAt,
          channel.branchCurrentRolloutPercentage,
        ),
        rolloutBranchCurrentUpdate: this.deps.branchUpdateState(
          channel.rolloutBranchCurrentRuntimeVersion,
          channel.rolloutBranchCurrentCommitHash,
          channel.rolloutBranchCurrentUpdateCreatedAt,
          channel.rolloutBranchCurrentRolloutPercentage,
        ),
        rollout: null,
        branchSurfing: {
          enabled: channel.branchSurfingEnabled,
          pattern: channel.branchSurfingPattern,
        },
      };
      if (channel.rolloutId !== null && channel.branchName !== null && channel.rolloutBranchName !== null && channel.rolloutPercentage !== null) {
        mapping.rollout = {
          id: channel.rolloutId,
          channelName: channel.name,
          defaultBranchName: channel.branchName,
          rolloutBranchName: channel.rolloutBranchName,
          percentage: BigInt(channel.rolloutPercentage),
          createdAt: formatRfc3339(channel.rolloutCreatedAt),
          updatedAt: formatRfc3339(channel.rolloutUpdatedAt),
        };
      }
      channels.push(mapping);
    }
    return channels;
  }

  async getBranchSurfing(ctx: RequestContext, appId: string, channelName: string): Promise<BranchSurfing | null> {
    const pgAppId = this.deps.toPgUuid(appId);
    let row: GetChannelBranchSurfingRow;
    try {
      row = await this.engine.execute(ctx, getChannelBranchSurfing, [pgAppId, channelName]);
    } catch (err) {
      // An unknown channel is a 404 for the caller, not a server error; match
      // GetChannelBranchMapping's (nil, nil).
      if (this.deps.errorsIs(err, this.deps.errNoRows)) {
        return null;
      }
      throw this.deps.wrapError(`failed to retrieve channel branch surfing from database: ${errorMessage(err)}`, err);
    }
    return {
      enabled: row.branchSurfingEnabled,
      pattern: row.branchSurfingPattern,
    };
  }

  async setBranchSurfing(ctx: RequestContext, appId: string, channelName: string, surfing: BranchSurfing): Promise<void> {
    const pgAppId = this.deps.toPgUuid(appId);
    let commandTag: bigint;
    try {
      commandTag = await this.engine.execute(ctx, updateChannelBranchSurfing, [pgAppId, channelName, surfing.enabled, surfing.pattern]);
    } catch (err) {
      throw this.deps.wrapError(`failed to update channel branch surfing in database: ${errorMessage(err)}`, err);
    }
    if (commandTag === 0n) {
      throw this.deps.errResourceNotFound("channel", `${channelName} (appId: ${appId})`);
    }
  }

  getUpdatesByRunTimeVersionAndBranchName(
    ctx: RequestContext,
    appId: string,
    runtimeVersion: string,
    branchName: string,
  ): Promise<GetUpdatesByByBranchNameAndRuntimeVersionRow[] | null> {
    const pgAppId = this.deps.toPgUuid(appId);
    return this.engine.execute(ctx, getUpdatesByByBranchNameAndRuntimeVersion, [pgAppId, runtimeVersion, branchName]);
  }

  async getChannelBranchMapping(ctx: RequestContext, appId: string, channelName: string): Promise<ChannelResolution | null> {
    const pgAppId = this.deps.toPgUuid(appId);
    let mapping: GetChannelBranchMappingRow;
    try {
      mapping = await this.engine.execute(ctx, getChannelBranchMapping, [pgAppId, channelName]);
    } catch (err) {
      // An unknown channel, or one left unmapped, is a 404 for the caller, not a
      // server error; match the bucket backend's (nil, nil) so ResolveUpdateForDevice's
      // nil-check works in DB mode too.
      if (this.deps.errorsIs(err, this.deps.errNoRows)) {
        return null;
      }
      throw this.deps.wrapError(`failed to retrieve channel mapping from database: ${errorMessage(err)}`, err);
    }
    const mappingStr = mapping.id.toString(10);
    const result: ChannelResolution = {
      id: mappingStr,
      branchName: mapping.branchName,
      rollout: null,
    };
    if (mapping.rolloutId !== null && mapping.rolloutBranchName !== null && mapping.rolloutPercentage !== null) {
      result.rollout = {
        id: mapping.rolloutId,
        branchName: mapping.rolloutBranchName,
        percentage: BigInt(mapping.rolloutPercentage),
      };
    }
    return result;
  }
}

export function newPostgresChannelRepository(engine: QueryExecutor, deps: ChannelPostgresDependencies): PostgresChannelRepository {
  return new PostgresChannelRepository(engine, deps);
}

function formatRfc3339(time: Timestamptz): string {
  if (time === null || time === "infinity" || time === "-infinity") {
    return "0001-01-01T00:00:00Z";
  }
  return time.replace(/\.[0-9]+/, "").replace(/[+-]00:00$/, "Z");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
