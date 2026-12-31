// Port of internal/repository/branch_postgres.go.
// TODO(port): internal/database/database.ts, the generated
// internal/database/postgres/pgdb layer (database shard) and
// internal/types/types.ts (types shard) are not yet merged into this
// base; see blob_postgres.ts for the database shard contract.
// Import paths are the Go signatures' paths.

import {
  isForeignKeyViolation,
  isNoRows,
  isUniqueViolation,
  type Engine,
} from "../database/database.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { formatInt, strconvParseInt } from "../gostd/strconv.ts";
import {
  BranchMapping,
  BranchUpdateState,
  RuntimeVersionWithStats,
  SurfableBranch,
  UpdateRef,
  type Platform,
} from "../types/types.ts";
import {
  ErrBranchProtected,
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
} from "./errors.ts";
import {
  formatRfc3339,
  uuidParam,
  timestamptzTime,
} from "./pgtypes.ts";

export class PostgresBranchRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async insertBranch(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<bigint> {
    let insertedId: bigint;
    try {
      insertedId = await this.engine.queries.insertBranch(ctx, {
        appId: uuidParam(appId),
        name: branchName,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ErrResourceAlreadyExists({
          resource: "branch",
          identifier: branchName,
        });
      }
      throw err;
    }
    return insertedId;
  }

  async getUpdateRefsByBranchName(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<UpdateRef[]> {
    const rows =
      (await this.engine.queries.getUpdatesMetadataByBranchName(ctx, {
        name: branchName,
        appId: uuidParam(appId),
      })) ?? [];
    const refs: UpdateRef[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      refs[i] = new UpdateRef({
        id: row.id,
        runtimeVersion: row.runtimeVersion,
      });
    }
    return refs;
  }

  async deleteBranchByName(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<void> {
    const pgAppId = uuidParam(appId);
    const commandTag = await this.engine.queries.deleteBranchByName(ctx, {
      name: branchName,
      appId: pgAppId,
    });
    if (commandTag.rowsAffected() === 0n) {
      // The DELETE refuses protected branches inside the statement, so a miss is
      // either that refusal or a missing branch; the follow-up read picks the right error.
      let protectedBranch: boolean;
      try {
        protectedBranch = await this.engine.queries.isBranchProtected(ctx, {
          appId: pgAppId,
          name: branchName,
        });
      } catch (protErr) {
        if (isNoRows(protErr)) {
          throw new ErrResourceNotFound({
            resource: "branch",
            identifier: sprintf("name: %s, appId: %s", branchName, appId),
          });
        }
        throw errorf(
          "failed to check branch protection after a refused delete: %w",
          protErr,
        );
      }
      if (protectedBranch) {
        throw new ErrBranchProtected({ branchName });
      }
      throw new ErrResourceNotFound({
        resource: "branch",
        identifier: sprintf("name: %s, appId: %s", branchName, appId),
      });
    }
  }

  async getSurfableBranches(
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<SurfableBranch[]> {
    const pgAppId = uuidParam(appId);
    let rows;
    try {
      rows = await this.engine.queries.getSurfableBranches(ctx, {
        appId: pgAppId,
        version: runtimeVersion,
        platform,
      });
    } catch (err) {
      throw errorf(
        "failed to retrieve surfable branches from database: %w",
        err,
      );
    }
    rows = rows ?? [];
    const branches: SurfableBranch[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      branches[i] = new SurfableBranch({
        name: row.branchName,
        // Go: row.LastUpdateAt.Time.UTC().Format(time.RFC3339).
        lastUpdateAt: formatRfc3339(timestamptzTime(row.lastUpdateAt)),
      });
    }
    return branches;
  }

  async getBranches(
    ctx: AbortSignal,
    appId: string,
  ): Promise<BranchMapping[]> {
    const pgAppId = uuidParam(appId);
    let appBranches;
    try {
      appBranches = await this.engine.queries.getBranchesByAppId(
        ctx,
        pgAppId,
      );
    } catch (err) {
      throw errorf("failed to retrieve branches from database: %w", err);
    }
    appBranches = appBranches ?? [];
    const branches: BranchMapping[] = new Array(appBranches.length);
    for (let i = 0; i < appBranches.length; i++) {
      const branch = appBranches[i];
      let createdAtStr: string | null = null;
      if (branch.createdAt !== null) {
        createdAtStr = formatRfc3339(timestamptzTime(branch.createdAt));
      }
      const branchIdStr = formatInt(branch.id, 10);
      branches[i] = new BranchMapping({
        branchName: branch.name,
        branchId: branchIdStr,
        releaseChannel: branch.channelName,
        createdAt: createdAtStr,
        protected: branch.protected,
        currentUpdate: branchUpdateState(
          branch.currentRuntimeVersion,
          branch.currentCommitHash,
          branch.currentUpdateCreatedAt,
          branch.currentRolloutPercentage,
        ),
      });
    }
    return branches;
  }

  async upsertBranchAndRuntimeVersion(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<void> {
    try {
      await this.insertBranch(ctx, appId, branchName);
    } catch (err) {
      if (!(err instanceof ErrResourceAlreadyExists)) {
        throw errorf("failed to upsert branch: %w", err);
      }
    }
    try {
      await this.createRuntimeVersion(ctx, appId, runtimeVersion);
    } catch (err) {
      if (!(err instanceof ErrResourceAlreadyExists)) {
        throw errorf("failed to upsert runtime version: %w", err);
      }
    }
  }

  async getRuntimeVersionsWithUpdateStats(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<RuntimeVersionWithStats[]> {
    const pgAppId = uuidParam(appId);
    let rows;
    try {
      rows = await this.engine.queries.getRuntimeVersionsWithUpdateCount(
        ctx,
        {
          appId: pgAppId,
          name: branchName,
        },
      );
    } catch (err) {
      throw errorf(
        "failed to retrieve runtime versions with update stats from database: %w",
        err,
      );
    }
    rows = rows ?? [];
    const runtimeVersions: RuntimeVersionWithStats[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const lastUpdatedAtStr = row.updatedAt !== null
        ? formatRfc3339(timestamptzTime(row.updatedAt))
        : "";
      const createdAtStr = row.createdAt !== null
        ? formatRfc3339(timestamptzTime(row.createdAt))
        : "";
      const runtimeVersion = new RuntimeVersionWithStats({
        runtimeVersion: row.version,
        lastUpdatedAt: lastUpdatedAtStr,
        createdAt: createdAtStr,
        numberOfUpdates: row.updateCount,
      });
      // sqlc cannot type an aggregate subquery, so RolloutPercentage comes
      // back as interface{}: pgx yields int32 for a value, nil for SQL NULL.
      // The generated layer carries that as unknown; only a number
      // (the int32) counts, anything else leaves the rollout unset,
      // exactly Go's type assertion.
      if (typeof row.rolloutPercentage === "number") {
        runtimeVersion.activeRollout = true;
        runtimeVersion.rolloutPercentage = BigInt(row.rolloutPercentage);
      }
      runtimeVersions[i] = runtimeVersion;
    }
    return runtimeVersions;
  }

  async updateChannelBranchMapping(
    ctx: AbortSignal,
    appId: string,
    channelId: string,
    branchId: string,
  ): Promise<void> {
    let channelIdInt: bigint;
    try {
      channelIdInt = strconvParseInt(channelId, 10, 64);
    } catch (err) {
      throw errorf("invalid channel ID: %w", err);
    }
    let branchIdInt: bigint;
    try {
      branchIdInt = strconvParseInt(branchId, 10, 64);
    } catch (err) {
      throw errorf("invalid branch ID: %w", err);
    }
    const pgAppId = uuidParam(appId);
    let commandTag;
    try {
      commandTag = await this.engine.queries.updateChannelBranchMapping(
        ctx,
        {
          appId: pgAppId,
          branchId: branchIdInt,
          id: channelIdInt,
        },
      );
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        throw new ErrResourceNotFound({
          resource: "branch",
          identifier: sprintf("%s (appId: %s)", branchId, appId),
        });
      }
      throw errorf(
        "failed to update channel-branch mapping in database: %w",
        err,
      );
    }
    if (commandTag.rowsAffected() === 0n) {
      throw new ErrResourceNotFound({
        resource: "channel",
        identifier: sprintf("%s (appId: %s)", channelId, appId),
      });
    }
  }

  async createRuntimeVersion(
    ctx: AbortSignal,
    appId: string,
    version: string,
  ): Promise<bigint> {
    const pgAppId = uuidParam(appId);
    try {
      await this.engine.queries.insertRuntimeVersion(ctx, {
        appId: pgAppId,
        version,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ErrResourceAlreadyExists({
          resource: "runtime version",
          identifier: sprintf("%s (appId: %s)", version, appId),
        });
      }
      throw errorf(
        "failed to create runtime version in database: %w",
        err,
      );
    }
    return 0n;
  }

  async getBranchByName(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
  ): Promise<bigint> {
    const pgAppId = uuidParam(appId);
    return this.engine.queries.getBranchByName(ctx, {
      name: branchName,
      appId: pgAppId,
    });
  }
}

export function branchUpdateState(
  runtimeVersion: string | null,
  commitHash: string | null,
  createdAt: bigint | null,
  rolloutPercentage: number | null,
): BranchUpdateState | null {
  if (runtimeVersion === null || commitHash === null || createdAt === null) {
    return null;
  }
  let percentage: bigint | null = null;
  if (rolloutPercentage !== null) {
    percentage = BigInt(rolloutPercentage);
  }
  return new BranchUpdateState({
    runtimeVersion,
    commitHash,
    createdAt: formatRfc3339(createdAt),
    rolloutPercentage: percentage,
  });
}

export function newPostgresBranchRepository(
  engine: Engine,
): PostgresBranchRepository {
  return new PostgresBranchRepository(engine);
}
