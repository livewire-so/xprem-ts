// Judge tests for the backfill migration over fakes. The Go test
// (backfill_update_asset_mapping_test.go) is a real-Postgres
// integration test; its observable cases are reproduced here at
// the seam: copy valid mappings, skip corrupt metadata, abort on
// storage errors keeping earlier copies, no-op without an engine.
// The real-database form is covered by the db-contract harness
// evidence in the shard report.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../../config/config.ts";
import { Engine } from "../../database.ts";
import { JsonSyntaxError } from "../../../gostd/encoding_json.ts";
import { PortError } from "../../../types/errors.ts";
import { Queries } from "../pgdb/db.ts";
import type {
  Executor,
  QueryResult,
  UpdateAssetMapping,
} from "../pgdb/runtime.ts";
import {
  initBackfillUpdateAssetMappingMigration,
  upBackfillUpdateAssetMapping,
  type BucketUpdateRef,
} from "./20260913120000_backfill_update_asset_mapping.ts";
import { setEngine } from "./engine.ts";

function setup(): void {
  resetConfigForTest();
  initConfigDefaults(() => "", {
    logger: {
      printf: () => undefined,
      fatalf: () => {
        throw new Error("fatal");
      },
    },
  });
}

const ctx = new AbortController().signal;
const appId = "11111111-1111-1111-1111-111111111111";
const mapping: UpdateAssetMapping = {
  launchAsset: {
    hash: "h",
    key: "k",
    fileExtension: ".bundle",
    contentType: "application/javascript",
  },
  assets: [],
};

class FakeDb implements Executor {
  rows: unknown[][] = [];
  stored: unknown[][] = [];

  async query(text: string, params: unknown[]): Promise<QueryResult> {
    if (text.includes("ListUpdatesWithoutAssetMapping")) {
      return { rows: this.rows, rowCount: this.rows.length };
    }
    if (text.includes("SetUpdateAssetMapping")) {
      this.stored.push(params);
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected query: ${text.slice(0, 80)}`);
  }

  async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async close(): Promise<void> {}
}

function installEngine(db: FakeDb): void {
  setEngine(
    new Engine({
      queries: new Queries(db),
      db: Object.assign(db, { close: async () => undefined }),
    }),
  );
}

function row(id: bigint): unknown[] {
  return [id.toString(), appId, "production", "1"];
}

test("copies valid mappings, skips corrupt and missing metadata", async () => {
  setup();
  const db = new FakeDb();
  db.rows = [row(1001n), row(1002n), row(1003n), row(1004n)];
  installEngine(db);
  initBackfillUpdateAssetMappingMigration({
    getUpdateAssetMapping: async (
      _ctx: AbortSignal,
      update: BucketUpdateRef,
    ) => {
      if (update.updateId === "1002") return null;
      if (update.updateId === "1003") {
        throw new JsonSyntaxError("invalid character", 1);
      }
      return mapping;
    },
  });
  await upBackfillUpdateAssetMapping(ctx, db);
  assert.equal(db.stored.length, 2);
  assert.equal(db.stored[0][0], "1001");
  assert.equal(db.stored[1][0], "1004");
  setEngine(null);
  initBackfillUpdateAssetMappingMigration(null);
});

test("storage errors abort and keep mappings copied before the failure", async () => {
  setup();
  const db = new FakeDb();
  db.rows = [row(1001n), row(1011n)];
  installEngine(db);
  initBackfillUpdateAssetMappingMigration({
    getUpdateAssetMapping: async (
      _ctx: AbortSignal,
      update: BucketUpdateRef,
    ) => {
      if (update.updateId === "1011") {
        throw new PortError("read metadata: is a directory");
      }
      return mapping;
    },
  });
  await assert.rejects(
    () => upBackfillUpdateAssetMapping(ctx, db),
    /reading the bucket asset mapping of update 1011/,
  );
  assert.equal(db.stored.length, 1);
  setEngine(null);
  initBackfillUpdateAssetMappingMigration(null);
});

test("no engine is a no-op; unwired repository fails closed", async () => {
  setup();
  const db = new FakeDb();
  setEngine(null);
  initBackfillUpdateAssetMappingMigration(null);
  await upBackfillUpdateAssetMapping(ctx, db);

  db.rows = [row(1001n)];
  installEngine(db);
  await assert.rejects(
    () => upBackfillUpdateAssetMapping(ctx, db),
    /no bucket update repository is wired/,
  );
  setEngine(null);
});
