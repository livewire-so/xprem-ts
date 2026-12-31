// Port of internal/repository/bundle_patch_postgres.go.
// TODO(port): internal/database/database.ts, the generated
// internal/database/postgres/pgdb layer (database shard) and
// internal/types/types.ts (types shard) are not yet merged into this
// base; see blob_postgres.ts for the database shard contract.
// Import paths are the Go signatures' paths.

import type { Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { formatInt, strconvParseInt } from "../gostd/strconv.ts";
import { BundlePatch, type BundlePatchStatus } from "../types/types.ts";
import {
  formatRfc3339,
  uuidParam,
  uuidString,
  timestamptzTime,
} from "./pgtypes.ts";

export class PostgresBundlePatchRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  // MarkPending records a patch job about to be scheduled, resetting the pair
  // if it was already handled.
  async markPending(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
    sourceUpdateId: string,
  ): Promise<void> {
    const targetId = parseUpdateId("target update id", targetUpdateId);
    const sourceId = parseUpdateId("source update id", sourceUpdateId);
    let rows: bigint;
    try {
      rows = await this.engine.queries.upsertBundlePatchPending(ctx, {
        targetUpdateId: targetId,
        sourceUpdateId: sourceId,
        appId: uuidParam(appId),
        branchName: branch,
      });
    } catch (err) {
      throw errorf(
        "failed to record the pending bundle patch in database: %w",
        err,
      );
    }
    if (rows === 0n) {
      throw errorf("branch %q of app %s not found", branch, appId);
    }
  }

  async markRunning(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
    sourceUpdateId: string,
  ): Promise<void> {
    const targetId = parseUpdateId("target update id", targetUpdateId);
    const sourceId = parseUpdateId("source update id", sourceUpdateId);
    let rows: bigint;
    try {
      rows = await this.engine.queries.setBundlePatchRunning(ctx, {
        appId: uuidParam(appId),
        branchName: branch,
        targetUpdateId: targetId,
        sourceUpdateId: sourceId,
      });
    } catch (err) {
      throw errorf(
        "failed to mark the bundle patch running in database: %w",
        err,
      );
    }
    if (rows === 0n) {
      throw errorf(
        "no bundle patch record for %s -> %s on branch %s",
        sourceUpdateId,
        targetUpdateId,
        branch,
      );
    }
  }

  // Finish records how the job ended. reason is empty for a stored patch.
  async finish(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
    sourceUpdateId: string,
    status: BundlePatchStatus,
    reason: string,
    patchSize: bigint | null,
    fullDownloadSize: bigint | null,
  ): Promise<void> {
    const targetId = parseUpdateId("target update id", targetUpdateId);
    const sourceId = parseUpdateId("source update id", sourceUpdateId);
    const reasonPtr: string | null = reason !== "" ? reason : null;
    let rows: bigint;
    try {
      rows = await this.engine.queries.finishBundlePatch(ctx, {
        status,
        reason: reasonPtr,
        patchSize,
        fullDownloadSize,
        appId: uuidParam(appId),
        branchName: branch,
        targetUpdateId: targetId,
        sourceUpdateId: sourceId,
      });
    } catch (err) {
      throw errorf("failed to finish the bundle patch in database: %w", err);
    }
    if (rows === 0n) {
      throw errorf(
        "no bundle patch record for %s -> %s on branch %s",
        sourceUpdateId,
        targetUpdateId,
        branch,
      );
    }
  }

  // ListByTarget returns the patches toward one update, newest source first.
  async listByTarget(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
  ): Promise<BundlePatch[]> {
    const targetId = parseUpdateId("target update id", targetUpdateId);
    let rows;
    try {
      rows = await this.engine.queries.getBundlePatchesByTarget(ctx, {
        appId: uuidParam(appId),
        branchName: branch,
        targetUpdateId: targetId,
      });
    } catch (err) {
      throw errorf("failed to list bundle patches from database: %w", err);
    }
    const patches: BundlePatch[] = [];
    for (const row of rows ?? []) {
      const patch = new BundlePatch({
        targetUpdateId: formatInt(row.targetUpdateId, 10),
        sourceUpdateId: formatInt(row.sourceUpdateId, 10),
        sourceCommitHash: row.sourceCommitHash,
        status: row.status as BundlePatchStatus,
        patchSize: row.patchSize,
        fullDownloadSize: row.fullDownloadSize,
        attempts: BigInt(row.attempts),
        // Go: row.UpdatedAt.Time.UTC().Format(time.RFC3339).
        updatedAt: formatRfc3339(timestamptzTime(row.updatedAt)),
        sourceCreatedAt: formatRfc3339(timestamptzTime(row.sourceCreatedAt)),
      });
      if (row.targetUpdateUuid !== null) {
        patch.targetUpdateUUID = uuidString(row.targetUpdateUuid);
      }
      if (row.sourceUpdateUuid !== null) {
        patch.sourceUpdateUUID = uuidString(row.sourceUpdateUuid);
      }
      if (row.sourceMessage !== null) {
        patch.sourceMessage = row.sourceMessage;
      }
      if (row.reason !== null) {
        patch.reason = row.reason;
      }
      patches.push(patch);
    }
    return patches;
  }
}

export function newPostgresBundlePatchRepository(
  engine: Engine,
): PostgresBundlePatchRepository {
  return new PostgresBundlePatchRepository(engine);
}

// ParseUpdateID reads the numeric id an update is keyed by; name says which
// update in the error.
export function parseUpdateId(name: string, value: string): bigint {
  try {
    return strconvParseInt(value, 10, 64);
  } catch (err) {
    throw errorf("failed to parse %s: %w", name, err);
  }
}
