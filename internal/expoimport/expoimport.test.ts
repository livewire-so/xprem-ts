// Judge tests adapted from service_test.go / history_test.go with
// fakes for the services and provider deps.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { AppConfig, KeysConfig } from "../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import type { BlobStore } from "../bucket/blobs.ts";
import type { UpdateStore } from "../bucket/updates.ts";
import { createHash, getBase64UrlEncoding } from "../crypto/crypto.ts";
import { newTracker } from "../jobs/tracker.ts";
import {
  HistoryAsset,
  HistoryManifest,
  HistoryUpdate,
  ServedManifest,
} from "../providers/expo/history.ts";
import {
  ImportChannel,
  ProjectStructure,
} from "../providers/expo/import.ts";
import type { ImportUpdateParams } from "../repository/update_postgres.ts";
import { Auth } from "../types/types.ts";
import { PortError } from "../types/errors.ts";
import {
  copyHistory,
  decodeExpoHistoryArgs,
  errHistoryJobNotFound,
  ExpoHistoryArgs,
  historyJobStatus,
  cancelHistoryJob,
} from "./history.ts";
import { buildImportPlan, Service } from "./service.ts";
import { JobRow } from "../jobs/client.ts";
import type { AppService } from "../services/app_service.ts";
import type { BranchService } from "../services/branch_service.ts";
import type { ChannelService } from "../services/channel_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import type { UpdateRepository } from "../services/update_service.ts";
import { utf8Bytes } from "../gostd/strings.ts";

const APP_ID = "22222222-2222-4222-8222-222222222222";
const UPDATE_ID = "33333333-3333-4333-8333-333333333333";
const auth = new Auth({ token: "expo-token" });
const signal = () => new AbortController().signal;
const ctx = (): ServiceContext => ({ signal: signal() });

beforeEach(() => {
  resetConfigForTest();
  initConfigDefaults((key) => (key === "DB_URL" ? "postgres://fake" : ""));
});

interface Fakes {
  service: Service;
  createdBranches: string[];
  createdChannels: Array<[string | null, string]>;
  deletedApps: string[];
  imported: ImportUpdateParams[];
  putFiles: string[];
  blobPuts: string[];
  occupied: boolean;
  insertResult: boolean;
  manifest: ServedManifest;
  assetBytes: Uint8Array;
}

function makeFakes(): Fakes {
  const fakes: Partial<Fakes> = {
    createdBranches: [],
    createdChannels: [],
    deletedApps: [],
    imported: [],
    putFiles: [],
    blobPuts: [],
    occupied: false,
    insertResult: true,
    assetBytes: utf8Bytes("bundle-bytes"),
  };
  const launchHash = getBase64UrlEncoding(
    createHash(fakes.assetBytes as Uint8Array, "sha256", "base64"),
  );
  fakes.manifest = new ServedManifest({
    manifest: new HistoryManifest({
      launchAsset: new HistoryAsset({
        key: "launch",
        hash: launchHash,
        contentType: "",
        fileExtension: ".js",
        url: "https://assets.example/launch",
      }),
      assets: [],
      extra: new Map([["expoClient", { name: "app" }]]),
    }),
    assetRequestHeaders: new Map(),
  });
  const apps = {
    getAppById: async (_ctx: ServiceContext, id: string) => {
      throw new PortError(`app ${id} not found`);
    },
    createAppWithId: async (_ctx: ServiceContext, appId: string) => appId,
    deleteApp: async (_ctx: ServiceContext, app: AppConfig) => {
      fakes.deletedApps?.push(app.id);
    },
  };
  const branches = {
    createBranch: async (_ctx: ServiceContext, _appId: string, name: string) => {
      fakes.createdBranches?.push(name);
      return 1n;
    },
    upsertBranchAndRuntimeVersion: async () => undefined,
  };
  const channels = {
    createChannel: async (
      _ctx: ServiceContext,
      _appId: string,
      branchName: string | null,
      name: string,
    ) => {
      fakes.createdChannels?.push([branchName, name]);
      return 1n;
    },
  };
  const updateRepo = {
    updateExists: async () => fakes.occupied as boolean,
    importUpdate: async (_ctx: AbortSignal, params: ImportUpdateParams) => {
      fakes.imported?.push(params);
      return fakes.insertResult as boolean;
    },
  };
  const blobStore = {
    exists: async () => false,
    put: async (_ctx: AbortSignal, _appId: string, hash: string) => {
      fakes.blobPuts?.push(hash);
    },
  } as unknown as BlobStore;
  const updateStore = {
    putFile: async (
      _ctx: AbortSignal,
      _update: unknown,
      path: string,
    ) => {
      fakes.putFiles?.push(path);
    },
    delete: async () => undefined,
  } as unknown as UpdateStore;
  fakes.service = new Service(
    apps as unknown as AppService,
    branches as unknown as BranchService,
    channels as unknown as ChannelService,
    updateRepo as unknown as UpdateRepository,
    null,
    blobStore,
    updateStore,
    {
      fetchProjectStructure: async () =>
        new ProjectStructure({
          name: "My App",
          branches: ["main", "cas"],
          channels: [
            new ImportChannel({ name: "production", branchName: "main" }),
            new ImportChannel({ name: "orphan", branchName: "cas" }),
            new ImportChannel({ name: "lost", unresolvedBranchId: "x" }),
          ],
        }),
      fetchServedManifest: async () => fakes.manifest as ServedManifest,
      downloadAsset: async () => fakes.assetBytes as Uint8Array,
      fetchUpdateGroups: async () => [],
      fetchAccountApps: async () => [],
    },
  );
  return fakes as Fakes;
}

test("plan: reserved branch skipped, orphan channel unmapped with warning", () => {
  const plan = buildImportPlan(
    APP_ID,
    new ProjectStructure({
      name: "My App",
      branches: ["main", "cas"],
      channels: [
        new ImportChannel({ name: "production", branchName: "main" }),
        new ImportChannel({ name: "orphan", branchName: "cas" }),
      ],
    }),
  );
  assert.equal(plan.branches?.[1].skipReason.includes("reserved"), true);
  assert.equal(plan.channels?.[0].mappedBranch, "main");
  assert.equal(plan.channels?.[1].mappedBranch, "");
  assert.match(plan.channels?.[1].warning ?? "", /not imported/);
});

test("import executes plan; history limit validated; rollback on failure", async () => {
  const fakes = makeFakes();
  const result = await fakes.service.importApp(
    ctx(),
    auth,
    APP_ID.toUpperCase(),
    new KeysConfig(),
    0,
  );
  assert.equal(result.appId, APP_ID);
  assert.equal(result.branchCount, 1);
  assert.equal(result.channelCount, 3);
  assert.equal(result.skipped?.length, 1);
  assert.equal(result.warnings?.length, 2);
  assert.deepEqual(fakes.createdBranches, ["main"]);

  await assert.rejects(
    fakes.service.importApp(ctx(), auth, APP_ID, new KeysConfig(), 51),
  );
  await assert.rejects(
    fakes.service.importApp(ctx(), auth, "not-a-uuid", new KeysConfig(), 0),
  );
  await assert.rejects(
    fakes.service.listImportableApps(ctx(), new Auth({})),
  );
});

test("copyHistory imports oldest first, writes config, skips bad platform", async () => {
  const fakes = makeFakes();
  const update = (id: string, platform: string, createdAt: string) =>
    new HistoryUpdate({
      id,
      group: UPDATE_ID,
      branchName: "main",
      runtimeVersion: "1.0.0",
      platform,
      message: "msg",
      gitCommitHash: "abc",
      createdAt,
      manifestPermalink: "https://example.com/manifest",
    });
  const tracker = newTracker(1n);
  await copyHistory(fakes.service, signal(), APP_ID, tracker, [
    [update(UPDATE_ID, "ios", "2026-01-02T00:00:00Z")],
    [
      update(UPDATE_ID, "web", "2026-01-01T00:00:00Z"),
      update(UPDATE_ID, "android", "2026-01-01T01:00:00Z"),
    ],
  ]);
  // Oldest group first: android (Jan 1) before ios (Jan 2); web skipped.
  assert.equal(fakes.imported.length, 2);
  assert.equal(fakes.imported[0].platform, "android");
  assert.equal(fakes.imported[1].platform, "ios");
  assert.equal(fakes.imported[0].updateId % 10n, 2n);
  assert.equal(fakes.imported[1].updateId % 10n, 1n);
  assert.deepEqual(fakes.putFiles, [
    "metadata.json",
    "expoConfig.json",
    "update-metadata.json",
    "metadata.json",
    "expoConfig.json",
    "update-metadata.json",
  ]);
  assert.equal(fakes.blobPuts.length, 2);
});

test("copyHistory occupied slot and hash mismatch skip", async () => {
  const fakes = makeFakes();
  fakes.occupied = true;
  const tracker = newTracker(1n);
  await copyHistory(fakes.service, signal(), APP_ID, tracker, [
    [
      new HistoryUpdate({
        id: UPDATE_ID,
        branchName: "main",
        runtimeVersion: "1.0.0",
        platform: "ios",
        createdAt: "2026-01-01T00:00:00Z",
        manifestPermalink: "https://example.com/m",
      }),
    ],
  ]);
  assert.equal(fakes.imported.length, 0);

  const fakes2 = makeFakes();
  fakes2.assetBytes = utf8Bytes("tampered");
  await copyHistory(fakes2.service, signal(), APP_ID, newTracker(2n), [
    [
      new HistoryUpdate({
        id: UPDATE_ID,
        branchName: "main",
        runtimeVersion: "1.0.0",
        platform: "ios",
        createdAt: "2026-01-01T00:00:00Z",
        manifestPermalink: "https://example.com/m",
      }),
    ],
  ]);
  assert.equal(fakes2.imported.length, 0);
  assert.equal(fakes2.putFiles.length, 0);
});

test("args encode PascalCase HistoryUpdate; decode accepts both cases", () => {
  const args = new ExpoHistoryArgs({
    appId: APP_ID,
    total: 1,
    groups: [[new HistoryUpdate({ id: UPDATE_ID, platform: "ios" })]],
  });
  const encoded = args.encodeArgs();
  assert.match(encoded, /"Id":"33333333/);
  assert.match(encoded, /"ManifestPermalink":""/);
  const decoded = decodeExpoHistoryArgs(JSON.parse(encoded));
  assert.equal(decoded.groups?.[0]?.[0].id, UPDATE_ID);
  const camel = decodeExpoHistoryArgs({
    appId: APP_ID,
    total: 1,
    groups: [[{ id: UPDATE_ID, platform: "android" }]],
  });
  assert.equal(camel.groups?.[0]?.[0].platform, "android");
  assert.equal(args.kind(), "expo-history-import");
  assert.equal(args.insertOpts().maxAttempts, 5);
});

test("history status mapping and cancel unknown", async () => {
  const fakes = makeFakes();
  const status = historyJobStatus(
    new JobRow({
      state: "completed",
      encodedArgs: utf8Bytes(
        new ExpoHistoryArgs({ appId: APP_ID, total: 4, groups: [] }).encodeArgs(),
      ),
      metadata: utf8Bytes(
        '{"output":{"processed":4,"succeeded":3,"warnings":["x"]}}',
      ),
    }),
  );
  assert.equal(status.state, "done");
  assert.equal(status.total, 4);
  assert.equal(status.imported, 3);
  await assert.rejects(
    cancelHistoryJob(fakes.service, ctx(), "999"),
    (err: unknown) => err === errHistoryJobNotFound,
  );
});

test("args decoding: fractional total errors, null groups are zero values", () => {
  assert.throws(() =>
    decodeExpoHistoryArgs({ appId: APP_ID, total: 1.5, groups: [] }),
  );
  const nullGroup = decodeExpoHistoryArgs({
    appId: APP_ID,
    total: 0,
    groups: [null],
  });
  assert.deepEqual(nullGroup.groups, [null]);
  assert.match(nullGroup.encodeArgs(), /"groups":\[null\]/);
  const nullUpdate = decodeExpoHistoryArgs({
    appId: APP_ID,
    total: 1,
    groups: [[null]],
  });
  assert.equal(nullUpdate.groups?.[0]?.[0].id, "");
});

test("status keeps partially decoded total on later field error", () => {
  const status = historyJobStatus(
    new JobRow({
      state: "running",
      encodedArgs: utf8Bytes(
        `{"appId":"${APP_ID}","total":7,"groups":"nope"}`,
      ),
      metadata: utf8Bytes("{}"),
    }),
  );
  assert.equal(status.total, 7);
});
