import assert from "node:assert/strict";
import { test } from "node:test";

import { bytesReader, readAllBytes } from "../bucket/bucket.ts";
import { Bucket, resetBucketInstance, setBucketInstanceForTest } from "../bucket/bucket.ts";
import type { UpdateStore } from "../bucket/updates.ts";
import { BucketFile, rollback, ShapedAsset, Update, UpdateAssetMapping } from "../types/types.ts";
import { errNotSupportedInStatelessMode } from "./errors.ts";
import { testAppId, testCtx } from "./test_helpers.ts";
import { newBucketUpdateRepository } from "./update_bucket.ts";

// In-memory UpdateStore: files keyed by updateId + path.
function fakeStore(): {
  store: UpdateStore;
  files: Map<string, Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();
  const store = {
    branches: async () => [],
    runtimeVersions: async () => [],
    list: async () => [],
    getFile: async (
      _ctx: AbortSignal,
      update: Update,
      path: string,
    ): Promise<BucketFile | null> => {
      const data = files.get(`${update.updateId}:${path}`);
      if (data === undefined) {
        return null;
      }
      return new BucketFile({ reader: bytesReader(data) });
    },
    putFile: async (
      _ctx: AbortSignal,
      update: Update,
      path: string,
      reader: ReadableStream<Uint8Array>,
    ): Promise<void> => {
      files.set(
        `${update.updateId}:${path}`,
        await readAllBytes(reader),
      );
    },
  } as unknown as UpdateStore;
  return { store, files };
}

function decode(data: Uint8Array | undefined): string {
  assert.notEqual(data, undefined);
  return new TextDecoder().decode(data);
}

test("createUpdate writes the metadata file and returns the update", async () => {
  const { store, files } = fakeStore();
  const repo = newBucketUpdateRepository(store);
  const update = await repo.createUpdate(
    testCtx,
    testAppId,
    1700000000000n,
    "main",
    "1.0.0",
    "ios",
    "abc123",
    "hello",
    null,
  );
  assert.equal(update.updateId, "1700000000000");
  assert.equal(update.branch, "main");
  const keys = [...files.keys()];
  assert.equal(keys.length, 1);
  assert.match(keys[0], /:update-metadata\.json$/);
  const metadata = JSON.parse(decode(files.get(keys[0])));
  assert.equal(metadata.platform, "ios");
  assert.equal(metadata.commitHash, "abc123");
  assert.equal(metadata.message, "hello");
  // assetMapping is omitempty: absent until stored.
  assert.equal("assetMapping" in metadata, false);
});

test("createRollback writes metadata plus the rollback marker", async () => {
  const { store, files } = fakeStore();
  const repo = newBucketUpdateRepository(store);
  const update = await repo.createRollback(
    testCtx,
    testAppId,
    1700000000001n,
    "main",
    "1.0.0",
    "android",
    "def456",
    "",
  );
  const paths = [...files.keys()].map((k) => k.split(":")[1]).sort();
  assert.deepEqual(paths, ["rollback", "update-metadata.json"]);
  assert.equal(await repo.getUpdateType(testCtx, update), 1n);
});

test("validity follows the .check marker", async () => {
  const { store } = fakeStore();
  const repo = newBucketUpdateRepository(store);
  const update = await repo.getUpdate(
    testCtx,
    testAppId,
    "main",
    "1.0.0",
    "1700000000002",
  );
  assert.equal(await repo.isUpdateValid(testCtx, update), false);
  assert.equal(
    await repo.getCheckedUpdate(testCtx, testAppId, "main", "1.0.0", "1700000000002"),
    null,
  );
  await repo.markUpdateAsChecked(testCtx, update);
  assert.equal(await repo.isUpdateValid(testCtx, update), true);
  const checked = await repo.getCheckedUpdate(
    testCtx,
    testAppId,
    "main",
    "1.0.0",
    "1700000000002",
  );
  assert.equal(checked?.updateId, "1700000000002");
  assert.equal(await repo.getUpdateType(testCtx, update), 0n);
});

test("metadata mutation round-trips uuid and asset mapping", async () => {
  const { store, files } = fakeStore();
  const repo = newBucketUpdateRepository(store);
  const update = await repo.createUpdate(
    testCtx,
    testAppId,
    1700000000003n,
    "main",
    "1.0.0",
    "ios",
    "abc123",
    "hello",
    null,
  );
  // The stored file is keyed by the converted timestamp id; read it
  // back through the same key the repository wrote.
  const key = [...files.keys()][0];
  const storedId = key.split(":")[0];
  const stored = new Update({ ...update, updateId: storedId });
  assert.equal(await repo.getUpdateAssetMapping(testCtx, stored), null);
  await repo.storeUpdateUuidInMetadata(testCtx, stored, testAppId);
  const mapping = new UpdateAssetMapping({
    launchAsset: new ShapedAsset({ hash: "bundle-hash", key: "bundle" }),
    assets: [new ShapedAsset({ hash: "hash-1", key: "asset-1" })],
  });
  await repo.storeUpdateAssetMapping(testCtx, stored, mapping);
  const read = await repo.getUpdateAssetMapping(testCtx, stored);
  assert.equal(read?.launchAsset.hash, "bundle-hash");
  assert.equal(read?.assets?.[0]?.key, "asset-1");
  assert.equal(read?.assets?.[0]?.hash, "hash-1");
  const metadata = JSON.parse(decode(files.get(key)));
  assert.equal(metadata.updateUUID, testAppId);
  assert.equal(metadata.platform, "ios");
});

test("mutating a missing metadata file fails closed", async () => {
  const { store } = fakeStore();
  const repo = newBucketUpdateRepository(store);
  const update = new Update({
    appId: testAppId,
    branch: "main",
    runtimeVersion: "1.0.0",
    updateId: "999",
  });
  await assert.rejects(
    repo.storeUpdateUuidInMetadata(testCtx, update, testAppId),
    /update-metadata\.json missing for update 999/,
  );
});

test("stateless refusals and empty answers", async () => {
  const { store } = fakeStore();
  const repo = newBucketUpdateRepository(store);
  assert.equal(
    await repo.getLatestUpdateWithRollout(
      testCtx,
      testAppId,
      "main",
      "1.0.0",
      "ios",
    ),
    null,
  );
  assert.equal(
    await repo.hasActiveRolloutUpdate(testCtx, testAppId, "main", "1.0.0"),
    false,
  );
  assert.equal(await repo.getUpdateByUUID(testCtx, testAppId, testAppId), null);
  assert.equal(
    await repo.getUpdateSourcemapHash(
      testCtx,
      new Update({ updateId: "1" }),
    ),
    null,
  );
  for (const call of [
    repo.createUpdateWithRollout(
      testCtx, testAppId, 1n, "main", "1.0.0", "ios", "h", "", 10n, null,
    ),
    repo.updateExists(testCtx, testAppId, "main", 1n),
    repo.getUpdatesByPublishGroup(testCtx, testAppId, "main", "1.0.0", testAppId),
    repo.getPublishGroupsPage(testCtx, testAppId, "main", "1.0.0", null, 10n),
  ]) {
    await assert.rejects(call, (err: unknown) =>
      err === errNotSupportedInStatelessMode,
    );
  }
});

// panicOrderStore serves one listed update; `rollback` decides the
// updateType outcome and `storedMetadata`/`metadata` the metadata reads.
function panicOrderStore(opts: {
  rollback: "error" | "missing" | "present";
  storedMetadata: "error" | "missing" | "present";
  metadata: "error" | "missing";
}): UpdateStore {
  const files = new Map<string, string>([[".check", ""]]);
  if (opts.rollback === "present") {
    files.set("rollback", "");
  }
  if (opts.storedMetadata === "present") {
    files.set(
      "update-metadata.json",
      JSON.stringify({
        platform: "ios",
        commitHash: "h",
        updateUUID: "u",
        message: "m",
      }),
    );
  }
  return {
    list: async () => [
      new Update({
        appId: testAppId,
        branch: "main",
        runtimeVersion: "1.0.0",
        updateId: "1700000000000",
      }),
    ],
    getFile: async (
      _ctx: AbortSignal,
      _update: Update,
      path: string,
    ): Promise<BucketFile | null> => {
      if (path === "rollback" && opts.rollback === "error") {
        throw new Error("rollback read boom");
      }
      if (path === "update-metadata.json" && opts.storedMetadata === "error") {
        throw new Error("stored metadata boom");
      }
      if (path === "metadata.json" && opts.metadata === "error") {
        throw new Error("metadata boom");
      }
      const body = files.get(path);
      if (body === undefined) {
        return null;
      }
      return new BucketFile({
        reader: bytesReader(new TextEncoder().encode(body)),
      });
    },
  } as unknown as UpdateStore;
}

test("list path: updateType error returns before the nil storedMetadata panic", async () => {
  const store = panicOrderStore({
    rollback: "error",
    storedMetadata: "missing",
    metadata: "missing",
  });
  setBucketInstanceForTest(new Bucket({ updateStore: store }));
  try {
    const repo = newBucketUpdateRepository(store);
    // Go reads the rollback marker before dereferencing storedMetadata,
    // so the read error is what surfaces, not a nil-pointer panic.
    await assert.rejects(
      repo.getUpdatesByRunTimeVersionAndBranchName(
        testCtx, testAppId, "1.0.0", "main", null, 10n,
      ),
      /failed to read the rollback marker: rollback read boom/,
    );
  } finally {
    resetBucketInstance();
  }
});

test("list path: metadata error skips the update before the nil panic", async () => {
  const store = panicOrderStore({
    rollback: "missing",
    storedMetadata: "missing",
    metadata: "error",
  });
  setBucketInstanceForTest(new Bucket({ updateStore: store }));
  try {
    const repo = newBucketUpdateRepository(store);
    const page = await repo.getUpdatesByRunTimeVersionAndBranchName(
      testCtx, testAppId, "1.0.0", "main", null, 10n,
    );
    assert.deepEqual(page.items ?? [], []);
  } finally {
    resetBucketInstance();
  }
});

test("list path: missing storedMetadata panics at the dereference", async () => {
  const store = panicOrderStore({
    rollback: "missing",
    storedMetadata: "missing",
    metadata: "missing",
  });
  setBucketInstanceForTest(new Bucket({ updateStore: store }));
  try {
    const repo = newBucketUpdateRepository(store);
    await assert.rejects(
      repo.getUpdatesByRunTimeVersionAndBranchName(
        testCtx, testAppId, "1.0.0", "main", null, 10n,
      ),
      /runtime error: invalid memory address or nil pointer dereference/,
    );
  } finally {
    resetBucketInstance();
  }
});

test("closeBucketFile rejections are absorbed on every path", async () => {
  const closing = (body: string): BucketFile => {
    const file = new BucketFile({
      reader: bytesReader(new TextEncoder().encode(body)),
    });
    (file as { close?: () => Promise<void> }).close = async () => {
      throw new Error("close boom");
    };
    return file;
  };
  const store = {
    getFile: async (
      _ctx: AbortSignal,
      _update: Update,
      path: string,
    ): Promise<BucketFile | null> => {
      if (path === "rollback" || path === ".check") {
        return closing("");
      }
      if (path === "update-metadata.json") {
        return closing("{not json");
      }
      return null;
    },
  } as unknown as UpdateStore;
  const repo = newBucketUpdateRepository(store);
  const update = new Update({
    appId: testAppId,
    branch: "main",
    runtimeVersion: "1.0.0",
    updateId: "1700000000000",
  });
  // Go discards deferred Close errors: both probes still answer.
  assert.equal(await repo.getUpdateType(testCtx, update), rollback);
  assert.equal(await repo.isUpdateValid(testCtx, update), true);
  // The decode error surfaces, not the close error.
  await assert.rejects(
    repo.getUpdateAssetMapping(testCtx, update),
    (err: unknown) =>
      err instanceof Error && !err.message.includes("close boom"),
  );
});

test("bucket list: negative and zero limits panic where Go panics", async () => {
  const emptyStore = {
    list: async () => null,
  } as unknown as UpdateStore;
  const emptyRepo = newBucketUpdateRepository(emptyStore);
  await assert.rejects(
    emptyRepo.getUpdatesByRunTimeVersionAndBranchName(
      testCtx, testAppId, "1.0.0", "main", null, -2n,
    ),
    /runtime error: makeslice: cap out of range/,
  );
  await assert.rejects(
    emptyRepo.getUpdatesByRunTimeVersionAndBranchName(
      testCtx, testAppId, "1.0.0", "main", null, -1n,
    ),
    /runtime error: index out of range \[-2\]/,
  );
  const zeroPage = await emptyRepo.getUpdatesByRunTimeVersionAndBranchName(
    testCtx, testAppId, "1.0.0", "main", null, 0n,
  );
  assert.deepEqual(zeroPage.items ?? [], []);
  assert.equal(zeroPage.nextCursor, null);
  // limit = 0 with a valid update present: Go reads items[-1].
  const store = panicOrderStore({
    rollback: "missing",
    storedMetadata: "present",
    metadata: "missing",
  });
  setBucketInstanceForTest(new Bucket({ updateStore: store }));
  try {
    const repo = newBucketUpdateRepository(store);
    await assert.rejects(
      repo.getUpdatesByRunTimeVersionAndBranchName(
        testCtx, testAppId, "1.0.0", "main", null, 0n,
      ),
      /runtime error: index out of range \[-1\]/,
    );
    const page = await repo.getUpdatesByRunTimeVersionAndBranchName(
      testCtx, testAppId, "1.0.0", "main", null, 10n,
    );
    assert.equal((page.items ?? []).length, 1);
    assert.equal(page.items?.[0]?.commitHash, "h");
  } finally {
    resetBucketInstance();
  }
});
