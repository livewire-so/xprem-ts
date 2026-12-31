// Port of internal/repository/update_postgres.go.
// TODO(port): internal/database/database.ts, the generated
// internal/database/postgres/pgdb layer (database shard),
// internal/types/types.ts (types shard) and
// internal/update/updates.ts (bucket shard) are not yet merged into
// this base; see blob_postgres.ts for the database shard contract. Go's embedded Queries promotion (s.engine.InsertUpdate)
// flattens to engine.queries.* here. Import paths are the Go
// signatures' paths.

import { convertSHA256HashToUUID } from "../crypto/crypto.ts";
import { isNoRows, type Engine } from "../database/database.ts";
import type {
  GetUpdateByBranchNameAndRuntimeRow,
  GetUpdateFeedRow,
} from "../database/postgres/pgdb/queries.sql.ts";
import { errorf } from "../gostd/fmt.ts";
import { formatInt, strconvParseInt } from "../gostd/strconv.ts";
import { stringFromUtf8 } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { errorsIs } from "../types/errors.ts";
import {
  ConfigFile,
  PublishGroupItem,
  PublishGroupMember,
  PublishGroupUpdateItem,
  PublishGroupsPage,
  ShapedAsset,
  Update,
  UpdateAssetMapping,
  UpdateDetails,
  UpdateFeedItem,
  UpdateItem,
  UpdateStoredMetadata,
  UpdateWithRollout,
  UpdatesPage,
  normalUpdate,
  rollback,
  type Platform,
  type UpdateFeedQuery,
  type UpdateType,
} from "../types/types.ts";
import {
  errUpdateMetadataMissing,
  getExpoConfig,
  getMetadata,
} from "../update/updates.ts";
import {
  ErrResourceNotFound,
  errPublishBlockedByActiveRollout,
  errRolloutSupersededByNewerUpdate,
  indexPanic,
  makeSliceCapPanic,
  sliceBoundsPanic,
} from "./errors.ts";
import {
  PgUUID,
  formatRfc3339,
  toInt32,
  uuidParam,
  uuidParamPtr,
  uuidString,
  timestamptzTime,
  timestamptzParam,
} from "./pgtypes.ts";

export class PostgresUpdateRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async getUpdateDetails(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<UpdateDetails> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let update: GetUpdateByBranchNameAndRuntimeRow;
    try {
      update = await this.getUpdateByBranchNameAndRuntime(
        ctx,
        appId,
        updateIdInt,
        branchName,
        runtimeVersion,
      );
    } catch (err) {
      throw errorf(
        "failed to retrieve update by ID from database: %w",
        err,
      );
    }
    let expoConfig: Uint8Array;
    try {
      expoConfig = await getExpoConfig(
        ctx,
        new Update({
          branch: update.branchName,
          runtimeVersion: update.runtimeVersion,
          updateId: formatInt(update.id, 10),
          createdAt: timestamptzTime(update.createdAt),
          appId,
        }),
      );
    } catch (err) {
      throw errorf("failed to get expo config for update: %w", err);
    }
    const messageStr = update.message ?? "";
    let updateUUID = "Rollback to embedded";
    if (BigInt(update.updateType) !== rollback) {
      updateUUID = uuidString(update.updateUuid);
    }
    const details = new UpdateDetails({
      updateUUID,
      updateId: formatInt(update.id, 10),
      createdAt: formatRfc3339(timestamptzTime(update.createdAt)),
      commitHash: update.commitHash,
      platform: update.platform as Platform,
      message: messageStr,
      type: BigInt(update.updateType),
      expoConfig: stringFromUtf8(expoConfig),
      sourcemapHash: update.sourcemapHash,
    });
    if (update.rolloutPercentage !== null) {
      details.rolloutPercentage = BigInt(update.rolloutPercentage);
    }
    if (update.controlUpdateId !== null) {
      details.controlUpdateId = formatInt(update.controlUpdateId, 10);
    }
    return details;
  }

  async getLatestUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<Update | null> {
    const pgAppId = uuidParam(appId);
    let row;
    try {
      row = await this.engine.queries.getLatestUpdate(ctx, {
        appId: pgAppId,
        name: branchName,
        version: runtimeVersion,
        platform,
      });
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve latest update from database: %w",
        err,
      );
    }
    return new Update({
      updateId: formatInt(row.id, 10),
      branch: branchName,
      runtimeVersion,
      createdAt: timestamptzTime(row.createdAt),
      appId,
    });
  }

  async getUpdateType(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateType> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    const pgAppId = uuidParam(update.appId);
    let updateTypeInt: number;
    try {
      updateTypeInt = await this.engine.queries.getUpdateType(ctx, {
        appId: pgAppId,
        id: updateIdInt,
        name: update.branch,
      });
    } catch (err) {
      throw errorf(
        "failed to retrieve update type from database: %w",
        err,
      );
    }
    return BigInt(updateTypeInt);
  }

  // IsUpdateValid reports whether an update is complete, based on whether
  // checked_at is set.
  async isUpdateValid(ctx: AbortSignal, update: Update): Promise<boolean> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let checkedAt: bigint | null;
    try {
      checkedAt = await this.engine.queries.getUpdateCheckedAt(ctx, {
        appId: uuidParam(update.appId),
        name: update.branch,
        id: updateIdInt,
      });
    } catch (err) {
      if (isNoRows(err)) {
        return false;
      }
      throw errorf(
        "failed to retrieve update checked state from database: %w",
        err,
      );
    }
    return checkedAt !== null;
  }

  async markUpdateAsChecked(
    ctx: AbortSignal,
    update: Update,
  ): Promise<void> {
    const pgAppId = uuidParam(update.appId);
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let rows: bigint;
    try {
      rows = await this.engine.queries.markUpdateAsChecked(ctx, {
        id: updateIdInt,
        appId: pgAppId,
        name: update.branch,
      });
    } catch (err) {
      throw errorf("failed to mark update as checked in database: %w", err);
    }
    if (rows === 0n) {
      // The conditional stamp refused: disambiguate on the row's own rollout state.
      let row: GetUpdateByBranchNameAndRuntimeRow;
      try {
        row = await this.engine.queries.getUpdateByBranchNameAndRuntime(
          ctx,
          {
            appId: pgAppId,
            id: updateIdInt,
            name: update.branch,
            version: update.runtimeVersion,
          },
        );
      } catch (lookupErr) {
        if (isNoRows(lookupErr)) {
          throw new ErrResourceNotFound({
            resource: "update",
            identifier: update.updateId,
          });
        }
        throw errorf(
          "failed to disambiguate refused update check: %w",
          lookupErr,
        );
      }
      if (row.rolloutPercentage !== null) {
        throw errRolloutSupersededByNewerUpdate;
      }
      throw errPublishBlockedByActiveRollout;
    }
  }

  async createUpdate(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
    publishGroup: string | null,
  ): Promise<Update> {
    const messagePtr: string | null = message === "" ? null : message;
    const pgAppId = uuidParam(appId);
    let row;
    try {
      row = await this.engine.queries.insertUpdate(ctx, {
        appId: pgAppId,
        id: updateId,
        name: branchName,
        version: runtimeVersion,
        updateType: toInt32(normalUpdate),
        platform,
        commitHash,
        message: messagePtr,
        publishGroup: uuidParamPtr(publishGroup),
      });
    } catch (err) {
      throw errorf("failed to insert update into database: %w", err);
    }
    return new Update({
      updateId: formatInt(row.id, 10),
      branch: row.branchName,
      runtimeVersion: row.runtimeVersion,
      createdAt: timestamptzTime(row.createdAt),
      appId,
    });
  }

  // ImportUpdate inserts an already-checked row; false when the row already
  // existed and was left untouched.
  async importUpdate(
    ctx: AbortSignal,
    params: ImportUpdateParams,
  ): Promise<boolean> {
    const messagePtr: string | null =
      params.message !== "" ? params.message : null;
    let rows: bigint;
    try {
      rows = await this.engine.queries.importUpdate(ctx, {
        id: params.updateId,
        appId: uuidParam(params.appId),
        name: params.branchName,
        version: params.runtimeVersion,
        updateType: toInt32(params.updateType),
        platform: params.platform,
        commitHash: params.commitHash,
        message: messagePtr,
        checkedAt: timestamptzParam(params.checkedAt),
        updateUuid: uuidParamPtr(params.updateUUID),
        createdAt: timestamptzParam(params.createdAt),
        publishGroup: uuidParamPtr(params.publishGroup),
        assetMapping: params.assetMapping,
      });
    } catch (err) {
      throw errorf("failed to import update into database: %w", err);
    }
    return rows > 0n;
  }

  async updateExists(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    updateId: bigint,
  ): Promise<boolean> {
    let exists: boolean;
    try {
      exists = await this.engine.queries.updateExistsOnBranch(ctx, {
        appId: uuidParam(appId),
        name: branchName,
        id: updateId,
      });
    } catch (err) {
      throw errorf("failed to check for an existing update: %w", err);
    }
    return exists;
  }

  async getUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update | null> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let update: GetUpdateByBranchNameAndRuntimeRow;
    try {
      update = await this.getUpdateByBranchNameAndRuntime(
        ctx,
        appId,
        updateIdInt,
        branchName,
        runtimeVersion,
      );
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve update by ID from database: %w",
        err,
      );
    }
    return new Update({
      updateId: formatInt(update.id, 10),
      branch: update.branchName,
      runtimeVersion: update.runtimeVersion,
      createdAt: timestamptzTime(update.createdAt),
      appId,
    });
  }

  // GetCheckedUpdate answers in one query what GetUpdate + IsUpdateValid answer
  // in two; it sits on the per-asset-download hot path.
  async getCheckedUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update | null> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let update: GetUpdateByBranchNameAndRuntimeRow;
    try {
      update = await this.getUpdateByBranchNameAndRuntime(
        ctx,
        appId,
        updateIdInt,
        branchName,
        runtimeVersion,
      );
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve update by ID from database: %w",
        err,
      );
    }
    if (update.checkedAt === null) {
      return null;
    }
    return new Update({
      updateId: formatInt(update.id, 10),
      branch: update.branchName,
      runtimeVersion: update.runtimeVersion,
      createdAt: timestamptzTime(update.createdAt),
      appId,
    });
  }

  async getUpdateByBranchNameAndRuntime(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
  ): Promise<GetUpdateByBranchNameAndRuntimeRow> {
    return this.engine.queries.getUpdateByBranchNameAndRuntime(ctx, {
      appId: uuidParam(appId),
      id: updateId,
      name: branchName,
      version: runtimeVersion,
    });
  }

  async getUpdatesByPublishGroup(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    publishGroup: string,
  ): Promise<PublishGroupMember[]> {
    let rows;
    try {
      rows = await this.engine.queries.getUpdatesByPublishGroup(ctx, {
        appId: uuidParam(appId),
        name: branchName,
        version: runtimeVersion,
        publishGroup: uuidParam(publishGroup),
      });
    } catch (err) {
      throw errorf(
        "failed to retrieve updates by publish group from database: %w",
        err,
      );
    }
    const members: PublishGroupMember[] = [];
    for (const row of rows ?? []) {
      members.push(
        new PublishGroupMember({
          updateId: formatInt(row.id, 10),
          platform: row.platform as Platform,
          commitHash: row.commitHash,
        }),
      );
    }
    return members;
  }

  async getPublishGroupsPage(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    cursor: bigint | null,
    limit: bigint,
  ): Promise<PublishGroupsPage> {
    let rows;
    try {
      rows = await this.engine.queries.getPublishGroupsPage(ctx, {
        appId: uuidParam(appId),
        branchName,
        runtimeVersion,
        beforeId: cursor,
        rowLimit: toInt32(limit + 1n),
      });
    } catch (err) {
      throw errorf("failed to retrieve publish groups: %w", err);
    }

    if (limit < -1n) {
      throw makeSliceCapPanic();
    }
    rows = rows ?? [];
    interface GroupWithCursor {
      item: PublishGroupItem;
      newestId: bigint;
    }
    const grouped: GroupWithCursor[] = [];
    const groupIndexes = new Map<string, number>();
    for (const row of rows) {
      const groupId = uuidString(row.publishGroup);
      let index = groupIndexes.get(groupId);
      if (index === undefined) {
        const message = row.message ?? "";
        index = grouped.length;
        groupIndexes.set(groupId, index);
        grouped.push({
          newestId: row.newestId,
          item: new PublishGroupItem({
            publishGroup: groupId,
            createdAt: formatRfc3339(timestamptzTime(row.createdAt)),
            commitHash: row.commitHash,
            message,
            platforms: [],
            updates: [],
          }),
        });
      }
      const group = grouped[index].item;
      const createdAt = formatRfc3339(timestamptzTime(row.createdAt));
      if (createdAt > group.createdAt) {
        group.createdAt = createdAt;
      }
      if (!(group.platforms ?? []).includes(row.platform)) {
        (group.platforms ??= []).push(row.platform);
      }
      (group.updates ??= []).push(
        new PublishGroupUpdateItem({
          updateId: formatInt(row.id, 10),
          createdAt,
          platform: row.platform as Platform,
          commitHash: row.commitHash,
        }),
      );
    }

    const hasMore = BigInt(grouped.length) > limit;
    if (hasMore && limit < 0n) {
      // Go: grouped = grouped[:limit] panics on a negative bound.
      throw sliceBoundsPanic(limit);
    }
    const page = hasMore ? grouped.slice(0, Number(limit)) : grouped;
    const items: PublishGroupItem[] = [];
    for (const group of page) {
      items.push(group.item);
    }
    let nextCursor: string | null = null;
    if (hasMore) {
      if (page.length === 0) {
        // limit=0 with rows present: Go reads grouped[len-1].
        throw indexPanic(-1n);
      }
      nextCursor = formatInt(page[page.length - 1].newestId, 10);
    }
    return new PublishGroupsPage({ items, nextCursor });
  }

  async getUpdatesByRunTimeVersionAndBranchName(
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: bigint,
  ): Promise<UpdatesPage> {
    const pgAppId = uuidParam(appId);
    let rows;
    try {
      rows =
        await this.engine.queries.getUpdatesPageByBranchNameAndRuntimeVersion(
          ctx,
          {
            appId: pgAppId,
            runtimeVersion,
            branchName,
            beforeId: cursor,
            rowLimit: toInt32(limit + 1n),
          },
        );
    } catch (err) {
      throw errorf(
        "failed to retrieve updates by runtime version and branch name from database: %w",
        err,
      );
    }
    rows = rows ?? [];
    const hasMore = BigInt(rows.length) > limit;
    if (hasMore && limit < 0n) {
      // Go: pageRows = rows[:limit] panics on a negative bound.
      throw sliceBoundsPanic(limit);
    }
    const pageRows = hasMore ? rows.slice(0, Number(limit)) : rows;
    const updatesResponse: UpdateItem[] = [];
    for (const row of pageRows) {
      const createdAtStr = formatRfc3339(timestamptzTime(row.createdAt));
      let updateUUID = "";
      switch (BigInt(row.updateType)) {
        case rollback:
          updateUUID = "Rollback to embedded";
          break;
        case normalUpdate:
          if (row.updateUuid !== null && uuidString(row.updateUuid) !== "") {
            updateUUID = uuidString(row.updateUuid);
          } else {
            let metadataId = "";
            try {
              const metadata = await getMetadata(
                ctx,
                new Update({
                  branch: branchName,
                  runtimeVersion,
                  updateId: formatInt(row.id, 10),
                  createdAt: timestamptzTime(row.createdAt),
                  appId,
                }),
              );
              metadataId = metadata.id;
            } catch (err) {
              // A phantom row (files gone from storage) must stay listed,
              // or it could not be deleted from the dashboard.
              if (!errorsIs(err, errUpdateMetadataMissing)) {
                continue;
              }
            }
            updateUUID = convertSHA256HashToUUID(metadataId);
          }
          break;
        default:
          throw errorf(
            "unknown update type %d for update ID %s",
            row.updateType,
            formatInt(row.id, 10),
          );
      }
      const messageStr = row.message ?? "";
      const item = new UpdateItem({
        updateUUID,
        updateId: formatInt(row.id, 10),
        createdAt: createdAtStr,
        commitHash: row.commitHash,
        message: messageStr,
        platform: row.platform as Platform,
      });
      if (row.rolloutPercentage !== null) {
        item.rolloutPercentage = BigInt(row.rolloutPercentage);
      }
      if (row.controlUpdateId !== null) {
        item.controlUpdateId = formatInt(row.controlUpdateId, 10);
      }
      if (row.publishGroup !== null) {
        item.publishGroup = uuidString(row.publishGroup);
      }
      updatesResponse.push(item);
    }
    let nextCursor: string | null = null;
    if (hasMore) {
      if (pageRows.length === 0) {
        // limit=0 with rows present: Go reads pageRows[len-1].
        throw indexPanic(-1n);
      }
      // Cursor progression follows the raw SQL page rather than the successfully
      // converted items. A corrupt metadata row must not hide later rows.
      nextCursor = formatInt(pageRows[pageRows.length - 1].id, 10);
    }
    return new UpdatesPage({ items: updatesResponse, nextCursor });
  }

  async getUpdateFeed(
    ctx: AbortSignal,
    appId: string,
    query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[]> {
    const from = timestamptzParam(query.from);
    const to = timestamptzParam(query.to);
    const cursorCreatedAt = timestamptzParam(query.cursorCreatedAt);
    const params = {
      appId: uuidParam(appId),
      branch: query.branch,
      runtimeVersion: query.runtimeVersion,
      platform: query.platform,
      updateUuid: escapeLikePattern(query.updateUUID),
      publishGroup: escapeLikePattern(query.publishGroup),
      commitHash: escapeLikePattern(query.commitHash),
      createdFrom: from,
      createdTo: to,
      hasCursor: query.cursorCreatedAt !== null,
      cursorCreatedAt,
      cursorBranchId: query.cursorBranchId,
      cursorUpdateId: query.cursorUpdateId,
      rowLimit: toInt32(query.limit),
    };
    let rows: GetUpdateFeedRow[] | null;
    try {
      if (query.latestOnly) {
        const heads = await this.engine.queries.getLatestUpdateFeed(ctx, {
          appId: params.appId,
          updateUuid: params.updateUuid,
          publishGroup: params.publishGroup,
          commitHash: params.commitHash,
          createdFrom: params.createdFrom,
          createdTo: params.createdTo,
          hasCursor: params.hasCursor,
          cursorCreatedAt: params.cursorCreatedAt,
          cursorBranchId: params.cursorBranchId,
          cursorUpdateId: params.cursorUpdateId,
          rowLimit: params.rowLimit,
          branch: params.branch,
          runtimeVersion: params.runtimeVersion,
          platform: params.platform,
        });
        rows = [];
        for (const head of heads ?? []) {
          rows.push(head);
        }
      } else {
        rows = await this.engine.queries.getUpdateFeed(ctx, params);
      }
    } catch (err) {
      throw errorf("failed to retrieve update feed from database: %w", err);
    }
    const items: UpdateFeedItem[] = [];
    for (const row of rows ?? []) {
      let updateUUID = "Rollback to embedded";
      if (BigInt(row.updateType) === normalUpdate) {
        if (row.updateUuid !== null) {
          updateUUID = uuidString(row.updateUuid);
        }
      } else if (BigInt(row.updateType) !== rollback) {
        throw errorf(
          "unknown update type %d for update ID %d",
          row.updateType,
          row.id,
        );
      }
      const item = new UpdateFeedItem({
        updateUUID,
        updateId: formatInt(row.id, 10),
        createdAt: formatRfc3339(timestamptzTime(row.createdAt)),
        commitHash: row.commitHash,
        platform: row.platform as Platform,
        branch: row.branchName,
        runtimeVersion: row.runtimeVersion,
        branchId: row.branchId,
        feedCreatedAt: timestamptzTime(row.createdAt),
      });
      if (row.message !== null) {
        item.message = row.message;
      }
      if (row.rolloutPercentage !== null) {
        item.rolloutPercentage = BigInt(row.rolloutPercentage);
      }
      if (row.controlUpdateId !== null) {
        item.controlUpdateId = formatInt(row.controlUpdateId, 10);
      }
      if (row.publishGroup !== null) {
        item.publishGroup = uuidString(row.publishGroup);
      }
      items.push(item);
    }
    return items;
  }

  async retrieveUpdateStoredMetadata(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateStoredMetadata> {
    const updateIdInt = parseIntOrZero(update.updateId);
    const pgAppId = uuidParam(update.appId);
    let metadata;
    try {
      metadata = await this.engine.queries.getUpdateMetadata(ctx, {
        id: updateIdInt,
        name: update.branch,
        appId: pgAppId,
      });
    } catch (err) {
      throw errorf(
        "failed to retrieve update metadata from database: %w",
        err,
      );
    }
    const messageStr = metadata.message ?? "";
    return new UpdateStoredMetadata({
      updateUUID: uuidString(metadata.updateUuid),
      commitHash: metadata.commitHash,
      message: messageStr,
      platform: metadata.platform as Platform,
    });
  }

  async getUpdateAssetMapping(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateAssetMapping | null> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let row;
    try {
      row = await this.engine.queries.getUpdateAssetMapping(ctx, {
        id: updateIdInt,
        appId: uuidParam(update.appId),
        name: update.branch,
      });
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve update asset mapping from database: %w",
        err,
      );
    }
    if (row === null) {
      return null;
    }
    // The generated layer returns its own plain-object mapping
    // shape; convert to the types shard's class at the boundary.
    return new UpdateAssetMapping({
      launchAsset: new ShapedAsset({ ...row.launchAsset }),
      assets:
        row.assets?.map((asset) => new ShapedAsset({ ...asset })) ??
        null,
      configFiles:
        row.configFiles?.map((file) => new ConfigFile({ ...file })) ??
        null,
    });
  }

  async getUpdateSourcemapHash(
    ctx: AbortSignal,
    update: Update,
  ): Promise<string | null> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let hash: string | null;
    try {
      hash = await this.engine.queries.getUpdateSourcemapHash(ctx, {
        id: updateIdInt,
        appId: uuidParam(update.appId),
        name: update.branch,
      });
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve update sourcemap hash from database: %w",
        err,
      );
    }
    return hash;
  }

  async storeUpdateSourcemapHash(
    ctx: AbortSignal,
    update: Update,
    hash: string,
  ): Promise<void> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let commandTag;
    try {
      commandTag = await this.engine.queries.setUpdateSourcemapHash(ctx, {
        id: updateIdInt,
        sourcemapHash: hash,
        appId: uuidParam(update.appId),
        name: update.branch,
      });
    } catch (err) {
      throw errorf(
        "failed to store update sourcemap hash in database: %w",
        err,
      );
    }
    if (commandTag.rowsAffected() === 0n) {
      throw errorf(
        "no rows were updated when storing the sourcemap hash for update ID %s",
        update.updateId,
      );
    }
  }

  async storeUpdateAssetMapping(
    ctx: AbortSignal,
    update: Update,
    mapping: UpdateAssetMapping | null,
  ): Promise<void> {
    let updateIdInt: bigint;
    try {
      updateIdInt = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      throw errorf("failed to parse update ID: %w", err);
    }
    let commandTag;
    try {
      commandTag = await this.engine.queries.setUpdateAssetMapping(ctx, {
        id: updateIdInt,
        assetMapping: mapping,
        appId: uuidParam(update.appId),
        name: update.branch,
      });
    } catch (err) {
      throw errorf(
        "failed to store update asset mapping in database: %w",
        err,
      );
    }
    if (commandTag.rowsAffected() === 0n) {
      throw errorf(
        "no rows were updated when storing the asset mapping for update ID %s",
        update.updateId,
      );
    }
  }

  async storeUpdateUuidInMetadata(
    ctx: AbortSignal,
    update: Update,
    updateUUID: string,
  ): Promise<void> {
    const updateIdInt = parseIntOrZero(update.updateId);
    const uuidToStore = new PgUUID();
    try {
      // pgtype.UUID.Scan, not uuid.Parse: wrapped/URN forms reject.
      uuidToStore.scan(updateUUID);
    } catch (err) {
      throw errorf("failed to parse update UUID: %w", err);
    }
    const pgAppId = uuidParam(update.appId);
    let commandTag;
    try {
      commandTag = await this.engine.queries.storeUpdateUUID(ctx, {
        id: updateIdInt,
        updateUuid: uuidToStore.value(),
        appId: pgAppId,
        name: update.branch,
      });
    } catch (err) {
      throw errorf(
        "failed to store update UUID in database: %w",
        err,
      );
    }
    if (commandTag.rowsAffected() === 0n) {
      throw errorf(
        "no rows were updated when trying to store update UUID in database for update ID %s",
        update.updateId,
      );
    }
  }

  // GetLatestUpdateWithRollout returns the newest checked update for the platform
  // along with its rollout state and resolved control, or nil if none exists.
  async getLatestUpdateWithRollout(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<UpdateWithRollout | null> {
    let row;
    try {
      row = await this.engine.queries.getLatestUpdateWithRollout(ctx, {
        appId: uuidParam(appId),
        name: branchName,
        version: runtimeVersion,
        platform,
      });
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve latest update with rollout from database: %w",
        err,
      );
    }
    // UpdateWithRollout embeds Update in Go; the types shard flattens
    // that into extends, so the envelope carries the fields directly.
    const result = new UpdateWithRollout({
      updateId: formatInt(row.id, 10),
      branch: branchName,
      runtimeVersion,
      createdAt: timestamptzTime(row.createdAt),
      appId,
    });
    // Legacy rows without a stored UUID leave the field empty; the poll
    // short-circuit then falls back to the composed manifest's id.
    if (row.updateUuid !== null) {
      result.updateUUID = uuidString(row.updateUuid);
    }
    if (row.rolloutPercentage !== null) {
      result.rolloutPercentage = BigInt(row.rolloutPercentage);
    }
    if (row.controlId !== null) {
      result.control = new Update({
        updateId: formatInt(row.controlId, 10),
        branch: branchName,
        runtimeVersion,
        createdAt: timestamptzTime(row.controlCreatedAt),
        appId,
      });
      if (row.controlUpdateUuid !== null) {
        result.control.updateUUID = uuidString(row.controlUpdateUuid);
      }
    }
    return result;
  }

  // HasActiveRolloutUpdate reports whether (branch, rtv) already has an active per-update
  // rollout on any platform. Used as the fail-fast publish guard.
  async hasActiveRolloutUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<boolean> {
    return this.engine.queries.hasActiveRolloutUpdate(ctx, {
      appId: uuidParam(appId),
      name: branchName,
      version: runtimeVersion,
    });
  }

  // GetUpdateByUUID resolves a checked update by its persistent UUID, app-scoped.
  // Returns nil when no checked update matches.
  async getUpdateByUUID(
    ctx: AbortSignal,
    appId: string,
    updateUUID: string,
  ): Promise<Update | null> {
    const pgUuid = new PgUUID();
    try {
      // pgtype.UUID.Scan, not uuid.Parse: wrapped/URN forms reject.
      pgUuid.scan(updateUUID);
    } catch (err) {
      throw errorf("failed to parse update UUID: %w", err);
    }
    let row;
    try {
      row = await this.engine.queries.getUpdateByUUID(ctx, {
        appId: uuidParam(appId),
        updateUuid: pgUuid.value(),
      });
    } catch (err) {
      if (isNoRows(err)) {
        return null;
      }
      throw errorf(
        "failed to retrieve update by UUID from database: %w",
        err,
      );
    }
    return new Update({
      updateId: formatInt(row.id, 10),
      branch: row.branchName,
      runtimeVersion: row.runtimeVersion,
      createdAt: timestamptzTime(row.createdAt),
      appId,
    });
  }

  // CreateUpdateWithRollout inserts a normal update carrying a rollout percentage. The
  // control (previous checked update of the same branch/rtv/platform) is resolved inside
  // the same statement and may be NULL for the first update of a branch.
  async createUpdateWithRollout(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
    rolloutPercentage: bigint,
    publishGroup: string | null,
  ): Promise<Update> {
    const messagePtr: string | null = message === "" ? null : message;
    const pct = toInt32(rolloutPercentage);
    const pgAppId = uuidParam(appId);
    let row;
    try {
      row = await this.engine.queries.insertUpdateWithRollout(ctx, {
        appId: pgAppId,
        id: updateId,
        name: branchName,
        version: runtimeVersion,
        updateType: toInt32(normalUpdate),
        platform,
        commitHash,
        message: messagePtr,
        rolloutPercentage: pct,
        publishGroup: uuidParamPtr(publishGroup),
      });
    } catch (err) {
      throw errorf(
        "failed to insert update with rollout into database: %w",
        err,
      );
    }
    return new Update({
      updateId: formatInt(row.id, 10),
      branch: row.branchName,
      runtimeVersion: row.runtimeVersion,
      createdAt: timestamptzTime(row.createdAt),
      appId,
    });
  }

  async createRollback(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
  ): Promise<Update> {
    const pgAppId = uuidParam(appId);
    const messageParam: string | null = message !== "" ? message : null;
    let row;
    try {
      row = await this.engine.queries.insertUpdate(ctx, {
        appId: pgAppId,
        id: updateId,
        name: branchName,
        version: runtimeVersion,
        updateType: toInt32(rollback),
        platform,
        commitHash,
        message: messageParam,
        publishGroup: null,
      });
    } catch (err) {
      throw errorf("failed to insert rollback update into database: %w", err);
    }
    return new Update({
      updateId: formatInt(row.id, 10),
      branch: row.branchName,
      runtimeVersion: row.runtimeVersion,
      createdAt: timestamptzTime(row.createdAt),
      // Go: pgAppID.String() — "" for a malformed app id, preserved.
      appId: uuidString(pgAppId),
    });
  }

  // GetUpdateOriginByUUID resolves the branch and publish group an update belongs to.
  // An empty group is not an error: older CLIs and rollback markers have none.
  async getUpdateOriginByUUID(
    ctx: AbortSignal,
    appId: string,
    updateUUID: string,
  ): Promise<[string, string]> {
    let row;
    try {
      row = await this.engine.queries.getUpdateOriginByUUID(ctx, {
        appId: uuidParam(appId),
        updateUuid: uuidParam(updateUUID),
      });
    } catch (err) {
      if (isNoRows(err)) {
        return ["", ""];
      }
      throw err;
    }
    let group = "";
    if (row.publishGroup !== null) {
      group = uuidString(row.publishGroup);
    }
    return [row.branchName, group];
  }
}

export function newPostgresUpdateRepository(
  engine: Engine,
): PostgresUpdateRepository {
  return new PostgresUpdateRepository(engine);
}

// UpdateUUID and AssetMapping stay nil for rollback rows. Times are
// bigint Unix nanoseconds (the time.Time scalar, D-13).
export class ImportUpdateParams {
  appId = "";
  updateId: bigint = 0n;
  branchName = "";
  runtimeVersion = "";
  updateType: UpdateType = normalUpdate;
  platform: Platform = "";
  commitHash = "";
  message = "";
  createdAt: bigint = zeroTime;
  checkedAt: bigint = zeroTime;
  updateUUID: string | null = null;
  publishGroup: string | null = null;
  assetMapping: UpdateAssetMapping | null = null;

  constructor(init?: Partial<ImportUpdateParams>) {
    Object.assign(this, init);
  }
}

// escapeLikePattern neutralizes the ILIKE escape character in user-supplied
// search terms; "%" and "_" stay live wildcards on purpose.
function escapeLikePattern(term: string): string {
  return term.replaceAll("\\", "\\\\");
}

// parseIntOrZero is strconv.ParseInt with the error discarded, as
// the Go call sites do: 0 on a syntax error, the clamped bound on a
// range error (gostd's parser throws without the clamped value).
function parseIntOrZero(value: string): bigint {
  try {
    return strconvParseInt(value, 10, 64);
  } catch {
    if (/^[+-]?[0-9]+$/.test(value)) {
      return value.startsWith("-") ? -(2n ** 63n) : 2n ** 63n - 1n;
    }
    return 0n;
  }
}
