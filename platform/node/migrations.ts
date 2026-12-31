import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type MigrationUnit,
  parseGooseSqlMigration,
  runDbMigrations,
} from "../../internal/database/postgres/migrations.ts";
import {
  defaultMigrateInfraDeps,
  initMigrateInfraToDbMigration,
  migrateInfraToDbMigration,
} from "../../internal/database/postgres/migrations/20260613110419_migrate_infra_to_db.ts";
import {
  defaultSeedAdminDeps,
  initSeedFirstAdminUserMigration,
  seedFirstAdminUserMigration,
} from "../../internal/database/postgres/migrations/20260717100100_seed_first_admin_user.ts";
import {
  backfillUpdateAssetMappingMigration,
  defaultBackfillDeps,
  initBackfillUpdateAssetMappingMigration,
} from "../../internal/database/postgres/migrations/20260913120000_backfill_update_asset_mapping.ts";
import type { Executor } from "../../internal/database/postgres/pgdb/runtime.ts";
import { PortError } from "../../internal/types/errors.ts";

const defaultMigrationsDir = fileURLToPath(
  new URL("../../internal/database/postgres/migrations/", import.meta.url),
);

export function loadMigrationUnits(
  migrationsDir: string = defaultMigrationsDir,
): MigrationUnit[] {
  const units = [
    migrateInfraToDbMigration,
    seedFirstAdminUserMigration,
    backfillUpdateAssetMappingMigration,
  ];
  for (const entry of readdirSync(migrationsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
    const sql = readFileSync(join(migrationsDir, entry.name), "utf8");
    units.push(parseGooseSqlMigration(entry.name, sql));
  }
  units.sort((a, b) =>
    a.version < b.version ? -1 : a.version > b.version ? 1 : 0,
  );
  for (let i = 1; i < units.length; i++) {
    const previous = units[i - 1];
    const current = units[i];
    if (previous.version === current.version) {
      throw new PortError(
        `duplicate migration version ${current.version} (${previous.name}, ${current.name})`,
      );
    }
  }
  return units;
}

export function wireMigrationDeps(): void {
  initMigrateInfraToDbMigration(defaultMigrateInfraDeps());
  initBackfillUpdateAssetMappingMigration(defaultBackfillDeps());
  initSeedFirstAdminUserMigration(defaultSeedAdminDeps());
}

export function unwireMigrationDeps(): void {
  initMigrateInfraToDbMigration(null);
  initBackfillUpdateAssetMappingMigration(null);
  initSeedFirstAdminUserMigration(null);
}

// Under freeze D-5, CI runs migrations in a single Node release job.
// Edge runtimes do not run goose. The composition root must call
// setEngine(engine) before runNodeDbMigrations because backfill reads dbEngine.
export async function runNodeDbMigrations(
  ctx: AbortSignal,
  db: Executor,
  migrationsDir?: string,
): Promise<void> {
  wireMigrationDeps();
  await runDbMigrations(ctx, db, loadMigrationUnits(migrationsDir));
}
