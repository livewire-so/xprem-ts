// Ports of internal/update/{identical,verify}_test.go cases that run
// against the shard seams, plus cache-key, URL, expo-config, and
// manifest golden vectors. Storage is a fake in-memory Store wired
// as the process bucket (fake harness): the local filesystem store
// needs the platform FS seam, which is the objectstore shard's
// surface, not this one's.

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
  stringReader,
} from "../bucket/bucket.ts";
import { BlobStore } from "../bucket/blobs.ts";
import { InstanceStore } from "../bucket/instance.ts";
import { PatchStore } from "../bucket/patches.ts";
import { UpdateStore } from "../bucket/updates.ts";
import { errBlobHashMismatch } from "../bucket/upload.ts";
import { initCache, resetCacheForTest } from "../cache/cache.ts";
import { FakeClock } from "../types/clock.ts";
import { zeroTime } from "../gostd/time.ts";
import { errorsIs } from "../types/errors.ts";
import {
  UploadRequest,
  type BucketFile as StoreBucketFile,
  type Store,
} from "../objectstore/store.ts";
import {
  Asset,
  ConfigFile,
  ShapedAsset,
  Update,
  UpdateAssetMapping,
  UpdateMetadata,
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
  retrieveUpdateStoredMetadata,
  shapeManifestAsset,
  verifyFolderUploaded,
  verifyUploadedUpdate,
} from "./updates.ts";

const ctx = new AbortController().signal;
const dec = new TextDecoder();
const testBlobHash = "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ";
const otherHash = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

const enc = new TextEncoder();

class FakeStore implements Store {
  objects = new Map<string, { bytes: Uint8Array; createdAt: bigint }>();
  async exists(_ctx: AbortSignal, key: string): Promise<boolean> {
    return this.objects.has(key);
  }
  async get(
    _ctx: AbortSignal,
    key: string,
  ): Promise<StoreBucketFile | null> {
    const found = this.objects.get(key);
    if (found === undefined) return null;
    const reader = bytesReader(found.bytes);
    return {
      reader,
      createdAt: found.createdAt,
      close: async () => {
        await reader.cancel().catch(() => {});
      },
    };
  }
  async put(_ctx: AbortSignal, key: string, body: ReadableStream<Uint8Array>) {
    const bytes = await readAllBytes(body);
    this.objects.set(key, { bytes, createdAt: 1700000000123456789n });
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
      url: "https://store.example/" + key + "?sig=fake",
      method: "PUT",
      headers: new Map(),
    });
  }
  seed(key: string, text: string): void {
    this.objects.set(key, {
      bytes: enc.encode(text),
      createdAt: 1700000000123456789n,
    });
  }
}

let store: FakeStore;
let bucket: Bucket;

function setup(overrides: Record<string, string> = {}): void {
  resetConfigForTest();
  resetBucketInstance();
  resetCacheForTest();
  const env = new Map([
    ["BASE_URL", "http://localhost:3000"],
    ["JWT_SECRET", "test-secret"],
    ["DB_URL", "postgres://example"],
    ...Object.entries(overrides),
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

async function seedUpdate(
  update: Update,
  files: Record<string, string>,
): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    store.seed(
      `${update.appId}/${update.branch}/${update.runtimeVersion}/${update.updateId}/${name}`,
      content,
    );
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
    const update = makeUpdate("17000000000031");
    await seedUpdate(update, { "metadata.json": metadataJson });
    // Stage the launch blob where the presign would have put it.
    await store.put(
      ctx,
      `app-1/main/1.0.0/17000000000031/.uploads/${testBlobHash}`,
      stringReader("hello"),
    );
    await verifyUploadedUpdate(ctx, update, mapping());
    assert.equal(
      store.objects.has(`app-1/cas/${testBlobHash}`),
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
    const realBlobStore = bucket.blobStore;
    bucket.blobStore = {
      exists: async () => {
        throw new Error("storage down");
      },
      promote: async () => {},
    } as unknown as BlobStore;
    await assert.rejects(
      () => verifyUploadedUpdate(ctx, update, mapping()),
      (err: unknown) =>
        errorsIs(err, errBlobVerificationUnavailable) &&
        err instanceof Error &&
        /checking blob/.test(err.message),
    );
    bucket.blobStore = realBlobStore;

    // Tampered staged bytes surface the hash mismatch, not the
    // unavailable sentinel.
    const tamperedHash = otherHash;
    await store.put(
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

test("getMetadata uses Go json.Decoder semantics: trailing ignored, empty is EOF", async () => {
  setup();
  try {
    const trailing = makeUpdate("17000000000051");
    await seedUpdate(trailing, {
      "metadata.json": metadataJson + " garbage!!!",
    });
    const metadata = await getMetadata(ctx, trailing);
    assert.equal(metadata.metadataJson.fileMetadata.ios.bundle, "bundles/ios.js");

    const secondDoc = makeUpdate("17000000000052");
    await seedUpdate(secondDoc, {
      "metadata.json": metadataJson + '{"second":true}',
    });
    await getMetadata(ctx, secondDoc);

    for (const [id, content] of [
      ["17000000000053", ""],
      ["17000000000054", "  \n\t "],
    ] as const) {
      const update = makeUpdate(id);
      await seedUpdate(update, { "metadata.json": content });
      await assert.rejects(
        () => getMetadata(ctx, update),
        (err: unknown) => err instanceof Error && err.message === "EOF",
        JSON.stringify(content),
      );
    }

    // update-metadata.json decodes the same way.
    const stored = makeUpdate("17000000000055");
    await seedUpdate(stored, {
      "update-metadata.json":
        '{"updateUUID":"6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f"} trailing',
    });
    assert.equal(
      (await retrieveUpdateStoredMetadata(ctx, stored))?.updateUUID,
      "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f",
    );
    const emptyStored = makeUpdate("17000000000056");
    await seedUpdate(emptyStored, { "update-metadata.json": "" });
    await assert.rejects(
      () => retrieveUpdateStoredMetadata(ctx, emptyStored),
      (err: unknown) => err instanceof Error && err.message === "EOF",
    );
  } finally {
    teardown();
  }
});

test("cache construction failure degrades to storage, never kills the manifest path", async () => {
  // CACHE_MODE=redis with no wire client: getCache rejects on first
  // construction. getMetadata/shapeManifestAsset must still answer
  // from storage (Go's GetCache cannot fail here).
  setup({ CACHE_MODE: "redis" });
  try {
    const update = makeUpdate("17000000000061");
    await seedUpdate(update, {
      "metadata.json": metadataJson,
      "assets/icon.png": "png-bytes",
    });
    const metadata = await getMetadata(ctx, update);
    assert.equal(metadata.metadataJson.fileMetadata.ios.bundle, "bundles/ios.js");
    const shaped = await shapeManifestAsset(
      ctx,
      update,
      new Asset({ path: "assets/icon.png", ext: "png" }),
      false,
      "ios",
    );
    assert.equal(shaped.contentType, "image/png");
    // Second reads (cache once already failed) also answer.
    await getMetadata(ctx, update);
  } finally {
    teardown();
  }
});

test("missing update/blob stores throw instead of fail-open fallbacks", async () => {
  setup();
  try {
    const update = makeUpdate("17000000000071");
    await seedUpdate(update, { "metadata.json": metadataJson });
    bucket.updateStore = null;
    await assert.rejects(() => getMetadata(ctx, update), /update store is not configured/);
    await assert.rejects(() => getExpoConfig(ctx, update), /update store is not configured/);
    await assert.rejects(
      () => getUpdateCheckStatus(ctx, update),
      /update store is not configured/,
    );
    await assert.rejects(
      () => verifyFolderUploaded(ctx, update, new UpdateMetadata()),
      /update store is not configured/,
    );
    await assert.rejects(
      () => retrieveUpdateStoredMetadata(ctx, update),
      /update store is not configured/,
    );
    await assert.rejects(
      () =>
        shapeManifestAsset(
          ctx,
          update,
          new Asset({ path: "assets/icon.png", ext: "png" }),
          false,
          "ios",
        ),
      /update store is not configured/,
    );
  } finally {
    teardown();
  }

  setup();
  try {
    const update = makeUpdate("17000000000072");
    await seedUpdate(update, { "metadata.json": metadataJson });
    bucket.blobStore = null;
    await assert.rejects(
      () => verifyUploadedUpdate(ctx, update, mapping()),
      /blob store is not configured/,
    );
  } finally {
    teardown();
  }
});

test("asset URL builders redact BASE_URL userinfo from parse errors", () => {
  for (const build of [
    () =>
      buildBlobAssetUrl(
        "http://user:secretpass@localhost:3000/%zz",
        testBlobHash,
        ".png",
        "ios",
      ),
    () =>
      buildFinalManifestAssetUrlUrl(
        "http://user:secretpass@localhost:3000/%zz",
        "assets/icon.png",
        "1.0.0",
        "ios",
        "main",
        "17000000000001",
      ),
  ]) {
    assert.throws(build, (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes("secretpass"), false, err.message);
      assert.match(err.message, /invalid base URL/);
      return true;
    });
  }
});
