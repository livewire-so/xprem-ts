// Port of 20260913120000_backfill_update_asset_mapping.go (goose
// AddMigrationNoTxContext: NO TRANSACTION, because each copied
// mapping must commit independently so an interrupted boot resumes
// from the rows still missing one). The registration is the
// exported backfillUpdateAssetMappingMigration unit; the
// composition root collects it in filename order instead of Go's
// init().

import { configLogger } from "../../../../config/config.ts";
import { requireBucket, requireUpdateStore } from "../../../bucket/bucket.ts";
import { sprintf } from "../../../gostd/fmt.ts";
import {
  JsonSyntaxError,
  JsonUnmarshalTypeError,
} from "../../../gostd/encoding_json.ts";
import {
  type BucketUpdateRepository,
  newBucketUpdateRepository,
} from "../../../repository/update_bucket.ts";
import { PortError, errorsAs } from "../../../types/errors.ts";
import { Update, type UpdateAssetMapping } from "../../../types/types.ts";
import type { MigrationUnit } from "../migrations.ts";
import { SetUpdateAssetMappingParams } from "../pgdb/queries.sql.ts";
import type { Executor } from "../pgdb/runtime.ts";
import { dbEngine } from "./engine.ts";

const backfillProgressInterval = 100;

// BackfillDeps is the bucket-repository seam
// (repository.NewBucketUpdateRepository over bucket.GetBucket()).
// Without it the migration fails closed when rows actually need
// copying: silently skipping would record the migration as
// applied and strand the mappings forever.
export interface BackfillDeps {
  getUpdateAssetMapping: (
    ctx: AbortSignal,
    update: Update,
  ) => Promise<UpdateAssetMapping | null>;
}

export function defaultBackfillDeps(): BackfillDeps {
  let updates: BucketUpdateRepository | undefined;
  return {
    async getUpdateAssetMapping(ctx, update) {
      updates ??= newBucketUpdateRepository(requireUpdateStore(requireBucket()));
      return updates.getUpdateAssetMapping(ctx, update);
    },
  };
}

let deps: BackfillDeps | null = null;

export function initBackfillUpdateAssetMappingMigration(
  injected: BackfillDeps | null,
): void {
  deps = injected;
}

// upBackfillUpdateAssetMapping copies into updates.asset_mapping
// the mapping of completed updates imported from a bucket before
// that column existed.
export async function upBackfillUpdateAssetMapping(
  ctx: AbortSignal,
  _db: Executor,
): Promise<void> {
  // Fail closed without the engine: returning quietly would let
  // the runner record this migration applied while every mapping
  // stays uncopied, with no later run ever retrying. Whether rows
  // need copying is exactly what cannot be known without it.
  if (dbEngine === null) {
    throw new PortError(
      "backfill update asset mapping: no database engine is injected (setEngine)",
    );
  }
  // No transaction: each mapping is committed as soon as it is
  // copied, so an interrupted boot resumes from the updates still
  // missing one.
  const queries = dbEngine.queries;
  // types.NormalUpdate is update_type 0.
  const rows = await queries.listUpdatesWithoutAssetMapping(ctx, 0);
  if (rows.length === 0) {
    return;
  }
  if (deps === null) {
    throw new PortError(
      "backfill update asset mapping: no bucket update repository is wired",
    );
  }
  const updateRepository = deps;
  configLogger().printf(
    "📦 [DATABASE] Backfilling the asset mapping of %d update(s) from the bucket",
    rows.length,
  );
  let copied = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (i > 0 && i % backfillProgressInterval === 0) {
      configLogger().printf(
        "📦 [DATABASE] Backfilled %d/%d update(s)",
        i,
        rows.length,
      );
    }
    const update = new Update({
      appId: row.appId ?? "",
      branch: row.branch,
      runtimeVersion: row.runtimeVersion,
      updateId: row.id.toString(),
    });
    let mapping: UpdateAssetMapping | null;
    try {
      mapping = await updateRepository.getUpdateAssetMapping(ctx, update);
    } catch (err) {
      // Corrupt historical metadata must not block startup. Storage
      // errors still abort the migration so it can be retried.
      if (
        errorsAs(err, JsonSyntaxError) !== null ||
        errorsAs(err, JsonUnmarshalTypeError) !== null
      ) {
        configLogger().printf(
          "⚠️ [DATABASE] Skipping invalid bucket asset mapping of update %s (app %s): %v",
          update.updateId,
          update.appId,
          err instanceof Error ? err.message : err,
        );
        continue;
      }
      throw new PortError(
        sprintf(
          "reading the bucket asset mapping of update %s (app %s): %v",
          update.updateId,
          update.appId,
          err instanceof Error ? err.message : err,
        ),
        { causes: [err] },
      );
    }
    if (mapping === null) {
      continue;
    }
    let tag;
    try {
      tag = await queries.setUpdateAssetMapping(
        ctx,
        new SetUpdateAssetMappingParams({
          id: row.id,
          assetMapping: mapping,
          appId: row.appId,
          name: row.branch,
        }),
      );
    } catch (err) {
      throw new PortError(
        sprintf(
          "storing the asset mapping of update %s (app %s): %v",
          update.updateId,
          update.appId,
          err instanceof Error ? err.message : err,
        ),
        { causes: [err] },
      );
    }
    if (tag.rowsAffected() !== 1n) {
      // The row vanished or stopped matching between listing and
      // storing. Counting it copied would record the migration
      // applied over a mapping that never landed; abort so the
      // next boot retries from the rows still missing one.
      throw new PortError(
        sprintf(
          "storing the asset mapping of update %s (app %s) affected %d rows, want 1",
          update.updateId,
          update.appId,
          tag.rowsAffected(),
        ),
      );
    }
    copied++;
  }
  configLogger().printf(
    "📦 [DATABASE] Backfilled the asset mapping of %d update(s) from the bucket",
    copied,
  );
}

export async function downBackfillUpdateAssetMapping(
  _ctx: AbortSignal,
  _db: Executor,
): Promise<void> {}

export const backfillUpdateAssetMappingMigration: MigrationUnit = {
  version: 20260913120000n,
  name: "20260913120000_backfill_update_asset_mapping.go",
  transactional: false,
  up: upBackfillUpdateAssetMapping,
  down: downBackfillUpdateAssetMapping,
};
