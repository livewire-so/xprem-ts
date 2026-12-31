import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AppConfig,
  KeysConfig,
  SigningKey,
  resetAppsForTest,
  setAppsForTest,
} from "../../config/apps.ts";
import type { BlobStore } from "../bucket/blobs.ts";
import type { InstanceStore } from "../bucket/instance.ts";
import type { UpdateStore } from "../bucket/updates.ts";
import type { Cache } from "../cache/cache.ts";
import { Auth, RuntimeVersionWithStats } from "../types/types.ts";
import { InsertAppParameters } from "./app_postgres.ts";
import { newBucketAppRepository } from "./app_bucket.ts";
import { newBucketAuthRepository } from "./auth_bucket.ts";
import { newBucketBlobRepository } from "./blob_bucket.ts";
import { newBucketBranchRepository } from "./branch_bucket.ts";
import { newBucketChannelRepository } from "./channel_bucket.ts";
import { errNotSupportedInStatelessMode } from "./errors.ts";
import { newBucketServerInstanceRepository } from "./server_instance_bucket.ts";
import { testAppId, testCtx } from "./test_helpers.ts";

test("blob bucket filters to existing hashes, preserving order", async () => {
  const existing = new Set([`${testAppId}:a`, `${testAppId}:c`]);
  const store = {
    exists: async (_ctx: AbortSignal, appId: string, hash: string) =>
      existing.has(`${appId}:${hash}`),
  } as BlobStore;
  const repo = newBucketBlobRepository(store);
  assert.deepEqual(
    await repo.filterExistingHashes(testCtx, testAppId, ["a", "b", "c"]),
    ["a", "c"],
  );
  assert.equal(await repo.filterExistingHashes(testCtx, testAppId, []), null);
  assert.equal(await repo.filterExistingHashes(testCtx, testAppId, null), null);
});

test("auth bucket fails closed without a credential", async () => {
  const repo = newBucketAuthRepository();
  await assert.rejects(
    repo.validateCliCredential(testCtx, testAppId, new Auth()),
    /Error validating expo auth: /,
  );
  await assert.rejects(
    repo.insertApiKey(testCtx, testAppId, "n", "hint", "hash"),
    (err: unknown) => err === errNotSupportedInStatelessMode,
  );
  await assert.rejects(
    repo.getApiKeysMetadataByAppId(testCtx, testAppId),
    (err: unknown) => err === errNotSupportedInStatelessMode,
  );
});

test("app bucket reads the registry and refuses writes", async () => {
  setAppsForTest([
    new AppConfig({ id: testAppId, name: "app-one" }),
    new AppConfig({ id: "other-id", name: "app-two" }),
  ]);
  try {
    const repo = newBucketAppRepository();
    const apps = await repo.getApps(testCtx);
    assert.deepEqual(
      (apps ?? []).map((a) => [a.id, a.name]),
      [
        [testAppId, "app-one"],
        ["other-id", "app-two"],
      ],
    );
    const app = await repo.getAppById(testCtx, testAppId);
    assert.equal(app.name, "app-one");
    app.name = "mutated";
    // Go returns the struct by value: the registry copy is unaffected.
    assert.equal((await repo.getAppById(testCtx, testAppId)).name, "app-one");
    await assert.rejects(
      repo.getAppById(testCtx, "missing"),
      /app not found: unknown app id "missing"/,
    );
    await assert.rejects(
      repo.insertApp(
        testCtx,
        new InsertAppParameters({ id: testAppId, name: "x" }),
      ),
      (err: unknown) => err === errNotSupportedInStatelessMode,
    );
    await assert.rejects(
      repo.deleteAppById(testCtx, testAppId),
      (err: unknown) => err === errNotSupportedInStatelessMode,
    );
    await assert.rejects(
      repo.updateAppNameById(testCtx, testAppId, "x"),
      (err: unknown) => err === errNotSupportedInStatelessMode,
    );
  } finally {
    resetAppsForTest();
  }
});

test("channel bucket refuses writes in stateless mode", async () => {
  const repo = newBucketChannelRepository();
  for (const call of [
    repo.insertChannel(testCtx, testAppId, null, "prod"),
    repo.deleteChannel(testCtx, "prod", testAppId),
    repo.getChannelNameByBranchName(testCtx, testAppId, "main"),
    repo.getBranchSurfing(testCtx, testAppId, "prod"),
  ]) {
    await assert.rejects(call, (err: unknown) =>
      err === errNotSupportedInStatelessMode,
    );
  }
});

test("branch bucket runtime stats sort newest first", async () => {
  const store = {
    runtimeVersions: async () => [
      new RuntimeVersionWithStats({
        runtimeVersion: "1.0.0",
        createdAt: "2026-01-01T00:00:00Z",
        numberOfUpdates: 0n,
      }),
      new RuntimeVersionWithStats({
        runtimeVersion: "2.0.0",
        createdAt: "2026-03-01T00:00:00Z",
        numberOfUpdates: 1n,
      }),
      new RuntimeVersionWithStats({
        runtimeVersion: "1.5.0",
        createdAt: "not-a-time",
        numberOfUpdates: 1n,
      }),
    ],
  } as unknown as UpdateStore;
  const repo = newBucketBranchRepository(store);
  const stats = await repo.getRuntimeVersionsWithUpdateStats(
    testCtx,
    testAppId,
    "main",
  );
  assert.deepEqual(
    (stats ?? []).map((s) => s.runtimeVersion),
    ["2.0.0", "1.0.0", "1.5.0"],
  );
  await assert.rejects(
    repo.insertBranch(testCtx, testAppId, "main"),
    /branch creation is only supported in db mode/,
  );
  await assert.rejects(
    repo.deleteBranchByName(testCtx, testAppId, "main"),
    /branch deletion is only supported in db mode/,
  );
});

interface FakeInstance {
  store: InstanceStore;
  persisted: string[];
  current: string;
}

function fakeInstance(initial: string): FakeInstance {
  const state: FakeInstance = {
    persisted: [],
    current: initial,
    store: null as unknown as InstanceStore,
  };
  state.store = {
    id: async () => state.current,
    persist: async (_ctx: AbortSignal, id: string) => {
      state.persisted.push(id);
      state.current = id;
    },
  } as unknown as InstanceStore;
  return state;
}

function fakeCache(lockResults: boolean[]): Cache & { deleted: string[] } {
  const state = {
    deleted: [] as string[],
    tryLock: async () => lockResults.shift() ?? false,
    delete: async (key: string) => {
      state.deleted.push(key);
    },
  };
  return state as unknown as Cache & { deleted: string[] };
}

test("server instance bucket returns the persisted id without locking", async () => {
  const instance = fakeInstance("existing-id");
  const cache = fakeCache([]);
  const repo = newBucketServerInstanceRepository(instance.store, cache);
  assert.equal(await repo.getOrCreateInstanceId(testCtx), "existing-id");
  assert.deepEqual(instance.persisted, []);
  assert.deepEqual(cache.deleted, []);
});

test("server instance bucket mints, persists, and releases the lock", async () => {
  const instance = fakeInstance("");
  const cache = fakeCache([true]);
  const repo = newBucketServerInstanceRepository(instance.store, cache, {
    randomBytes: (length) => new Uint8Array(length).fill(0x11),
    sleep: async () => {},
  });
  const id = await repo.getOrCreateInstanceId(testCtx);
  assert.equal(id, "11111111-1111-4111-9111-111111111111");
  assert.deepEqual(instance.persisted, [id]);
  assert.deepEqual(cache.deleted, ["instance-id-lock"]);
});

test("server instance bucket adopts a racer's id while waiting", async () => {
  const instance = fakeInstance("");
  const cache = fakeCache([false]);
  let sleeps = 0;
  const repo = newBucketServerInstanceRepository(instance.store, cache, {
    sleep: async () => {
      sleeps++;
      instance.current = "racer-id";
    },
  });
  assert.equal(await repo.getOrCreateInstanceId(testCtx), "racer-id");
  assert.equal(sleeps, 1);
  assert.deepEqual(instance.persisted, []);
});

test("server instance bucket fails closed on a broken random source", async () => {
  const instance = fakeInstance("");
  const cache = fakeCache([true]);
  const repo = newBucketServerInstanceRepository(instance.store, cache, {
    randomBytes: () => {
      throw new Error("entropy unavailable");
    },
    sleep: async () => {},
  });
  await assert.rejects(repo.getOrCreateInstanceId(testCtx), /entropy/);
  assert.deepEqual(instance.persisted, []);
  // The lock is still released.
  assert.deepEqual(cache.deleted, ["instance-id-lock"]);
});

test("app bucket copies the signing-keys map out of the registry", async () => {
  const registryKeys = new Map([
    [
      "k1",
      new SigningKey({
        keys: new KeysConfig({ publicB64: "pub", privateB64: "priv" }),
        createdAt: 5n,
      }),
    ],
  ]);
  setAppsForTest([
    new AppConfig({
      id: testAppId,
      name: "app-one",
      additionalSigningKeys: registryKeys,
    }),
  ]);
  try {
    const repo = newBucketAppRepository();
    const app = await repo.getAppById(testCtx, testAppId);
    assert.notEqual(app.additionalSigningKeys, registryKeys);
    const copied = app.additionalSigningKeys?.get("k1");
    assert.equal(copied?.keys.publicB64, "pub");
    if (copied !== undefined) {
      copied.keys.publicB64 = "mutated";
    }
    app.additionalSigningKeys?.delete("k1");
    // The registry map and its keys are unreachable from the copy.
    assert.equal(registryKeys.get("k1")?.keys.publicB64, "pub");
    const again = await repo.getAppById(testCtx, testAppId);
    assert.equal(
      again.additionalSigningKeys?.get("k1")?.keys.publicB64,
      "pub",
    );
  } finally {
    resetAppsForTest();
  }
});
