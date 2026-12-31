// Stage-5 services shard tests: header dictionary, surf blocks,
// branch rules, patch cache, deployment asset mapping, rollout
// guards and bsdiff planning. Auth surfaces live in auth.test.ts.

import assert from "node:assert/strict";
import test from "node:test";

import {
  BranchSurfing,
  BucketFile,
  ChannelResolution,
  ChannelRolloutInfo,
  RolloutUpdate,
  Update,
  UpdateAssetMapping,
  ShapedAsset,
} from "../types/types.ts";
import { bytesReader } from "../bucket/bucket.ts";
import {
  parseSurfBlockTokens,
  setSurfBlocked,
  surfBlockToken,
  SurfBlockSet,
} from "./branch_surf_block.ts";
import {
  BranchResolutionRequest,
  defaultBranchRules,
  resolveBranchCandidates,
} from "./branch_rules.ts";
import {
  assetMapping,
  errLaunchAssetRequired,
  FileUploadItem,
  fileRoleAsset,
  fileRoleConfig,
  fileRoleLaunch,
} from "./deployment_service.ts";
import { HeaderDictionary } from "./header_dictionary.ts";
import { PatchCache } from "./patch_cache.ts";
import { backgroundContext } from "./request_context.ts";
import {
  errRolloutsRequireControlPlane,
  RolloutRequestError,
  RolloutService,
  type RolloutRepository,
} from "./rollout_service.ts";
import type { PatchStore } from "./storage.ts";
import { errorsIs } from "../types/errors.ts";

test("header dictionary encodes sorted, escapes, drops unsafe", () => {
  const dict = new HeaderDictionary();
  dict.set("b-key", 'va"l\\ue');
  dict.set("a-key", "plain");
  assert.equal(dict.encode(), 'a-key="plain", b-key="va\\"l\\\\ue"');
  dict.set("bad", "line\nbreak");
  dict.set("empty", "");
  dict.set("huge", "x".repeat(513));
  assert.equal(dict.encode(), 'a-key="plain", b-key="va\\"l\\\\ue"');
  dict.set("a-key", "replaced");
  assert.match(dict.encode(), /^a-key="replaced"/);
});

test("surf block token is branch+update specific", () => {
  const token = surfBlockToken("feature", "123");
  // Golden: base64url("feature" + NUL + "123"), no padding.
  assert.equal(token, "ZmVhdHVyZQAxMjM");
  assert.equal(surfBlockToken("main", "42"), "bWFpbgA0Mg");
  assert.notEqual(token, surfBlockToken("feature", "124"));
  assert.notEqual(token, surfBlockToken("other", "123"));
  const set = new SurfBlockSet();
  set.tokensInternal.add(token);
  assert.ok(set.contains("feature", "123"));
  assert.ok(!set.contains("feature", "124"));
});

test("parseSurfBlockTokens bounds count and drops junk", () => {
  const raw = " abc , not!base64, def, ghi, jkl, mno, pqr, stu ";
  assert.deepEqual(parseSurfBlockTokens(raw), ["abc", "def", "ghi", "jkl", "mno"]);
  assert.deepEqual(parseSurfBlockTokens(""), []);
});

test("setSurfBlocked keeps carried tokens, dedups, caps", () => {
  const dict = new HeaderDictionary();
  const carried = ["tok1", "tok2", "tok1"].join(",");
  setSurfBlocked(dict, carried, "tok2");
  assert.equal(dict.encode(), 'xprem-surf-blocked="tok2,tok1"');
});

function surfRequest(overrides: Partial<BranchResolutionRequest>): BranchResolutionRequest {
  return new BranchResolutionRequest({
    appId: "app",
    channelName: "production",
    clientId: "device-1",
    mapping: new ChannelResolution({ branchName: "main" }),
    surfing: new BranchSurfing({ enabled: true, pattern: "*" }),
    ...overrides,
  });
}

test("branch rules: surf wins, mapped fallback kept", async () => {
  const ctx = backgroundContext();
  const candidates = await resolveBranchCandidates(
    ctx,
    defaultBranchRules(),
    surfRequest({ requestedBranch: "feature" }),
  );
  assert.deepEqual(candidates, ["feature", "main"]);
});

test("branch rules: asking for mapped branch is not a surf", async () => {
  const ctx = backgroundContext();
  const candidates = await resolveBranchCandidates(
    ctx,
    defaultBranchRules(),
    surfRequest({ requestedBranch: "main" }),
  );
  assert.deepEqual(candidates, ["main"]);
});

test("branch rules: surfing disabled falls to default", async () => {
  const ctx = backgroundContext();
  const candidates = await resolveBranchCandidates(
    ctx,
    defaultBranchRules(),
    surfRequest({
      requestedBranch: "feature",
      surfing: new BranchSurfing({ enabled: false, pattern: "*" }),
    }),
  );
  assert.deepEqual(candidates, ["main"]);
});

test("branch rules: channel rollout buckets deterministically", async () => {
  const ctx = backgroundContext();
  const mapping = new ChannelResolution({
    branchName: "main",
    rollout: new ChannelRolloutInfo({
      id: "rollout-1",
      branchName: "next",
      percentage: 100n,
    }),
  });
  const candidates = await resolveBranchCandidates(
    ctx,
    defaultBranchRules(),
    surfRequest({ mapping }),
  );
  assert.deepEqual(candidates, ["next", "main"]);
});

class FakePatchStore implements PatchStore {
  bodies = new Map<string, Uint8Array>();
  reads = 0;

  key(appId: string, branch: string, target: string, source: string): string {
    return [appId, branch, target, source].join("/");
  }

  async exists(): Promise<boolean> {
    return false;
  }

  async get(
    _ctx: AbortSignal,
    appId: string,
    branch: string,
    target: string,
    source: string,
  ): Promise<BucketFile | null> {
    this.reads++;
    const body = this.bodies.get(this.key(appId, branch, target, source));
    if (body === undefined) return null;
    return new BucketFile({ reader: bytesReader(body) });
  }

  async put(): Promise<void> {}
  async deleteBranch(): Promise<void> {}
}

test("patch cache: miss, hit, singleflight, missing not stored", async () => {
  const store = new FakePatchStore();
  store.bodies.set("app/main/t1/s1", new Uint8Array([1, 2, 3]));
  const cache = new PatchCache(store, 1024n);
  const ctx = backgroundContext();
  const [a, b] = await Promise.all([
    cache.get(ctx, "app", "main", "t1", "s1"),
    cache.get(ctx, "app", "main", "t1", "s1"),
  ]);
  assert.deepEqual([...(a as Uint8Array)], [1, 2, 3]);
  assert.equal(a, b);
  assert.equal(store.reads, 1);
  const hit = await cache.get(ctx, "app", "main", "t1", "s1");
  assert.deepEqual([...(hit as Uint8Array)], [1, 2, 3]);
  assert.equal(store.reads, 1);
  assert.equal(await cache.get(ctx, "app", "main", "t2", "s2"), null);
  assert.equal(await cache.get(ctx, "app", "main", "t2", "s2"), null);
  assert.equal(store.reads, 3);
});

test("patch cache: LRU eviction by bytes", async () => {
  const store = new FakePatchStore();
  store.bodies.set("app/main/t1/s1", new Uint8Array(60));
  store.bodies.set("app/main/t2/s2", new Uint8Array(60));
  const cache = new PatchCache(store, 100n);
  const ctx = backgroundContext();
  await cache.get(ctx, "app", "main", "t1", "s1");
  await cache.get(ctx, "app", "main", "t2", "s2");
  const readsBefore = store.reads;
  await cache.get(ctx, "app", "main", "t1", "s1");
  assert.equal(store.reads, readsBefore + 1, "evicted entry is re-read");
});

test("assetMapping requires exactly one launch asset", () => {
  const launch = new FileUploadItem({
    path: "bundle.js",
    hash: "h1",
    ext: "js",
    role: fileRoleLaunch,
  });
  const asset = new FileUploadItem({
    path: "img.png",
    hash: "h2",
    ext: "png",
    role: fileRoleAsset,
  });
  const config = new FileUploadItem({
    path: "expoConfig.json",
    hash: "h3",
    role: fileRoleConfig,
  });
  const mapping = assetMapping([launch, asset, config]);
  assert.equal(mapping.launchAsset.hash, "h1");
  assert.equal(mapping.launchAsset.fileExtension, ".bundle");
  assert.equal(mapping.assets?.length, 1);
  assert.equal(mapping.configFiles?.length, 1);
  assert.throws(
    () => assetMapping([asset]),
    (err: unknown) => errorsIs(err, errLaunchAssetRequired),
  );
  assert.throws(
    () => assetMapping([launch, launch]),
    (err: unknown) => errorsIs(err, errLaunchAssetRequired),
  );
});

// --- rollout guards ---

class FakeRolloutRepo implements RolloutRepository {
  active: RolloutUpdate[] = [];
  cleared = 0;
  setRows = 1n;
  clearRows = 1n;

  async createChannelRollout(): Promise<bigint> {
    return 1n;
  }
  async getChannelRollout(): Promise<null> {
    return null;
  }
  async updateChannelRolloutPercentage(): Promise<bigint> {
    return 1n;
  }
  async deleteChannelRollout(): Promise<bigint> {
    return 1n;
  }
  async promoteChannelRollout(): Promise<bigint> {
    return 1n;
  }
  async getChannelRolloutsByBranch(): Promise<string[]> {
    return [];
  }
  async getActiveRolloutUpdates(): Promise<RolloutUpdate[]> {
    return this.active;
  }
  async setUpdateRolloutPercentage(): Promise<bigint> {
    return this.setRows;
  }
  async clearUpdateRollout(): Promise<bigint> {
    this.cleared++;
    return this.clearRows;
  }
}

function rolloutService(repo: RolloutRepository | null): RolloutService {
  const never = new Proxy(
    {},
    {
      get() {
        throw new Error("unexpected dependency call");
      },
    },
  );
  return new RolloutService(
    repo,
    never as never,
    never as never,
    never as never,
  );
}

test("rollout: stateless refuses every operation", async () => {
  const service = rolloutService(null);
  await assert.rejects(
    service.startChannelRollout(backgroundContext(), "app", "prod", "next", 10),
    (err: unknown) => errorsIs(err, errRolloutsRequireControlPlane),
  );
});

test("rollout: percentage bounds and 100 guidance", async () => {
  const service = rolloutService(new FakeRolloutRepo());
  const ctx = backgroundContext();
  await assert.rejects(
    service.startChannelRollout(ctx, "app", "prod", "next", 100),
    (err: unknown) =>
      err instanceof RolloutRequestError && err.status === 400,
  );
  await assert.rejects(
    service.updateChannelRolloutPercentage(ctx, "app", "prod", 100),
    (err: unknown) =>
      err instanceof RolloutRequestError &&
      err.messageText.includes("promote"),
  );
  await assert.rejects(
    service.endChannelRollout(ctx, "app", "prod", "sideways"),
    (err: unknown) =>
      err instanceof RolloutRequestError && err.status === 400,
  );
});

test("rollout: monotonic increase and expected id guard", async () => {
  const repo = new FakeRolloutRepo();
  repo.active = [
    new RolloutUpdate({
      updateId: "42",
      platform: "ios",
      percentage: 50n,
      controlUpdateId: "41",
    }),
  ];
  const service = rolloutService(repo);
  const ctx = backgroundContext();
  await assert.rejects(
    service.setUpdateRolloutPercentage(ctx, "app", "main", "1.0", 50, null),
    (err: unknown) =>
      err instanceof RolloutRequestError &&
      err.messageText.includes("only increase"),
  );
  await assert.rejects(
    service.setUpdateRolloutPercentage(ctx, "app", "main", "1.0", 60, "999"),
    (err: unknown) =>
      err instanceof RolloutRequestError && err.status === 409,
  );
  const before = await service.setUpdateRolloutPercentage(
    ctx,
    "app",
    "main",
    "1.0",
    60,
    "42",
  );
  assert.equal(before.length, 1);
});

test("rollout: 100 clears without audit-path percentage write", async () => {
  const repo = new FakeRolloutRepo();
  repo.active = [
    new RolloutUpdate({ updateId: "42", platform: "ios", percentage: 50n }),
  ];
  const service = rolloutService(repo);
  await service.setUpdateRolloutPercentage(
    backgroundContext(),
    "app",
    "main",
    "1.0",
    100,
    null,
  );
  assert.equal(repo.cleared, 1);
});

test("rollout: revert claim failure does not republish", async () => {
  const repo = new FakeRolloutRepo();
  repo.active = [
    new RolloutUpdate({
      updateId: "42",
      platform: "ios",
      percentage: 50n,
      controlUpdateId: "41",
    }),
  ];
  repo.clearRows = 0n;
  const service = rolloutService(repo);
  await assert.rejects(
    service.revertUpdateRollout(backgroundContext(), "app", "main", "1.0", null),
    (err: unknown) =>
      err instanceof RolloutRequestError && err.status === 409,
  );
});

test("update asset mapping shape sanity", () => {
  const mapping = new UpdateAssetMapping({
    launchAsset: new ShapedAsset({ hash: "h" }),
    assets: [],
  });
  assert.equal(mapping.launchAsset.hash, "h");
  const update = new Update({ appId: "a", branch: "main", updateId: "1" });
  assert.equal(update.branch, "main");
});
