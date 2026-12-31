// Ports of internal/update/{identical,verify}_test.go cases that run
// against the shard seams, plus cache-key, URL, expo-config, and
// manifest golden vectors.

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
import { errBlobHashMismatch } from "../bucket/upload.ts";
import type { BlobStore } from "../bucket/blobs.ts";
import { initCache, resetCacheForTest } from "../cache/cache.ts";
import { FakeClock } from "../types/clock.ts";
import { zeroTime } from "../gostd/time.ts";
import { errorsIs } from "../types/errors.ts";
import {
  ConfigFile,
  ShapedAsset,
  Update,
  UpdateAssetMapping,
  UpdateStoredMetadata,
} from "../types/types.ts";
import {
  areUpdatesIdentical,
  buildBlobAssetUrl,
  buildFinalManifestAssetUrlUrl,
  classifyExpoConfigError,
  composeUpdateManifest,
  computeLastUpdateCacheKey,
  computeManifestAssetCacheKey,
  computeManifestMetadata,
  computeManifestResponseCacheKey,
  computeMetadataCacheKey,
  convertUpdateTimestampToString,
  createNoUpdateAvailableDirective,
  createRollbackDirective,
  errBlobVerificationUnavailable,
  errExpoConfigUnreadable,
  errInvalidExpoConfig,
  errUpdateMetadataMissing,
  generateUpdateTimestamp,
  getExpoConfig,
  getMetadata,
  getUpdateCheckStatus,
  manifestAssetsFromMapping,
  verifyUploadedUpdate,
} from "./updates.ts";

const ctx = new AbortController().signal;
const dec = new TextDecoder();
const testBlobHash = "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ";
const otherHash = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

let bucketDir = "";

function setup(): void {
  resetConfigForTest();
  resetBucketInstance();
  resetCacheForTest();
  bucketDir = mkdtempSync(join(tmpdir(), "update-test-"));
  const env = new Map([
    ["BASE_URL", "http://localhost:3000"],
    ["JWT_SECRET", "test-secret"],
    ["DB_URL", "postgres://example"],
    ["LOCAL_BUCKET_BASE_PATH", bucketDir],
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

async function seedUpdate(
  update: Update,
  files: Record<string, string>,
): Promise<void> {
  const bucket = getBucket();
  assert.notEqual(bucket, null);
  for (const [name, content] of Object.entries(files)) {
    await bucket?.updateStore?.putFile(ctx, update, name, stringReader(content));
  }
}

const metadataJson = JSON.stringify({
  version: 0,
  bundler: "metro",
  fileMetadata: {
    android: { bundle: "bundles/android.js", assets: [] },
    ios: {
      bundle: "bundles/ios.js",
      assets: [{ path: "assets/icon.png", ext: "png" }],
    },
  },
});

function mapping(partial: Partial<UpdateAssetMapping> = {}): UpdateAssetMapping {
  return new UpdateAssetMapping({
    launchAsset: new ShapedAsset({
      hash: testBlobHash,
      key: "k",
      fileExtension: ".bundle",
      contentType: "application/javascript",
    }),
    assets: [],
    configFiles: [],
    ...partial,
  });
}

test("areUpdatesIdentical counts duplicate hashes and config files", () => {
  const shaped = (hash: string) => new ShapedAsset({ hash });
  const base = mapping({
    assets: [shaped(testBlobHash), shaped(testBlobHash), shaped(otherHash)],
    configFiles: [new ConfigFile({ path: "metadata.json", hash: otherHash })],
  });
  assert.equal(areUpdatesIdentical(base, base), true);
  assert.equal(areUpdatesIdentical(null, base), false);
  assert.equal(areUpdatesIdentical(base, null), false);
  assert.equal(
    areUpdatesIdentical(
      base,
      mapping({
        assets: [shaped(testBlobHash), shaped(otherHash), shaped(otherHash)],
        configFiles: base.configFiles,
      }),
    ),
    false,
    "a set comparison would wrongly pass duplicate hashes",
  );
  assert.equal(
    areUpdatesIdentical(
      mapping({ launchAsset: new ShapedAsset({ hash: "" }) }),
      mapping({ launchAsset: new ShapedAsset({ hash: "" }) }),
    ),
    false,
    "an empty launch hash is never identical",
  );
  assert.equal(
    areUpdatesIdentical(
      base,
      mapping({
        assets: base.assets,
        configFiles: [new ConfigFile({ path: "metadata.json", hash: testBlobHash })],
      }),
    ),
    false,
  );
});

test("cache keys escape separators", () => {
  assert.equal(
    computeLastUpdateCacheKey("app-1", "feat:x", "exposdk:52.0.0", "ios", "1"),
    "lastUpdate:development:app-1:feat%3Ax:exposdk%3A52.0.0:ios:1",
  );
  assert.equal(
    computeMetadataCacheKey("app-1", "main", "1.0.0", "17"),
    "metadata:development:app-1:main:1.0.0:17",
  );
  assert.equal(
    computeManifestResponseCacheKey("app-1", "main", "1.0.0", "17", "android"),
    "manifest-response:development:app-1:main:1.0.0:17:android",
  );
  assert.equal(
    computeManifestAssetCacheKey("app-1", makeUpdate("17"), "assets/icon.png"),
    "asset:development:app-1:main:1.0.0:17:assets/icon.png",
  );
});

test("asset URL builders match url.Values.Encode golden vectors", () => {
  assert.equal(
    buildFinalManifestAssetUrlUrl(
      "http://h:3000/assets?old=1#frag",
      "bundles/ios.js",
      "1.0.0",
      "ios",
      "feat/x y+z",
      "17",
    ),
    "http://h:3000/assets?asset=bundles%2Fios.js&branch=feat%2Fx+y%2Bz&platform=ios&runtimeVersion=1.0.0&updateId=17#frag",
  );
  assert.equal(
    buildBlobAssetUrl("http://h/assets", testBlobHash, ".png", "ios"),
    `http://h/assets?ext=png&h=${testBlobHash}&platform=ios`,
  );
  assert.throws(
    () => buildBlobAssetUrl("http://h/%zz", testBlobHash, ".png", "ios"),
    /invalid base URL/,
  );
});

test("generateUpdateTimestamp appends the platform digit", () => {
  const clock = new FakeClock({ wallNs: 1700000000123456789n });
  assert.equal(generateUpdateTimestamp("ios", clock), 17000000001231n);
  assert.equal(generateUpdateTimestamp("android", clock), 17000000001232n);
  assert.equal(generateUpdateTimestamp("web", clock), 17000000001239n);
  assert.equal(convertUpdateTimestampToString(17000000001231n), "17000000001231");
});

test("directives and manifest metadata", () => {
  const rollback = createRollbackDirective(makeUpdate(), "2023-11-14T22:13:20.000Z");
  assert.equal(rollback.type, "rollBackToEmbedded");
  assert.equal(rollback.parameters.commitTime, "2023-11-14T22:13:20.000Z");
  assert.equal(createNoUpdateAvailableDirective().type, "noUpdateAvailable");
  assert.equal(dec.decode(computeManifestMetadata(makeUpdate())), '{"branch":"main"}');
});

test("getMetadata hashes the marshaled metadata and caches it", async () => {
  setup();
  try {
    const update = makeUpdate();
    await seedUpdate(update, { "metadata.json": metadataJson });
    const metadata = await getMetadata(ctx, update);
    assert.match(metadata.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(metadata.id, /^[0-9a-f]{64}$/);
    assert.match(metadata.fingerprint, /^[0-9a-f]{64}$/);
    assert.notEqual(metadata.id, metadata.fingerprint);
    assert.equal(metadata.metadataJson.fileMetadata.ios.bundle, "bundles/ios.js");
    const again = await getMetadata(ctx, update);
    assert.equal(again.id, metadata.id);

    await assert.rejects(
      () => getMetadata(ctx, makeUpdate("17000000000099")),
      (err: unknown) => errorsIs(err, errUpdateMetadataMissing),
    );
  } finally {
    teardown();
  }
});

test("getExpoConfig validates one JSON document and preserves its bytes", async () => {
  setup();
  try {
    const missing = makeUpdate("17000000000011");
    await seedUpdate(missing, { "metadata.json": metadataJson });
    assert.equal(dec.decode(await getExpoConfig(ctx, missing)), "{}");

    const good = makeUpdate("17000000000012");
    await seedUpdate(good, {
      "metadata.json": metadataJson,
      "expoConfig.json": ' {"name": "a<b>&c"} ',
    });
    assert.equal(
      dec.decode(await getExpoConfig(ctx, good)),
      '{"name": "a<b>&c"}',
      "raw bytes survive, outer whitespace trimmed",
    );

    for (const [id, content] of [
      ["17000000000013", "{not json"],
      ["17000000000014", ""],
      ["17000000000015", "{} {}"],
      ["17000000000016", '{"a":1} trailing'],
    ] as const) {
      const update = makeUpdate(id);
      await seedUpdate(update, {
        "metadata.json": metadataJson,
        "expoConfig.json": content,
      });
      await assert.rejects(
        () => getExpoConfig(ctx, update),
        (err: unknown) => errorsIs(err, errInvalidExpoConfig),
        content,
      );
    }
    const classified = classifyExpoConfigError(new Error("storage down"));
    assert.equal(errorsIs(classified, errExpoConfigUnreadable), true);
    assert.equal(errorsIs(classified, errInvalidExpoConfig), false);
  } finally {
    teardown();
  }
});

test("verifyUploadedUpdate folder path checks every announced file", async () => {
  setup();
  try {
    const update = makeUpdate("17000000000021");
    await seedUpdate(update, {
      "metadata.json": metadataJson,
      "bundles/ios.js": "ios",
      "bundles/android.js": "android",
      "assets/icon.png": "png",
    });
    await verifyUploadedUpdate(ctx, update, null);

    const incomplete = makeUpdate("17000000000022");
    await seedUpdate(incomplete, {
      "metadata.json": metadataJson,
      "bundles/ios.js": "ios",
      "bundles/android.js": "android",
    });
    await assert.rejects(
      () => verifyUploadedUpdate(ctx, incomplete, null),
      /missing file: assets\/icon\.png in update/,
    );

    const noBundle = makeUpdate("17000000000023");
    await seedUpdate(noBundle, {
      "metadata.json": JSON.stringify({
        version: 0,
        bundler: "metro",
        fileMetadata: {
          android: { bundle: "", assets: [] },
          ios: { bundle: "", assets: [] },
        },
      }),
    });
    await assert.rejects(
      () => verifyUploadedUpdate(ctx, noBundle, null),
      /missing bundle path in metadata/,
    );
  } finally {
    teardown();
  }
});

test("verifyUploadedUpdate blob path promotes staged blobs and classifies failures", async () => {
  setup();
  try {
    const bucket = getBucket();
    const update = makeUpdate("17000000000031");
    await seedUpdate(update, { "metadata.json": metadataJson });
    // Stage the launch blob where the presign would have put it.
    await bucket?.objectStore?.put(
      ctx,
      `app-1/main/1.0.0/17000000000031/.uploads/${testBlobHash}`,
      stringReader("hello"),
    );
    await verifyUploadedUpdate(ctx, update, mapping());
    assert.equal(
      await bucket?.blobStore?.exists(ctx, "app-1", testBlobHash),
      true,
    );
    // Already stored verifies again.
    await verifyUploadedUpdate(ctx, update, mapping());

    // A blob that was never uploaded is a bad upload, not a storage
    // failure.
    const missing = mapping({
      launchAsset: new ShapedAsset({ hash: otherHash }),
    });
    await assert.rejects(
      () => verifyUploadedUpdate(ctx, update, missing),
      (err: unknown) =>
        err instanceof Error &&
        /missing blob/.test(err.message) &&
        !errorsIs(err, errBlobVerificationUnavailable),
    );

    // A storage failure while checking is the unavailable sentinel,
    // so the publish keeps the folder for a retry.
    const realBlobStore = bucket?.blobStore;
    if (bucket !== null) {
      bucket.blobStore = {
        exists: async () => {
          throw new Error("storage down");
        },
        promote: async () => {},
      } as unknown as BlobStore;
    }
    await assert.rejects(
      () => verifyUploadedUpdate(ctx, update, mapping()),
      (err: unknown) =>
        errorsIs(err, errBlobVerificationUnavailable) &&
        err instanceof Error &&
        /checking blob/.test(err.message),
    );
    if (bucket !== null && realBlobStore !== undefined) {
      bucket.blobStore = realBlobStore;
    }

    // Tampered staged bytes surface the hash mismatch, not the
    // unavailable sentinel.
    const tamperedHash = otherHash;
    await bucket?.objectStore?.put(
      ctx,
      `app-1/main/1.0.0/17000000000031/.uploads/${tamperedHash}`,
      stringReader("tampered"),
    );
    await assert.rejects(
      () =>
        verifyUploadedUpdate(
          ctx,
          update,
          mapping({ launchAsset: new ShapedAsset({ hash: tamperedHash }) }),
        ),
      (err: unknown) =>
        errorsIs(err, errBlobHashMismatch) &&
        !errorsIs(err, errBlobVerificationUnavailable),
    );
  } finally {
    teardown();
  }
});

test("manifest from mapping and composeUpdateManifest", async () => {
  setup();
  try {
    const [assets, launch] = manifestAssetsFromMapping(
      mapping({
        assets: [
          new ShapedAsset({
            hash: otherHash,
            key: "k2",
            fileExtension: ".png",
            contentType: "image/png",
          }),
        ],
      }),
      "ios",
    );
    assert.equal(
      launch.url,
      `http://localhost:3000/assets?ext=bundle&h=${testBlobHash}&platform=ios`,
    );
    assert.equal(assets[0].contentType, "image/png");
    assert.match(assets[0].url, /ext=png/);

    const update = makeUpdate("17000000000041");
    await seedUpdate(update, {
      "metadata.json": metadataJson,
      "expoConfig.json": '{"name":"app"}',
      ".check": "",
    });
    const metadata = await getMetadata(ctx, update);
    const manifest = await composeUpdateManifest(
      ctx,
      metadata,
      update,
      new UpdateStoredMetadata({ updateUUID: "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f" }),
      mapping(),
      "ios",
    );
    assert.equal(manifest.id, "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f");
    assert.equal(manifest.runTimeVersion, "1.0.0");
    assert.equal(dec.decode(manifest.metadata as Uint8Array), '{"branch":"main"}');
    assert.equal(dec.decode(manifest.extra.expoClient as Uint8Array), '{"name":"app"}');
    assert.equal(manifest.extra.branch, "main");

    const checkStatus = await getUpdateCheckStatus(ctx, update);
    assert.notEqual(checkStatus, zeroTime);
    assert.equal(
      await getUpdateCheckStatus(ctx, makeUpdate("17000000000099")),
      zeroTime,
    );
  } finally {
    teardown();
  }
});
