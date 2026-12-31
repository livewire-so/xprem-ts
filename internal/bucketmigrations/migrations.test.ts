// Explicit registration replaces Go's blank imports + init(): nothing
// is registered by importing, and registerBucketMigrations registers
// both migrations in timestamp order with their ledger ids.

import assert from "node:assert/strict";
import { test } from "node:test";
import { unix } from "../gostd/time.ts";
import {
  all,
  clearRegisteredMigrations,
  isRegistrationComplete,
} from "../bucketmigration/registry.ts";
import { registerBucketMigrations } from "./migrations.ts";

test("registerBucketMigrations registers both migrations explicitly", async () => {
  clearRegisteredMigrations();
  assert.deepEqual(all(), []);
  assert.equal(isRegistrationComplete(), false);
  registerBucketMigrations();
  assert.equal(isRegistrationComplete(), true);
  const list = all();
  assert.deepEqual(
    list.map((m) => m.id()),
    ["20250417_persist_uuid", "20260422_v2_scope_data_under_appid"],
  );
  assert.equal(list[0].timestamp(), unix(1744848000n, 0n));
  assert.equal(list[1].timestamp(), unix(1776816000n, 0n));
  // The 20250417 migration is a registered no-op in v2.
  const bucket = {
    objectStore: {
      async get() {
        return null;
      },
      async put() {},
    },
    async moveRootEntriesUnder() {
      throw new Error("must not be called");
    },
  };
  await list[0].up(bucket);
  await list[0].down(bucket);
  await list[1].down(bucket);
  clearRegisteredMigrations();
});

test("registerBucketMigrations is idempotent and re-registers after clear", () => {
  clearRegisteredMigrations();
  registerBucketMigrations();
  registerBucketMigrations();
  registerBucketMigrations();
  assert.deepEqual(
    all().map((m) => m.id()),
    ["20250417_persist_uuid", "20260422_v2_scope_data_under_appid"],
  );
  // Clearing resets the completion flag, so registration runs afresh
  // instead of no-oping over an empty registry.
  clearRegisteredMigrations();
  assert.equal(isRegistrationComplete(), false);
  assert.deepEqual(all(), []);
  registerBucketMigrations();
  assert.equal(all().length, 2);
  clearRegisteredMigrations();
});
