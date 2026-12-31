// Golden tests for internal/assets/assets.go (no Go test file): the
// shared validation matrix, protocol headers, and both delivery
// paths, over a fake in-memory Store wired as the process bucket.

import assert from "node:assert/strict";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import {
  Bucket,
  bytesReader,
  readAllBytes,
  resetBucketInstance,
  setBucketInstanceForTest,
} from "../bucket/bucket.ts";
import { BlobStore } from "../bucket/blobs.ts";
import { InstanceStore } from "../bucket/instance.ts";
import { PatchStore } from "../bucket/patches.ts";
import { UpdateStore } from "../bucket/updates.ts";
import { initCache, resetCacheForTest } from "../cache/cache.ts";
import type { CDN } from "../cdn/cdn.ts";
import {
  UploadRequest,
  type BucketFile as StoreBucketFile,
  type Store,
} from "../objectstore/store.ts";
import { Update } from "../types/types.ts";
import {
  AssetsRequest,
  expoProtocolHeaders,
  handleAssetsWithFile,
  handleAssetsWithUrl,
  validateAssetRequest,
} from "./assets.ts";

const ctx = new AbortController().signal;
const dec = new TextDecoder();

const enc = new TextEncoder();

class FakeStore implements Store {
  objects = new Map<string, Uint8Array>();
  errorKeys = new Set<string>();
  async exists(_ctx: AbortSignal, key: string): Promise<boolean> {
    return this.objects.has(key);
  }
  async get(
    _ctx: AbortSignal,
    key: string,
  ): Promise<StoreBucketFile | null> {
    const found = this.objects.get(key);
    if (found === undefined) return null;
    const reader = this.errorKeys.has(key)
      ? new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("read failed mid-stream"));
          },
        })
      : bytesReader(found);
    return {
      reader,
      createdAt: 1700000000123456789n,
      close: async () => {
        await reader.cancel().catch(() => {});
      },
    };
  }
  async put(_ctx: AbortSignal, key: string, body: ReadableStream<Uint8Array>) {
    this.objects.set(key, await readAllBytes(body));
  }
  async delete(_ctx: AbortSignal, key: string) {
    this.objects.delete(key);
  }
  async deletePrefix(_ctx: AbortSignal, prefix: string) {
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) this.objects.delete(key);
    }
  }
  async copy(_ctx: AbortSignal, from: string, to: string) {
    const found = this.objects.get(from);
    if (found === undefined) throw new Error(`copy ${from}: not found`);
    this.objects.set(to, found);
  }
  async list(_ctx: AbortSignal, prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async listPrefixes(_ctx: AbortSignal, prefix: string) {
    const names = new Set<string>();
    for (const key of this.objects.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) names.add(rest.slice(0, slash));
    }
    return [...names].sort();
  }
  async presignPut(_ctx: AbortSignal, key: string): Promise<UploadRequest> {
    return new UploadRequest({
      url: "https://store.example/" + key,
      method: "PUT",
      headers: new Map(),
    });
  }
  seed(key: string, text: string): void {
    this.objects.set(key, enc.encode(text));
  }
}

let store: FakeStore;
let bucket: Bucket;

function setup(): void {
  resetConfigForTest();
  resetBucketInstance();
  resetCacheForTest();
  const env = new Map([
    ["BASE_URL", "http://localhost:3000"],
    ["JWT_SECRET", "test-secret"],
    ["DB_URL", "postgres://example"],
  ]);
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: { printf: () => {}, fatalf: (format) => { throw new Error(format); } },
  });
  initCache({ version: "test" });
  store = new FakeStore();
  bucket = new Bucket({
    objectStore: store,
    blobStore: new BlobStore({ objectStore: store, localUploads: true }),
    updateStore: new UpdateStore({ objectStore: store, localUploads: true }),
    patchStore: new PatchStore({ objectStore: store }),
    instanceStore: new InstanceStore({ objectStore: store }),
  });
  setBucketInstanceForTest(bucket);
}

function teardown(): void {
  resetBucketInstance();
  resetCacheForTest();
  resetConfigForTest();
}

function makeUpdate(updateId = "17000000000001"): Update {
  return new Update({
    appId: "app-1",
    branch: "main",
    runtimeVersion: "1.0.0",
    updateId,
  });
}

function makeRequest(partial: Partial<AssetsRequest> = {}): AssetsRequest {
  return new AssetsRequest({
    appId: "app-1",
    branch: "main",
    assetName: "assets/icon.png",
    runtimeVersion: "1.0.0",
    platform: "ios",
    requestId: "req-1",
    update: makeUpdate(),
    ...partial,
  });
}

const metadataJson = JSON.stringify({
  version: 0,
  bundler: "metro",
  fileMetadata: {
    android: { bundle: "", assets: [] },
    ios: {
      bundle: "bundles/ios.js",
      assets: [
        { path: "assets/icon.png", ext: "png" },
        { path: "assets/icon.png", ext: "jpg" },
      ],
    },
  },
});

async function seed(update: Update): Promise<void> {
  const prefix = `${update.appId}/${update.branch}/${update.runtimeVersion}/${update.updateId}/`;
  store.seed(prefix + "metadata.json", metadataJson);
  store.seed(prefix + "assets/icon.png", "png-bytes");
  store.seed(prefix + "bundles/ios.js", "bundle");
}

test("validateAssetRequest refusal matrix", async () => {
  setup();
  try {
    const cases: Array<[Partial<AssetsRequest>, number, string]> = [
      [{ assetName: "" }, 400, "No asset name provided"],
      [{ runtimeVersion: "" }, 400, "No runtime version provided"],
      [{ update: null }, 404, "No update found"],
      // No metadata.json seeded for this update id.
      [{ update: makeUpdate("17000000000099") }, 404, "Asset not found"],
    ];
    for (const [partial, status, body] of cases) {
      const [, resp] = await validateAssetRequest(ctx, makeRequest(partial));
      assert.equal(resp?.statusCode, status, body);
      assert.equal(dec.decode(resp?.body as Uint8Array), body);
    }

    await seed(makeUpdate());
    const [, platformResp] = await validateAssetRequest(
      ctx,
      makeRequest({ platform: "android" }),
    );
    assert.equal(platformResp?.statusCode, 400);
    assert.equal(dec.decode(platformResp?.body as Uint8Array), "Platform not supported");

    // Internal objects next to real assets are not servable.
    const [, internalResp] = await validateAssetRequest(
      ctx,
      makeRequest({ assetName: "update-metadata.json" }),
    );
    assert.equal(internalResp?.statusCode, 404);

    const [validated, okResp] = await validateAssetRequest(ctx, makeRequest());
    assert.equal(okResp, null);
    assert.equal(validated.isLaunchAsset, false);
    // The duplicate entry wins last, as Go's loop leaves it.
    assert.equal(validated.assetMetadata.ext, "jpg");

    const [launch, launchResp] = await validateAssetRequest(
      ctx,
      makeRequest({ assetName: "bundles/ios.js" }),
    );
    assert.equal(launchResp, null);
    assert.equal(launch.isLaunchAsset, true);
  } finally {
    teardown();
  }
});

test("expoProtocolHeaders are exact and fresh per call", () => {
  const headers = expoProtocolHeaders();
  assert.deepEqual(
    [...headers.entries()],
    [
      ["expo-protocol-version", "1"],
      ["expo-sfv-version", "0"],
      ["Cache-Control", "public, max-age=31536000"],
    ],
  );
  headers.set("Content-Type", "image/png");
  assert.equal(expoProtocolHeaders().has("Content-Type"), false);
});

test("handleAssetsWithFile serves bytes with the shared content type", async () => {
  setup();
  try {
    await seed(makeUpdate());
    const [resp, err] = await handleAssetsWithFile(ctx, makeRequest());
    assert.equal(err, null);
    assert.equal(resp.statusCode, 200);
    assert.equal(dec.decode(resp.body as Uint8Array), "png-bytes");
    assert.equal(resp.contentType, "image/jpeg");
    assert.equal(resp.headers?.get("Content-Type"), "image/jpeg");
    assert.equal(resp.headers?.get("expo-protocol-version"), "1");

    const [launch, launchErr] = await handleAssetsWithFile(
      ctx,
      makeRequest({ assetName: "bundles/ios.js" }),
    );
    assert.equal(launchErr, null);
    assert.equal(launch.contentType, "application/javascript");

    const [refused, refusedErr] = await handleAssetsWithFile(
      ctx,
      makeRequest({ assetName: "update-metadata.json" }),
    );
    assert.equal(refusedErr, null);
    assert.equal(refused.statusCode, 404);
  } finally {
    teardown();
  }
});

function fakeCdn(
  compute: CDN["computeRedirectionUrlForAsset"],
): CDN {
  return {
    isCdnAvailable: () => true,
    computeRedirectionUrlForAsset: compute,
    computeRedirectionUrlForBlob: async () => "https://cdn.example/blob",
    computeRedirectionUrlForPatch: async () => "https://cdn.example/patch",
  };
}

test("handleAssetsWithUrl validates before signing, CDN failure keeps response shape", async () => {
  setup();
  try {
    await seed(makeUpdate());
    const calls: string[][] = [];
    const cdn = fakeCdn(async (...args: string[]) => {
      calls.push(args);
      return "https://cdn.example/icon.png?sig=1";
    });
    const [resp, err] = await handleAssetsWithUrl(ctx, makeRequest(), cdn);
    assert.equal(err, null);
    assert.equal(resp.statusCode, 200);
    assert.equal(resp.url, "https://cdn.example/icon.png?sig=1");
    assert.deepEqual(calls, [["app-1", "main", "1.0.0", "17000000000001", "assets/icon.png"]]);

    const [refused, refusedErr] = await handleAssetsWithUrl(
      ctx,
      makeRequest({ assetName: "update-metadata.json" }),
      cdn,
    );
    assert.equal(refusedErr, null);
    assert.equal(refused.statusCode, 404);
    assert.equal(calls.length, 1, "the CDN never sees an unvalidated asset");

    // Go's (response, error) pair: both survive, no throw.
    const failing = fakeCdn(async () => {
      throw new Error("signing unavailable");
    });
    const [failResp, failErr] = await handleAssetsWithUrl(ctx, makeRequest(), failing);
    assert.equal(failResp.statusCode, 500);
    assert.equal(
      dec.decode(failResp.body as Uint8Array),
      "Error computing redirection URL",
    );
    assert.match(String(failErr), /signing unavailable/);
  } finally {
    teardown();
  }
});

test("handleAssetsWithFile read failure keeps response shape, missing store throws", async () => {
  setup();
  try {
    const update = makeUpdate();
    await seed(update);
    store.errorKeys.add(
      "app-1/main/1.0.0/17000000000001/assets/icon.png",
    );
    const [resp, err] = await handleAssetsWithFile(ctx, makeRequest());
    assert.equal(resp.statusCode, 500);
    assert.equal(
      dec.decode(resp.body as Uint8Array),
      "Error converting asset to buffer",
    );
    assert.match(String(err), /read failed mid-stream/);

    bucket.updateStore = null;
    await assert.rejects(
      () => handleAssetsWithFile(ctx, makeRequest()),
      /update store is not configured/,
    );
  } finally {
    teardown();
  }
});
