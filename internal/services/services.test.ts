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
import { getCache, initCache, resetCacheForTest } from "../cache/cache.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { Event } from "../auditlog/auditlog.ts";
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
  DeploymentService,
  errLaunchAssetRequired,
  FileUploadItem,
  fileRoleAsset,
  fileRoleConfig,
  fileRoleLaunch,
  RequestUploadURLParams,
} from "./deployment_service.ts";
import { recordManagementEvent } from "./audit_events.ts";
import {
  cachedUpdateByUuid,
  extractRawJsonField,
  updateByUuidCacheKey,
} from "./protocol_cache.ts";
import { isBareEmailAddress } from "./user_service.ts";
import { errAlreadyRunning } from "../jobs/client.ts";
import { gzippedSize, isAlreadyRunning } from "./bsdiff_service.ts";
import { HeaderDictionary } from "./header_dictionary.ts";
import { PatchCache } from "./patch_cache.ts";
import {
  backgroundContext,
  initServicesDeps,
  resetServicesDepsForTest,
  supervisedTask,
  withWaitUntil,
  type ServiceContext,
} from "./request_context.ts";
import {
  errRolloutsRequireControlPlane,
  RolloutRequestError,
  RolloutService,
  type RolloutRepository,
} from "./rollout_service.ts";
import type { PatchStore } from "./storage.ts";
import { errorsIs, PortError } from "../types/errors.ts";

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
  createdPercentage: bigint | null = null;
  setExpected: string | null | undefined = undefined;
  clearExpected: string | null | undefined = undefined;

  async createChannelRollout(
    _ctx: AbortSignal,
    _id: string,
    _appId: string,
    _channelName: string,
    _branchName: string,
    percentage: bigint,
  ): Promise<bigint> {
    this.createdPercentage = percentage;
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
  async setUpdateRolloutPercentage(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
    _runtimeVersion: string,
    _percentage: bigint,
    expectedUpdateId: string | null,
  ): Promise<bigint> {
    this.setExpected = expectedUpdateId;
    return this.setRows;
  }
  async clearUpdateRollout(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
    _runtimeVersion: string,
    expectedUpdateId: string | null,
  ): Promise<bigint> {
    this.cleared++;
    this.clearExpected = expectedUpdateId;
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
  const updateRepo = {
    getUpdate: async () =>
      new Update({ appId: "app", branch: "main", updateId: "41" }),
    getUpdateType: async () => "normal",
  };
  return new RolloutService(
    repo,
    never as never,
    updateRepo as never,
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

test("rollout: revert preflight refuses before clearing when control is gone", async () => {
  const repo = new FakeRolloutRepo();
  repo.active = [
    new RolloutUpdate({
      updateId: "42",
      platform: "ios",
      percentage: 5n,
      controlUpdateId: "41",
    }),
  ];
  const never = new Proxy(
    {},
    {
      get() {
        throw new Error("unexpected dependency call");
      },
    },
  );
  const service = new RolloutService(
    repo,
    never as never,
    { getUpdate: async () => null } as never,
    never as never,
  );
  await assert.rejects(
    service.revertUpdateRollout(backgroundContext(), "app", "main", "1.0", null),
    /control update 41 not found for rollout revert/,
  );
  // The percentage restriction stays in place: the broken update
  // is not promoted to every device by a failed revert.
  assert.equal(repo.cleared, 0);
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

// --- review fixes: supervised background work ---

test("supervisedTask registers with waitUntil and absorbs failures", async () => {
  const registered: Promise<unknown>[] = [];
  const ctx = withWaitUntil(backgroundContext(), (p) => {
    registered.push(p);
  });
  let ran = false;
  supervisedTask(ctx, async () => {
    ran = true;
  });
  assert.equal(registered.length, 1);
  await registered[0];
  assert.ok(ran);

  const errors: unknown[] = [];
  supervisedTask(
    ctx,
    async () => {
      throw new Error("boom");
    },
    (err) => errors.push(err),
  );
  await registered[1];
  assert.equal(errors.length, 1);

  // Synchronous throw from the factory, and a throwing waitUntil,
  // are absorbed too.
  supervisedTask(
    ctx,
    () => {
      throw new Error("sync");
    },
    (err) => errors.push(err),
  );
  const badCtx = withWaitUntil(backgroundContext(), () => {
    throw new Error("waitUntil gone");
  });
  supervisedTask(badCtx, async () => {}, (err) => errors.push(err));
  assert.equal(errors.length, 3);
});

test("audit events ride the waitUntil seam, failures logged not thrown", async () => {
  resetServicesDepsForTest();
  const logs: string[] = [];
  initServicesDeps({ log: (line) => logs.push(line), print: () => {} });
  const registered: Promise<unknown>[] = [];
  const ctx: ServiceContext = withWaitUntil(backgroundContext(), (p) => {
    registered.push(p);
  });
  let recorded = 0;
  recordManagementEvent(
    ctx,
    async () => {
      recorded++;
      throw new Error("db down");
    },
    new Event({ action: "test.action" as never }),
  );
  assert.equal(registered.length, 1);
  await registered[0];
  assert.equal(recorded, 1);
  assert.ok(logs.some((line) => line.includes("[audit]")));
  resetServicesDepsForTest();
});

test("patch cache: null reader fails closed, never empty bytes", async () => {
  const store = new FakePatchStore();
  store.bodies.set("app/main/t1/s1", new Uint8Array([1]));
  const nullReaderStore: PatchStore = {
    ...store,
    async exists() {
      return true;
    },
    async get() {
      return new BucketFile({ reader: null });
    },
    async put() {},
    async deleteBranch() {},
  };
  const cache = new PatchCache(nullReaderStore, 1024n);
  await assert.rejects(
    cache.get(backgroundContext(), "app", "main", "t1", "s1"),
    /no reader/,
  );
});

test("extractRawJsonField scans raw values, rejects non-objects", () => {
  assert.equal(extractRawJsonField('{"a":1,"b":"x"}', "a"), "1");
  assert.equal(
    extractRawJsonField('{"a":{"b":"},\"a\":2"},"a":3}', "a"),
    '{"b":"},\"a\":2"}',
  );
  assert.equal(extractRawJsonField(' { "a" : [1, {"x":2}] } ', "a"), '[1, {"x":2}]');
  assert.equal(extractRawJsonField('{"a":null}', "a"), "null");
  assert.equal(extractRawJsonField('"a"', "a"), null);
  assert.equal(extractRawJsonField("[1,2]", "a"), null);
  assert.equal(extractRawJsonField("123", "a"), null);
  assert.equal(extractRawJsonField('{"b":1}', "a"), null);
  assert.equal(extractRawJsonField('{"a":}', "a"), null);
  assert.equal(extractRawJsonField("", "a"), null);
});

test("cachedUpdateByUuid preserves int64 and misses on junk payloads", async () => {
  resetConfigForTest();
  initConfigDefaults(() => "");
  resetCacheForTest();
  initCache({ version: "test" });
  const cache = await getCache();
  assert.ok(cache !== null);
  const createdAt = 1767323045123456789n; // past 2^53: JSON.parse rounds it
  const key = updateByUuidCacheKey("app", "uuid-1");
  await cache.set(
    key,
    '{"update":{"appId":"app","branch":"main","runtimeVersion":"1",' +
      '"updateId":"42","createdAt":' + createdAt.toString() + "}}",
    60,
  );
  let repoReads = 0;
  const repo = {
    async getUpdateByUUID(): Promise<Update | null> {
      repoReads++;
      return new Update({ appId: "app", updateId: "from-repo" });
    },
  } as never;
  const hit = await cachedUpdateByUuid(backgroundContext(), repo, "app", "uuid-1");
  assert.equal(hit?.createdAt, createdAt);
  assert.equal(repoReads, 0);

  // Non-object / wrong-shaped payloads are misses, not "unknown".
  for (const junk of ['"x"', "123", "[]", "null", '{"other":1}', '{"update":5}']) {
    await cache.set(key, junk, 60);
    const got = await cachedUpdateByUuid(backgroundContext(), repo, "app", "uuid-1");
    assert.equal(got?.updateId, "from-repo", junk);
  }
  // Explicit null is the authoritative unknown.
  await cache.set(key, '{"update":null}', 60);
  assert.equal(
    await cachedUpdateByUuid(backgroundContext(), repo, "app", "uuid-1"),
    null,
  );
  resetCacheForTest();
});

test("rollout: NaN and fractional percentages are 400, bigint reaches repo", async () => {
  const repo = new FakeRolloutRepo();
  const service = rolloutService(repo);
  const ctx = backgroundContext();
  for (const bad of [Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      service.startChannelRollout(ctx, "app", "prod", "next", bad),
      (err: unknown) =>
        err instanceof RolloutRequestError && err.status === 400,
    );
    await assert.rejects(
      service.updateChannelRolloutPercentage(ctx, "app", "prod", bad),
      (err: unknown) =>
        err instanceof RolloutRequestError && err.status === 400,
    );
    await assert.rejects(
      service.setUpdateRolloutPercentage(ctx, "app", "main", "1.0", bad, null),
      (err: unknown) =>
        err instanceof RolloutRequestError && err.status === 400,
    );
  }
  await service.startChannelRollout(ctx, "app", "prod", "next", 25n);
  assert.equal(repo.createdPercentage, 25n);
});

test("rollout: expectedUpdateId binds the claim writes", async () => {
  const repo = new FakeRolloutRepo();
  repo.active = [
    new RolloutUpdate({ updateId: "42", platform: "ios", percentage: 50n }),
  ];
  const service = rolloutService(repo);
  const ctx = backgroundContext();
  await service.setUpdateRolloutPercentage(ctx, "app", "main", "1.0", 60, "42");
  assert.equal(repo.setExpected, "42");
  await service.setUpdateRolloutPercentage(ctx, "app", "main", "1.0", 100, "42");
  assert.equal(repo.clearExpected, "42");
  repo.clearExpected = undefined;
  await assert.rejects(
    service.revertUpdateRollout(ctx, "app", "main", "1.0", "42"),
  );
  assert.equal(repo.clearExpected, "42");
});

test("deployment: rollout percentage validated before any write", async () => {
  const never = new Proxy(
    {},
    {
      get() {
        throw new Error("dependency must not be reached");
      },
    },
  );
  const service = new DeploymentService(
    never as never,
    never as never,
    never as never,
    never as never,
    never as never,
    null,
  );
  for (const bad of [0, 100, -1, Number.NaN, 12.5]) {
    await assert.rejects(
      service.requestUploadUrls(
        backgroundContext(),
        new RequestUploadURLParams({
          appId: "app",
          branchName: "main",
          runtimeVersion: "1",
          rolloutPercentage: bad,
        }),
      ),
      (err: unknown) =>
        err instanceof RolloutRequestError && err.status === 400,
      String(bad),
    );
  }
});

test("isBareEmailAddress matches Go mail.ParseAddress bare form", () => {
  for (const ok of [
    "o'brien@example.com",
    "a@localhost",
    "a@[127.0.0.1]",
    "a@[::1]",
    '"quoted local"@example.com',
    '"a@b"@example.com',
    "first.last+tag@sub.example.co",
    "a@-b-.com",
  ]) {
    assert.ok(isBareEmailAddress(ok), ok);
  }
  for (const bad of [
    "Jane <jane@acme.dev>",
    "a@example.com (comment)",
    " a@example.com",
    "a b@example.com",
    "a..b@example.com",
    ".a@example.com",
    "a.@example.com",
    "a@example..com",
    "a@[999.1.1.1]",
    "a@[foo]",
    "a@[]",
    "@example.com",
    "a@",
    "a@@example.com",
    '"unterminated@example.com',
  ]) {
    assert.ok(!isBareEmailAddress(bad), bad);
  }
});

test("isAlreadyRunning is sentinel identity, not code matching", () => {
  assert.ok(isAlreadyRunning(errAlreadyRunning));
  const wrapped = new (class extends Error {
    cause = errAlreadyRunning;
  })("wrap");
  assert.ok(isAlreadyRunning(wrapped));
  assert.ok(
    isAlreadyRunning(new PortError("wrap", { causes: [errAlreadyRunning] })),
  );
  // A same-code lookalike is not the jobs sentinel.
  const lookalike = new PortError("already running", {
    code: "ErrAlreadyRunning",
  });
  assert.ok(!isAlreadyRunning(lookalike));
  assert.ok(!isAlreadyRunning(new Error("nope")));
  assert.ok(!isAlreadyRunning(null));
});

test("gzippedSize returns a size and never floats a rejection", async () => {
  const size = await gzippedSize(new Uint8Array(1000).fill(7));
  assert.ok(size > 0 && size < 1000);
  assert.ok((await gzippedSize(new Uint8Array(0))) > 0);
});
