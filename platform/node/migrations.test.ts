import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resetBucketInstance,
  setBucketInstanceForTest,
} from "../../internal/bucket/bucket.ts";
import {
  loadMigrationUnits,
  unwireMigrationDeps,
  wireMigrationDeps,
} from "./migrations.ts";

test("loads the SQL and Go migrations in strictly increasing version order", () => {
  const units = loadMigrationUnits();
  assert.equal(units.length, 52);
  assert.equal(units[0].version, 20260521183047n);
  for (let i = 1; i < units.length; i++) {
    assert.ok(units[i - 1].version < units[i].version, units[i].name);
  }

  const sql = units.filter((unit) => unit.name.endsWith(".sql"));
  const go = units.filter((unit) => unit.name.endsWith(".go"));
  assert.equal(sql.length, 49);
  assert.deepEqual(go.map((unit) => unit.name), [
    "20260613110419_migrate_infra_to_db.go",
    "20260717100100_seed_first_admin_user.go",
    "20260913120000_backfill_update_asset_mapping.go",
  ]);
  assert.equal(units.filter((unit) => !unit.transactional).length, 9);
  assert.equal(sql.filter((unit) => !unit.transactional).length, 8);
  assert.deepEqual(go.map((unit) => unit.transactional), [true, true, false]);
});

test("wiring and unwiring migrations leaves the bucket unresolved", () => {
  setBucketInstanceForTest(null);
  try {
    assert.doesNotThrow(wireMigrationDeps);
    assert.doesNotThrow(unwireMigrationDeps);
  } finally {
    resetBucketInstance();
  }
});
