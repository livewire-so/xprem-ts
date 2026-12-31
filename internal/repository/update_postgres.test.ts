import assert from "node:assert/strict";
import { test } from "node:test";

import { errNoRows } from "../database/database.ts";
import { Update, UpdateFeedQuery } from "../types/types.ts";
import {
  ErrResourceNotFound,
  errPublishBlockedByActiveRollout,
  errRolloutSupersededByNewerUpdate,
} from "./errors.ts";
import { PgUUID } from "./pgtypes.ts";
import {
  commandTag,
  makeFakeEngine,
  pgTs,
  pgUuid,
  testAppId,
  testCtx,
} from "./test_helpers.ts";
import {
  ImportUpdateParams,
  newPostgresUpdateRepository,
} from "./update_postgres.ts";

function updateRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42n,
    branchName: "main",
    runtimeVersion: "1.0.0",
    createdAt: pgTs(0n),
    checkedAt: pgTs(0n),
    updateType: 0,
    platform: "ios",
    commitHash: "abc123",
    message: null,
    updateUuid: pgUuid(testAppId),
    rolloutPercentage: null,
    controlUpdateId: null,
    publishGroup: new PgUUID(),
    sourcemapHash: null,
    ...overrides,
  };
}

const update = new Update({
  appId: testAppId,
  branch: "main",
  runtimeVersion: "1.0.0",
  updateId: "42",
});

test("markUpdateAsChecked disambiguates a refused stamp", async () => {
  const superseded = makeFakeEngine({
    markUpdateAsChecked: () => 0n,
    getUpdateByBranchNameAndRuntime: () =>
      updateRow({ rolloutPercentage: 10 }),
  });
  await assert.rejects(
    newPostgresUpdateRepository(superseded.engine).markUpdateAsChecked(
      testCtx,
      update,
    ),
    (err: unknown) => err === errRolloutSupersededByNewerUpdate,
  );

  const blocked = makeFakeEngine({
    markUpdateAsChecked: () => 0n,
    getUpdateByBranchNameAndRuntime: () => updateRow(),
  });
  await assert.rejects(
    newPostgresUpdateRepository(blocked.engine).markUpdateAsChecked(
      testCtx,
      update,
    ),
    (err: unknown) => err === errPublishBlockedByActiveRollout,
  );

  const missing = makeFakeEngine({
    markUpdateAsChecked: () => 0n,
    getUpdateByBranchNameAndRuntime: () => {
      throw errNoRows;
    },
  });
  await assert.rejects(
    newPostgresUpdateRepository(missing.engine).markUpdateAsChecked(
      testCtx,
      update,
    ),
    (err: unknown) => err instanceof ErrResourceNotFound,
  );
});

test("getCheckedUpdate requires the checked stamp", async () => {
  const unchecked = makeFakeEngine({
    getUpdateByBranchNameAndRuntime: () =>
      updateRow({ checkedAt: { time: 0n, valid: false } }),
  });
  assert.equal(
    await newPostgresUpdateRepository(unchecked.engine).getCheckedUpdate(
      testCtx,
      testAppId,
      "main",
      "1.0.0",
      "42",
    ),
    null,
  );
  const checked = makeFakeEngine({
    getUpdateByBranchNameAndRuntime: () => updateRow(),
  });
  const found = await newPostgresUpdateRepository(
    checked.engine,
  ).getCheckedUpdate(testCtx, testAppId, "main", "1.0.0", "42");
  assert.equal(found?.updateId, "42");
});

test("getUpdateFeed escapes LIKE backslashes and labels rollbacks", async () => {
  const seen: unknown[] = [];
  const { engine } = makeFakeEngine({
    getUpdateFeed: (_ctx, arg) => {
      seen.push(arg);
      return [
        updateRow({ id: 2n, updateType: 1, branchId: 7n }),
        updateRow({ id: 1n, updateType: 0, branchId: 7n }),
      ];
    },
  });
  const repo = newPostgresUpdateRepository(engine);
  const items = await repo.getUpdateFeed(
    testCtx,
    testAppId,
    new UpdateFeedQuery({
      commitHash: "a\\b%c_d",
      limit: 10n,
    }),
  );
  const arg = seen[0] as { commitHash: string };
  // Only the escape character is neutralized; % and _ stay wildcards.
  assert.equal(arg.commitHash, "a\\\\b%c_d");
  assert.equal(items[0].updateUUID, "Rollback to embedded");
  assert.equal(items[1].updateUUID, testAppId);
});

test("getUpdateFeed refuses an unknown update type", async () => {
  const { engine } = makeFakeEngine({
    getUpdateFeed: () => [updateRow({ updateType: 9, branchId: 7n })],
  });
  const repo = newPostgresUpdateRepository(engine);
  await assert.rejects(
    repo.getUpdateFeed(testCtx, testAppId, new UpdateFeedQuery({ limit: 1n })),
    /unknown update type 9 for update ID 42/,
  );
});

test("publish groups page groups members and cursors by newest id", async () => {
  const groupA = pgUuid(testAppId);
  const groupB = pgUuid("550e8400-e29b-41d4-a716-446655440001");
  const { engine } = makeFakeEngine({
    getPublishGroupsPage: () => [
      {
        publishGroup: groupA,
        newestId: 30n,
        id: 30n,
        createdAt: pgTs(3000000000n),
        commitHash: "h1",
        message: "m1",
        platform: "ios",
      },
      {
        publishGroup: groupA,
        newestId: 30n,
        id: 29n,
        createdAt: pgTs(2000000000n),
        commitHash: "h1",
        message: "m1",
        platform: "android",
      },
      {
        publishGroup: groupB,
        newestId: 20n,
        id: 20n,
        createdAt: pgTs(1000000000n),
        commitHash: "h2",
        message: null,
        platform: "ios",
      },
    ],
  });
  const repo = newPostgresUpdateRepository(engine);
  const page = await repo.getPublishGroupsPage(
    testCtx,
    testAppId,
    "main",
    "1.0.0",
    null,
    1n,
  );
  assert.equal(page.items?.length, 1);
  assert.equal(page.items?.[0].publishGroup, testAppId);
  assert.deepEqual(page.items?.[0].platforms, ["ios", "android"]);
  assert.equal(page.items?.[0].updates?.length, 2);
  assert.equal(page.nextCursor, "30");
});

test("updates page cursor follows the raw page past a phantom row", async () => {
  const { engine } = makeFakeEngine({
    getUpdatesPageByBranchNameAndRuntimeVersion: () => [
      updateRow({ id: 3n, updateUuid: new PgUUID() }),
      updateRow({ id: 2n }),
      updateRow({ id: 1n }),
    ],
  });
  const repo = newPostgresUpdateRepository(engine);
  const page = await repo.getUpdatesByRunTimeVersionAndBranchName(
    testCtx,
    testAppId,
    "1.0.0",
    "main",
    null,
    2n,
  );
  // The phantom row (no stored uuid, metadata unreachable) is skipped
  // from the items but the cursor still advances past it.
  assert.deepEqual(
    page.items?.map((i) => i.updateId),
    ["2"],
  );
  assert.equal(page.nextCursor, "2");
});

test("storeUpdateUuidInMetadata rejects wrapped uuid forms", async () => {
  const { engine, calls } = makeFakeEngine({});
  const repo = newPostgresUpdateRepository(engine);
  await assert.rejects(
    repo.storeUpdateUuidInMetadata(testCtx, update, `{${testAppId}}`),
    /failed to parse update UUID: cannot parse UUID/,
  );
  assert.equal(calls.length, 0);
});

test("createRollback preserves the empty app id of a malformed uuid", async () => {
  const { engine } = makeFakeEngine({
    insertUpdate: () => updateRow({ updateType: 1 }),
  });
  const repo = newPostgresUpdateRepository(engine);
  const created = await repo.createRollback(
    testCtx,
    "not-a-uuid",
    42n,
    "main",
    "1.0.0",
    "ios",
    "abc123",
    "",
  );
  assert.equal(created.appId, "");
});

test("getLatestUpdateWithRollout resolves the control update", async () => {
  const { engine } = makeFakeEngine({
    getLatestUpdateWithRollout: () => ({
      id: 42n,
      createdAt: pgTs(0n),
      updateUuid: pgUuid(testAppId),
      rolloutPercentage: 25,
      controlId: 41n,
      controlCreatedAt: pgTs(0n),
      controlUpdateUuid: pgUuid(testAppId),
    }),
  });
  const repo = newPostgresUpdateRepository(engine);
  const result = await repo.getLatestUpdateWithRollout(
    testCtx,
    testAppId,
    "main",
    "1.0.0",
    "ios",
  );
  assert.equal(result?.updateId, "42");
  assert.equal(result?.rolloutPercentage, 25n);
  assert.equal(result?.control?.updateId, "41");
});

test("importUpdate binds checked times and reports insertion", async () => {
  const seen: unknown[] = [];
  const { engine } = makeFakeEngine({
    importUpdate: (_ctx, arg) => {
      seen.push(arg);
      return 1n;
    },
  });
  const repo = newPostgresUpdateRepository(engine);
  const inserted = await repo.importUpdate(
    testCtx,
    new ImportUpdateParams({
      appId: testAppId,
      updateId: 42n,
      branchName: "main",
      runtimeVersion: "1.0.0",
      platform: "ios",
      commitHash: "abc123",
      createdAt: 100n,
      checkedAt: 200n,
      updateUUID: testAppId,
    }),
  );
  assert.equal(inserted, true);
  const arg = seen[0] as {
    message: string | null;
    checkedAt: { time: bigint; valid: boolean };
  };
  assert.equal(arg.message, null);
  assert.equal(arg.checkedAt.time, 200n);
  assert.equal(arg.checkedAt.valid, true);
});

test("storeUpdateSourcemapHash fails when no row matches", async () => {
  const { engine } = makeFakeEngine({
    setUpdateSourcemapHash: () => commandTag(0n),
  });
  const repo = newPostgresUpdateRepository(engine);
  await assert.rejects(
    repo.storeUpdateSourcemapHash(testCtx, update, "hash"),
    /no rows were updated when storing the sourcemap hash for update ID 42/,
  );
});
