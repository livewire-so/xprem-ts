// Golden tests for internal/assets/assets.go (no Go test file): the
// shared validation matrix, protocol headers, and both delivery paths.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { getBucket, resetBucketInstance, stringReader } from "../bucket/bucket.ts";
import { initCache, resetCacheForTest } from "../cache/cache.ts";
import type { CDN } from "../cdn/cdn.ts";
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

function setup(): void {
  resetConfigForTest();
  resetBucketInstance();
  resetCacheForTest();
  const env = new Map([
    ["BASE_URL", "http://localhost:3000"],
    ["JWT_SECRET", "test-secret"],
    ["DB_URL", "postgres://example"],
    ["LOCAL_BUCKET_BASE_PATH", mkdtempSync(join(tmpdir(), "assets-test-"))],
  ]);
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: { printf: () => {}, fatalf: (format) => { throw new Error(format); } },
  });
  initCache({ version: "test" });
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
  const bucket = getBucket();
  await bucket?.updateStore?.putFile(ctx, update, "metadata.json", stringReader(metadataJson));
  await bucket?.updateStore?.putFile(ctx, update, "assets/icon.png", stringReader("png-bytes"));
  await bucket?.updateStore?.putFile(ctx, update, "bundles/ios.js", stringReader("bundle"));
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
    const resp = await handleAssetsWithFile(ctx, makeRequest());
    assert.equal(resp.statusCode, 200);
    assert.equal(dec.decode(resp.body as Uint8Array), "png-bytes");
    assert.equal(resp.contentType, "image/jpeg");
    assert.equal(resp.headers?.get("Content-Type"), "image/jpeg");
    assert.equal(resp.headers?.get("expo-protocol-version"), "1");

    const launch = await handleAssetsWithFile(
      ctx,
      makeRequest({ assetName: "bundles/ios.js" }),
    );
    assert.equal(launch.contentType, "application/javascript");

    const refused = await handleAssetsWithFile(
      ctx,
      makeRequest({ assetName: "update-metadata.json" }),
    );
    assert.equal(refused.statusCode, 404);
  } finally {
    teardown();
  }
});

test("handleAssetsWithUrl validates before signing and propagates CDN failure", async () => {
  setup();
  try {
    await seed(makeUpdate());
    const calls: string[][] = [];
    const cdn: CDN = {
      computeRedirectionUrlForAsset: async (...args: string[]) => {
        calls.push(args);
        return "https://cdn.example/icon.png?sig=1";
      },
    };
    const resp = await handleAssetsWithUrl(ctx, makeRequest(), cdn);
    assert.equal(resp.statusCode, 200);
    assert.equal(resp.url, "https://cdn.example/icon.png?sig=1");
    assert.deepEqual(calls, [["app-1", "main", "1.0.0", "17000000000001", "assets/icon.png"]]);

    const refused = await handleAssetsWithUrl(
      ctx,
      makeRequest({ assetName: "update-metadata.json" }),
      cdn,
    );
    assert.equal(refused.statusCode, 404);
    assert.equal(calls.length, 1, "the CDN never sees an unvalidated asset");

    const failing: CDN = {
      computeRedirectionUrlForAsset: async () => {
        throw new Error("signing unavailable");
      },
    };
    await assert.rejects(
      () => handleAssetsWithUrl(ctx, makeRequest(), failing),
      /signing unavailable/,
    );
  } finally {
    teardown();
  }
});
