// Ports of internal/bucket/{upload,staging,stores,sourcemaps,
// v2_migration}_test.go, adapted to the async store seam with an
// in-memory Store. The cloud presign cases assert the staged key the
// shard hands the store; the signed URL itself is the objectstore
// shard's surface.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { errorsIs } from "../types/errors.ts";
import { FakeClock } from "../types/clock.ts";
import { Update } from "../types/types.ts";
import { generateJWTToken } from "../crypto/jwt.ts";
import {
  UploadRequest,
  type BucketFile as StoreBucketFile,
  type Store,
} from "../objectstore/store.ts";
import {
  Bucket,
  ErrGroup,
  bytesReader,
  initBucketDeps,
  open as openBucket,
  readAllBytes,
  requestUploadUrlsForFileUpdates,
  resetBucketDepsForTest,
  resetBucketInstance,
  setBucketInstanceForTest,
  stringReader,
  UploadFile,
  type MigrationFs,
} from "./bucket.ts";
import { BlobStore } from "./blobs.ts";
import { InstanceStore } from "./instance.ts";
import { PatchStore } from "./patches.ts";
import { SourcemapStore, openSourcemapStore } from "./sourcemaps.ts";
import { UpdateStore } from "./updates.ts";
import {
  errBlobHashMismatch,
  errUploadMissing,
  handleUpload,
  hashCheckedReader,
  joinUrlPath,
  localUploadTokenHeader,
  mintUploadToken,
  presignUpload,
  promoteUpload,
  redactUrlUserinfo,
  resolveUploadTokenBranch,
  validateUploadToken,
} from "./upload.ts";
import {
  errAppIdCollidesWithV1Branch,
  moveLocalRootEntriesUnder,
  moveRootEntriesUnder,
  moveRootKeysUnder,
  v1BranchTripleFromMarker,
} from "./v2_migration.ts";
const testBlobHash = "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ";

const ctx = new AbortController().signal;
const enc = new TextEncoder();
const dec = new TextDecoder();

class FakeStore implements Store {
  objects = new Map<string, { bytes: Uint8Array; createdAt: bigint }>();
  presigned: string[] = [];
  failCopy = false;

  async exists(_ctx: AbortSignal, key: string): Promise<boolean> {
    return this.objects.has(key);
  }
  async get(
    _ctx: AbortSignal,
    key: string,
  ): Promise<StoreBucketFile | null> {
    const found = this.objects.get(key);
    if (found === undefined) return null;
    // The Store seam shape (non-null reader + close); types.BucketFile
    // is the owned type integration converges on (bucket.ts header).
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
    if (this.failCopy) throw new Error("copy unavailable");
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
    this.presigned.push(key);
    return new UploadRequest({
      url: "https://store.example/" + key + "?sig=fake",
      method: "PUT",
      headers: new Map(),
    });
  }
  seed(key: string, text: string): void {
    this.objects.set(key, { bytes: enc.encode(text), createdAt: 1700000000123456789n });
  }
  text(key: string): string | null {
    const found = this.objects.get(key);
    return found === undefined ? null : dec.decode(found.bytes);
  }
}

let env: Map<string, string>;

function setup(overrides: Record<string, string> = {}): void {
  resetConfigForTest();
  resetBucketInstance();
  resetBucketDepsForTest();
  env = new Map([
    ["BASE_URL", "http://localhost:3000"],
    ["JWT_SECRET", "test-secret"],
    ["DB_URL", "postgres://example"],
    ...Object.entries(overrides),
  ]);
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: { printf: () => {}, fatalf: (format) => { throw new Error(format); } },
  });
  initBucketDeps({ clock: new FakeClock({ wallNs: 1700000000000000000n }) });
}

function teardown(): void {
  resetBucketInstance();
  resetBucketDepsForTest();
  resetConfigForTest();
}

// installFakeBucket wires a Bucket over a FakeStore as the process
// instance, so global-bucket entry points run against the fake
// harness instead of the local filesystem store.
function installFakeBucket(store: FakeStore, localUploads = true): Bucket {
  const bucket = new Bucket({
    objectStore: store,
    blobStore: new BlobStore({ objectStore: store, localUploads }),
    updateStore: new UpdateStore({ objectStore: store, localUploads }),
    patchStore: new PatchStore({ objectStore: store }),
    instanceStore: new InstanceStore({ objectStore: store }),
  });
  setBucketInstanceForTest(bucket);
  return bucket;
}

function makeUpdate(partial: Partial<Update> = {}): Update {
  return new Update({
    appId: "app-1",
    branch: "main",
    runtimeVersion: "1.0.0",
    updateId: "17000000000001",
    ...partial,
  });
}

test("joinUrlPath matches url.JoinPath golden vectors", () => {
  assert.equal(joinUrlPath("", "app-1", "uploadLocalFile"), "app-1/uploadLocalFile");
  assert.equal(joinUrlPath("/", "a"), "/a");
  assert.equal(joinUrlPath("/sub/", "../x"), "/x");
  assert.equal(joinUrlPath("/sub", "a/b"), "/sub/a/b");
  assert.equal(joinUrlPath("/sub", ""), "/sub");
  assert.equal(joinUrlPath("sub", "a"), "sub/a");
  assert.equal(joinUrlPath("/sub/", "a//b"), "/sub/a/b");
  assert.equal(joinUrlPath("/sub", "."), "/sub");
  assert.equal(joinUrlPath("", ""), "");
  assert.equal(joinUrlPath("/sub/", ""), "/sub");
  // The escaped result the caller assigns to URL.Path, double-escaping
  // on String() exactly as Go does.
  assert.equal(
    joinUrlPath("/a b/", "app-1", "uploadLocalFile"),
    "/a%20b/app-1/uploadLocalFile",
  );
  // Element special characters, golden from Go url.JoinPath: the
  // element is escaped once here, then again by the caller that
  // assigns the result to URL.Path (presign test below).
  const elemCases: Array<[string, string]> = [
    ["a b", "/sub/a%20b/uploadLocalFile"],
    ["a%20b", "/sub/a%20b/uploadLocalFile"],
    ["a?b", "/sub/a%3Fb/uploadLocalFile"],
    ["a#b", "/sub/a%23b/uploadLocalFile"],
    ["a%2Fb", "/sub/a%2Fb/uploadLocalFile"],
    ["a+b", "/sub/a+b/uploadLocalFile"],
    ["a;b", "/sub/a;b/uploadLocalFile"],
    ["a:b", "/sub/a:b/uploadLocalFile"],
    ["a@b", "/sub/a@b/uploadLocalFile"],
    ["a&b", "/sub/a&b/uploadLocalFile"],
    ["a=b", "/sub/a=b/uploadLocalFile"],
  ];
  for (const [elem, want] of elemCases) {
    assert.equal(joinUrlPath("/sub", elem, "uploadLocalFile"), want, elem);
  }
  assert.throws(
    () => joinUrlPath("/sub", "%zz", "uploadLocalFile"),
    /invalid URL escape "%zz"/,
  );
});

test("presignUpload double-escapes, keeps ForceQuery, redacts userinfo errors", async () => {
  const store = new FakeStore();
  const cases: Array<[string, string, string]> = [
    // [BASE_URL, appId, want URL] -- golden from Go presignUpload.
    ["http://localhost:3000", "app-1", "http://localhost:3000/app-1/uploadLocalFile"],
    ["http://localhost:3000/a b/", "app-1", "http://localhost:3000/a%2520b/app-1/uploadLocalFile"],
    ["http://localhost:3000/a%20b/", "app-1", "http://localhost:3000/a%2520b/app-1/uploadLocalFile"],
    ["http://localhost:3000/sub?", "app-1", "http://localhost:3000/sub/app-1/uploadLocalFile?"],
    ["http://localhost:3000/sub?x=1#frag", "app-1", "http://localhost:3000/sub/app-1/uploadLocalFile"],
    ["http://localhost:3000/sub", "a b", "http://localhost:3000/sub/a%2520b/uploadLocalFile"],
    ["http://localhost:3000/sub", "a?b", "http://localhost:3000/sub/a%253Fb/uploadLocalFile"],
    ["http://localhost:3000/sub", "a#b", "http://localhost:3000/sub/a%2523b/uploadLocalFile"],
    ["http://localhost:3000/sub", "a%2Fb", "http://localhost:3000/sub/a%252Fb/uploadLocalFile"],
  ];
  for (const [baseUrl, appId, want] of cases) {
    setup({ BASE_URL: baseUrl });
    try {
      const req = await presignUpload(ctx, store, true, appId, "main", "k");
      assert.equal(req.url, want, `${baseUrl} ${appId}`);
    } finally {
      teardown();
    }
  }
  // A BASE_URL password never reaches the error text or its causes.
  setup({ BASE_URL: "http://user:secretpass@localhost:3000/%zz" });
  try {
    await assert.rejects(
      () => presignUpload(ctx, store, true, "app-1", "main", "k"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes("secretpass"), false, err.message);
        assert.match(err.message, /invalid base URL/);
        assert.match(err.message, /\*\*\*@/);
        return true;
      },
    );
  } finally {
    teardown();
  }
  assert.equal(
    redactUrlUserinfo("https://user:pass@example.com/x"),
    "https://***@example.com/x",
  );
  assert.equal(redactUrlUserinfo("https://example.com/x"), "https://example.com/x");
});

test("blob store cloud presign stages, promote stores, mismatch keeps staged", async () => {
  setup();
  try {
    const store = new FakeStore();
    const blobs = new BlobStore({ objectStore: store, localUploads: false });
    const update = makeUpdate();
    const req = await blobs.presignPut(ctx, update, testBlobHash);
    assert.deepEqual(store.presigned, [
      `app-1/main/1.0.0/17000000000001/.uploads/${testBlobHash}`,
    ]);
    assert.match(req.url, /\.uploads/);

    store.seed(`app-1/main/1.0.0/17000000000001/.uploads/${testBlobHash}`, "hello");
    await blobs.promote(ctx, update, testBlobHash);
    assert.equal(store.text(`app-1/cas/${testBlobHash}`), "hello");
    assert.equal(await blobs.exists(ctx, "app-1", testBlobHash), true);

    // A staged blob whose content does not match its hash is refused
    // and never reaches cas/.
    const store2 = new FakeStore();
    const blobs2 = new BlobStore({ objectStore: store2, localUploads: false });
    store2.seed(`app-1/main/1.0.0/17000000000001/.uploads/${testBlobHash}`, "tampered");
    await assert.rejects(
      () => blobs2.promote(ctx, update, testBlobHash),
      (err: unknown) => errorsIs(err, errBlobHashMismatch),
    );
    assert.equal(store2.text(`app-1/cas/${testBlobHash}`), null);
    assert.notEqual(
      store2.text(`app-1/main/1.0.0/17000000000001/.uploads/${testBlobHash}`),
      null,
      "the staged copy survives a mismatch",
    );
    // No pending object is left behind.
    assert.deepEqual(
      (await store2.list(ctx, "app-1/cas/"))?.filter((k) => k.includes(".pending-")),
      [],
    );

    // Missing staged and missing final is ErrUploadMissing; already
    // stored is success.
    await assert.rejects(
      () => blobs2.promote(ctx, makeUpdate({ branch: "other" }), testBlobHash),
      (err: unknown) => errorsIs(err, errUploadMissing),
    );
    store.seed(`app-1/cas/${testBlobHash}`, "hello");
    await blobs.promote(ctx, makeUpdate({ branch: "gone" }), testBlobHash);
  } finally {
    teardown();
  }
});

test("promoteUpload already-stored shortcut is hash-verified, not exists-only", async () => {
  setup();
  try {
    // Concurrent promote stored the right bytes: success.
    const store = new FakeStore();
    store.seed(`app-1/cas/${testBlobHash}`, "hello");
    store.failCopy = true;
    await promoteUpload(
      ctx,
      store,
      `app-1/main/1.0.0/1/.uploads/${testBlobHash}`,
      `app-1/cas/${testBlobHash}`,
      testBlobHash,
    );
    // Wrong bytes planted at the content address do NOT pass by
    // existence (M1 divergence from Go's exists-only shortcut).
    const planted = new FakeStore();
    planted.seed(`app-1/cas/${testBlobHash}`, "tampered");
    planted.failCopy = true;
    await assert.rejects(
      () =>
        promoteUpload(
          ctx,
          planted,
          `app-1/main/1.0.0/1/.uploads/${testBlobHash}`,
          `app-1/cas/${testBlobHash}`,
          testBlobHash,
        ),
      (err: unknown) => errorsIs(err, errBlobHashMismatch),
    );
    // Nothing stored anywhere: ErrUploadMissing.
    const store2 = new FakeStore();
    store2.failCopy = true;
    await assert.rejects(
      () =>
        promoteUpload(ctx, store2, "app-1/main/1.0.0/1/.uploads/x", `app-1/cas/${testBlobHash}`, testBlobHash),
      (err: unknown) => errorsIs(err, errUploadMissing),
    );
  } finally {
    teardown();
  }
});

test("hashCheckedReader errors at EOF on mismatch only", async () => {
  const goodBody = stringReader("hello");
  const good = hashCheckedReader(goodBody, testBlobHash);
  assert.equal(dec.decode(await readAllBytes(good)), "hello");
  assert.equal(goodBody.locked, false, "the internal lock is released at EOF");
  const badBody = stringReader("tampered");
  const bad = hashCheckedReader(badBody, testBlobHash);
  await assert.rejects(
    () => readAllBytes(bad),
    (err: unknown) => errorsIs(err, errBlobHashMismatch),
  );
  assert.equal(badBody.locked, false, "the internal lock is released on mismatch");

  // Cancelling the checked stream cancels the underlying source
  // and releases the lock, so no descriptor leaks.
  let sourceCancelled = false;
  const source = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() {
      sourceCancelled = true;
    },
  });
  const checked = hashCheckedReader(source, testBlobHash);
  await checked.cancel();
  assert.equal(sourceCancelled, true);
  assert.equal(source.locked, false);
});

test("local presign token is pinned to one key, app, and branch", async () => {
  setup();
  try {
    const store = new FakeStore();
    const blobs = new BlobStore({ objectStore: store, localUploads: true });
    const update = makeUpdate();
    const req = await blobs.presignPut(ctx, update, testBlobHash);
    const url = new URL(req.url);
    assert.equal(url.pathname, "/app-1/uploadLocalFile");
    assert.equal(url.search, "");
    const token = req.headers?.get(localUploadTokenHeader) ?? "";
    assert.notEqual(token, "");
    const [key, appId, branch] = await validateUploadToken(token);
    assert.equal(key, `app-1/cas/${testBlobHash}`);
    assert.equal(appId, "app-1");
    assert.equal(branch, "main");
    assert.equal(await resolveUploadTokenBranch(token), "main");
    // The route checks the returned appId against the request; the
    // token itself only vouches for its own claims.
    assert.notEqual(appId, "app-2");
    await assert.rejects(() => validateUploadToken(token + "x"));

    const updates = new UpdateStore({ objectStore: store, localUploads: true });
    const fileReq = await updates.presignPut(ctx, "app-1", "main", "1.0.0", "17000000000001", "metadata.json");
    const [fileKey] = await validateUploadToken(
      fileReq.headers?.get(localUploadTokenHeader) ?? "",
    );
    assert.equal(
      fileKey,
      "app-1/main/1.0.0/17000000000001/.uploads/metadata.json",
    );
    assert.notEqual(fileReq.headers?.get(localUploadTokenHeader), token);
  } finally {
    teardown();
  }
});

test("requestUploadUrlsForFileUpdates routes and deduplicates", async () => {
  setup();
  try {
    installFakeBucket(new FakeStore());
    const requests = await requestUploadUrlsForFileUpdates(
      ctx, "app-1", "main", "1.0.0", "17000000000001", [
      new UploadFile({ name: "metadata.json", hash: testBlobHash, inUpdateFolder: true }),
      new UploadFile({ name: "assets/icon.png", hash: testBlobHash }),
      new UploadFile({ name: "assets/other.png", hash: testBlobHash }),
    ]);
    assert.equal(requests?.length, 2);
    assert.equal(requests?.[0].fileName, "metadata.json");
    assert.equal(requests?.[1].fileName, "icon.png");
    assert.equal(requests?.[1].filePath, "assets/icon.png");
    assert.equal(requests?.[1].originalFileName, "assets/icon.png");
    assert.equal(
      await requestUploadUrlsForFileUpdates(ctx, "app-1", "main", "1.0.0", "17000000000001", []),
      null,
    );
  } finally {
    teardown();
  }
});

test("handleUpload hash-verifies blob and sourcemap keys, stores other keys unchecked", async () => {
  setup();
  try {
    const store = new FakeStore();
    installFakeBucket(store);
    await handleUpload(ctx, "app-1", `app-1/cas/${testBlobHash}`, stringReader("hello"));
    assert.equal(store.text(`app-1/cas/${testBlobHash}`), "hello");
    await assert.rejects(
      () => handleUpload(ctx, "app-1", `app-1/cas/${testBlobHash}`, stringReader("tampered")),
      (err: unknown) => errorsIs(err, errBlobHashMismatch),
    );
    // Source map keys are content-addressed too (M2).
    await handleUpload(
      ctx,
      "app-1",
      `sourcemaps/app-1/${testBlobHash}.map`,
      stringReader("hello"),
    );
    assert.equal(store.text(`sourcemaps/app-1/${testBlobHash}.map`), "hello");
    await assert.rejects(
      () =>
        handleUpload(
          ctx,
          "app-1",
          `sourcemaps/app-1/${testBlobHash}.map`,
          stringReader("tampered"),
        ),
      (err: unknown) => errorsIs(err, errBlobHashMismatch),
    );
    // The .map.idx index is not the map's bytes: unchecked.
    await handleUpload(
      ctx,
      "app-1",
      `sourcemaps/app-1/${testBlobHash}.map.idx`,
      stringReader("index-bytes"),
    );
    assert.equal(store.text(`sourcemaps/app-1/${testBlobHash}.map.idx`), "index-bytes");
    await handleUpload(
      ctx,
      "app-1",
      "app-1/main/1.0.0/1/.uploads/metadata.json",
      stringReader("{}"),
    );
    assert.equal(
      store.text("app-1/main/1.0.0/1/.uploads/metadata.json"),
      "{}",
    );
  } finally {
    teardown();
  }
});

test("missing stores fail closed instead of skipping verification", async () => {
  setup();
  try {
    const update = makeUpdate();
    await assert.rejects(
      () => new BlobStore().exists(ctx, "app-1", testBlobHash),
      /BlobStore has no object store/,
    );
    await assert.rejects(
      () => new UpdateStore().getFile(ctx, update, "metadata.json"),
      /UpdateStore has no object store/,
    );
    // BlobStore.put hash-checks (M2).
    const store = new FakeStore();
    const blobs = new BlobStore({ objectStore: store, localUploads: false });
    await blobs.put(ctx, "app-1", testBlobHash, stringReader("hello"));
    assert.equal(store.text(`app-1/cas/${testBlobHash}`), "hello");
    await assert.rejects(
      () => blobs.put(ctx, "app-1", testBlobHash, stringReader("tampered")),
      (err: unknown) => errorsIs(err, errBlobHashMismatch),
    );
    // A bucket missing a sub-store refuses the whole presign.
    const bucket = installFakeBucket(new FakeStore());
    bucket.blobStore = null;
    await assert.rejects(
      () =>
        requestUploadUrlsForFileUpdates(ctx, "app-1", "main", "1.0.0", "17000000000001", [
          new UploadFile({ name: "assets/icon.png", hash: testBlobHash }),
        ]),
      /blob store is not configured/,
    );
    bucket.objectStore = null;
    await assert.rejects(
      () => handleUpload(ctx, "app-1", "app-1/main/1.0.0/1/x", stringReader("x")),
      /object store is not configured/,
    );
  } finally {
    teardown();
  }
});

test("update store listings, createFrom, accept and discard uploads", async () => {
  setup();
  try {
    const store = new FakeStore();
    const updates = new UpdateStore({ objectStore: store, localUploads: false });
    const update = makeUpdate();
    store.seed("app-1/main/1.0.0/17000000000001/.check", "");
    store.seed("app-1/main/1.0.0/17000000000001/metadata.json", "{}");
    store.seed("app-1/main/1.0.0/17000000000002/metadata.json", "{}");
    store.seed("app-1/main/2.0.0/17000000000003/.check", "");
    store.seed("app-1/cas/" + testBlobHash, "hello");
    store.seed("app-1/bsdiff/main/x/y", "patch");
    store.seed("app-1/feature/1.0.0/17000000000004/.check", "");

    assert.deepEqual(await updates.branches(ctx, "app-1"), ["feature", "main"]);
    const versions = await updates.runtimeVersions(ctx, "app-1", "main");
    assert.equal(versions?.length, 2);
    assert.equal(versions?.[0].runtimeVersion, "1.0.0");
    assert.equal(versions?.[0].numberOfUpdates, 1n);
    assert.equal(versions?.[0].createdAt, "2023-11-14T22:13:20Z");
    const listed = await updates.list(ctx, "app-1", "main", "1.0.0");
    assert.deepEqual(
      listed?.map((u) => u.updateId),
      ["17000000000001", "17000000000002"],
    );

    const created = await updates.createFrom(ctx, update, "17000000000009");
    assert.equal(created.updateId, "17000000000009");
    assert.equal(store.text("app-1/main/1.0.0/17000000000009/metadata.json"), "{}");
    assert.equal(store.text("app-1/main/1.0.0/17000000000009/.check"), null);
    await assert.rejects(
      () => updates.createFrom(ctx, update, "not-a-timestamp"),
      /newUpdateId must be a timestamp/,
    );

    store.seed("app-1/main/1.0.0/17000000000001/.uploads/metadata.json", "{\"v\":2}");
    await updates.acceptUploads(ctx, update);
    assert.equal(store.text("app-1/main/1.0.0/17000000000001/metadata.json"), "{\"v\":2}");
    await updates.discardUploads(ctx, update);
    assert.equal(
      store.text("app-1/main/1.0.0/17000000000001/.uploads/metadata.json"),
      null,
    );
    await updates.delete(ctx, "app-1", "main", "1.0.0", "17000000000001");
    assert.equal(store.text("app-1/main/1.0.0/17000000000001/metadata.json"), null);

    await assert.rejects(() => updates.branches(ctx, "../etc"));
    await assert.rejects(() => updates.getFile(ctx, update, "../../etc/passwd"));
  } finally {
    teardown();
  }
});

test("patch and instance stores", async () => {
  setup();
  try {
    const store = new FakeStore();
    const patches = new PatchStore({ objectStore: store });
    const from = "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f";
    const to = "0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d";
    await patches.put(ctx, "app-1", "main", from, to, stringReader("patch"));
    const got = await patches.get(ctx, "app-1", "main", from, to);
    assert.equal(dec.decode(await readAllBytes(got?.reader as ReadableStream<Uint8Array>)), "patch");
    await assert.rejects(() => patches.put(ctx, "app-1", "main", "UPPER", to, stringReader("x")));
    await patches.deleteBranch(ctx, "app-1", "main");
    assert.equal(await patches.get(ctx, "app-1", "main", from, to), null);

    const instance = new InstanceStore({ objectStore: store });
    assert.equal(await instance.id(ctx), "");
    await instance.persist(ctx, "instance-1");
    assert.equal(await instance.id(ctx), "instance-1");
    assert.equal(store.text(".instanceid"), "instance-1\n");
  } finally {
    teardown();
  }
});

test("sourcemap store: off by default, staged cloud, final local, promote cleanup", async () => {
  setup();
  try {
    assert.equal(await openSourcemapStore(), null);
    const store = new FakeStore();
    const maps = new SourcemapStore({ objectStore: store, localUploads: false });
    const update = makeUpdate();
    const req = await maps.presignPut(ctx, update, testBlobHash);
    assert.deepEqual(store.presigned, [
      `sourcemaps/app-1/.uploads/main/1.0.0/17000000000001/${testBlobHash}.map`,
    ]);
    assert.match(req.url, /\.uploads/);
    store.seed(
      `sourcemaps/app-1/.uploads/main/1.0.0/17000000000001/${testBlobHash}.map`,
      "hello",
    );
    await maps.promote(ctx, update, testBlobHash);
    assert.equal(store.text(`sourcemaps/app-1/${testBlobHash}.map`), "hello");
    assert.equal(
      store.text(`sourcemaps/app-1/.uploads/main/1.0.0/17000000000001/${testBlobHash}.map`),
      null,
      "the staged copy is deleted after promote",
    );
    assert.equal(await maps.exists(ctx, "app-1", testBlobHash), true);
    assert.equal(await maps.indexExists(ctx, "app-1", testBlobHash), false);
    await maps.putIndex(ctx, "app-1", testBlobHash, stringReader("{}"));
    assert.equal(await maps.indexExists(ctx, "app-1", testBlobHash), true);

    // A hash mismatch deletes the staged copy too.
    const store2 = new FakeStore();
    const maps2 = new SourcemapStore({ objectStore: store2, localUploads: false });
    store2.seed(
      `sourcemaps/app-1/.uploads/main/1.0.0/17000000000001/${testBlobHash}.map`,
      "tampered",
    );
    await assert.rejects(
      () => maps2.promote(ctx, update, testBlobHash),
      (err: unknown) => errorsIs(err, errBlobHashMismatch),
    );
    assert.equal(
      store2.text(`sourcemaps/app-1/.uploads/main/1.0.0/17000000000001/${testBlobHash}.map`),
      null,
    );

    const local = new SourcemapStore({ objectStore: store, localUploads: true });
    const localReq = await local.presignPut(ctx, update, testBlobHash);
    const [key] = await validateUploadToken(
      localReq.headers?.get(localUploadTokenHeader) ?? "",
    );
    assert.equal(key, `sourcemaps/app-1/${testBlobHash}.map`);
  } finally {
    teardown();
  }
});

test("openSourcemapStore shares the updates location with a prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bucket-test-"));
  setup({
    UPLOAD_SOURCEMAPS: "true",
    DB_URL: "postgres://example",
    LOCAL_BUCKET_BASE_PATH: dir,
    LOCAL_SOURCEMAPS_BASE_PATH: dir,
  });
  try {
    const maps = await openSourcemapStore();
    assert.notEqual(maps, null);
    assert.equal(maps?.sharesUpdatesLocation(), true);
  } finally {
    teardown();
  }
});

test("v2 migration moves confirmed keys, markers last, and refuses collisions", async () => {
  setup();
  try {
    const store = new FakeStore();
    store.seed("main/1.0.0/17000000000001/.check", "");
    store.seed("main/1.0.0/17000000000001/metadata.json", "{}");
    store.seed("main/1.0.0/17000000000002/metadata.json", "{}");
    store.seed(".migrationhistory", "done");
    await moveRootKeysUnder(ctx, store, "app-1");
    assert.equal(store.text("app-1/main/1.0.0/17000000000001/metadata.json"), "{}");
    assert.equal(store.text("app-1/main/1.0.0/17000000000001/.check"), "");
    assert.equal(store.text("main/1.0.0/17000000000001/metadata.json"), null);
    assert.equal(
      store.text("main/1.0.0/17000000000002/metadata.json"),
      "{}",
      "an unconfirmed update stays",
    );
    assert.equal(store.text(".migrationhistory"), "done");
    // Idempotent.
    await moveRootKeysUnder(ctx, store, "app-1");

    const colliding = new FakeStore();
    colliding.seed("app-1/1.0.0/17000000000001/.check", "");
    await assert.rejects(
      () => moveRootKeysUnder(ctx, colliding, "app-1"),
      (err: unknown) => errorsIs(err, errAppIdCollidesWithV1Branch),
    );

    assert.deepEqual(v1BranchTripleFromMarker("main/1.0.0/1/.check"), [
      "main/1.0.0/1",
      true,
    ]);
    assert.deepEqual(v1BranchTripleFromMarker("main/1.0.0/1/metadata.json"), [
      "",
      false,
    ]);
    assert.deepEqual(v1BranchTripleFromMarker("a/b/.check"), ["", false]);
  } finally {
    teardown();
  }
});

test("v2 local migration moves branch directories through the fs seam", async () => {
  setup();
  try {
    const dirs = new Set([
      "/root",
      "/root/main",
      "/root/main/1.0.0",
      "/root/main/1.0.0/17000000000001",
      "/root/random",
      "/root/.migrationhistory",
    ]);
    const files = new Set([
      "/root/main/1.0.0/17000000000001/.check",
      "/root/.migrationhistory",
    ]);
    const fs: MigrationFs = {
      readDir: async (path) => {
        const names = new Map<string, boolean>();
        for (const dir of dirs) {
          if (dir.startsWith(path + "/")) {
            const rest = dir.slice(path.length + 1);
            if (!rest.includes("/")) names.set(rest, true);
          }
        }
        for (const file of files) {
          if (file.startsWith(path + "/")) {
            const rest = file.slice(path.length + 1);
            if (!rest.includes("/")) names.set(rest, false);
          }
        }
        return [...names.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([name, isDir]) => ({ name, isDir }));
      },
      mkdirAll: async (path) => {
        dirs.add(path);
      },
      rename: async (from, to) => {
        for (const dir of [...dirs]) {
          if (dir === from || dir.startsWith(from + "/")) {
            dirs.delete(dir);
            dirs.add(to + dir.slice(from.length));
          }
        }
        for (const file of [...files]) {
          if (file.startsWith(from + "/")) {
            files.delete(file);
            files.add(to + file.slice(from.length));
          }
        }
      },
      stat: async (path) => {
        if (dirs.has(path) || files.has(path)) return;
        const err = new Error(`stat ${path}: no such file or directory`) as Error & {
          code?: string;
        };
        err.code = "ENOENT";
        throw err;
      },
      isNotExist: (err) =>
        (err as { code?: string } | null)?.code === "ENOENT",
    };
    initBucketDeps({ migrationFs: fs });
    await moveLocalRootEntriesUnder("/root", "app-1");
    assert.equal(dirs.has("/root/app-1/main/1.0.0/17000000000001"), true);
    assert.equal(dirs.has("/root/main"), false);
    assert.equal(dirs.has("/root/random"), true, "a non-branch directory stays");
    assert.equal(files.has("/root/.migrationhistory"), true);
    // Idempotent.
    initBucketDeps({ migrationFs: fs });
    await moveLocalRootEntriesUnder("/root", "app-1");
    // Missing root is a no-op.
    await moveLocalRootEntriesUnder("/missing", "app-1");
  } finally {
    teardown();
  }
});

test("moveRootEntriesUnder on a local bucket without the fs seam fails closed", async () => {
  setup();
  try {
    const bucket = openBucket("local", "/tmp/bucket-test-root", "");
    await assert.rejects(
      () => moveRootEntriesUnder(bucket, ctx, "app-1"),
      /none is available on this runtime/,
    );
  } finally {
    teardown();
  }
});

test("ErrGroup limits concurrency and returns the first error", async () => {
  const group = new ErrGroup(ctx);
  group.setLimit(2);
  let running = 0;
  let peak = 0;
  for (let i = 0; i < 6; i++) {
    await group.go(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
    });
  }
  await group.wait();
  assert.equal(peak, 2);
  assert.equal(group.ctx.aborted, true, "the derived context is canceled after wait");

  const failing = new ErrGroup(ctx);
  await failing.go(async () => {
    throw new Error("boom");
  });
  await assert.rejects(() => failing.wait(), /boom/);
  assert.equal(failing.ctx.aborted, true);
});

test("upload token claim types are enforced like Go struct decode", async () => {
  setup();
  try {
    const base = {
      sub: "app:app-1",
      exp: 1700000600,
      key: `app-1/cas/${testBlobHash}`,
      action: "uploadLocalFile",
      appId: "app-1",
      branch: "main",
    };
    const good = await generateJWTToken("test-secret", { ...base, aud: ["x"], iss: "i", jti: "1" });
    assert.deepEqual(await validateUploadToken(good), [
      `app-1/cas/${testBlobHash}`,
      "app-1",
      "main",
    ]);
    const audString = await generateJWTToken("test-secret", { ...base, aud: "x" });
    await validateUploadToken(audString);
    for (const [name, claims] of [
      ["aud number", { ...base, aud: 123 }],
      ["aud mixed array", { ...base, aud: ["x", 1] }],
      ["iss number", { ...base, iss: 123 }],
      ["jti object", { ...base, jti: {} }],
      ["key number", { ...base, key: 123 }],
      ["appId number", { ...base, appId: 123 }],
      ["branch bool", { ...base, branch: true }],
      ["action array", { ...base, action: [] }],
      ["sub number", { ...base, sub: 123 }],
      ["iat string", { ...base, iat: "now" }],
      ["nbf string", { ...base, nbf: "now" }],
    ] as const) {
      const token = await generateJWTToken("test-secret", claims);
      await assert.rejects(
        () => validateUploadToken(token),
        (err: unknown) => err instanceof Error,
        name,
      );
    }
    // A null claim is Go's no-op decode: absent, then judged as empty.
    const nullSub = await generateJWTToken("test-secret", { ...base, sub: null });
    await assert.rejects(() => validateUploadToken(nullSub), /invalid token sub/);
  } finally {
    teardown();
  }
});

test("stateless empty subject mints nothing and validates nothing", async () => {
  // No DB_URL: stateless mode, and no Expo token configured, so the
  // subject cannot be resolved.
  setup({ DB_URL: "" });
  try {
    await assert.rejects(
      () =>
        mintUploadToken({
          key: `app-1/cas/${testBlobHash}`,
          appId: "app-1",
          branch: "main",
        }),
      /subject for app could not be resolved/,
    );
    const base = {
      exp: 1700000600,
      key: `app-1/cas/${testBlobHash}`,
      action: "uploadLocalFile",
      appId: "app-1",
      branch: "main",
    };
    // No sub at all (omitempty shape) and an explicit empty sub
    // both fail: "" never equals the unresolved "".
    for (const claims of [base, { ...base, sub: "" }, { ...base, sub: "someone" }]) {
      const token = await generateJWTToken("test-secret", claims);
      await assert.rejects(() => validateUploadToken(token), /invalid token sub/);
    }
  } finally {
    teardown();
  }
  // DB mode with no app id also refuses to mint.
  setup();
  try {
    await assert.rejects(
      () => mintUploadToken({ key: "k", appId: "", branch: "main" }),
      /without an app id/,
    );
  } finally {
    teardown();
  }
});

test("ErrGroup floated go() still drains in wait, misuse throws synchronously", async () => {
  const group = new ErrGroup(ctx);
  group.setLimit(1);
  const ran: number[] = [];
  // Deliberately floated: wait() must not return before these run.
  void group.go(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    ran.push(1);
  });
  void group.go(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    ran.push(2);
  });
  await group.wait();
  assert.deepEqual(ran, [1, 2]);
  assert.throws(() => group.go(async () => {}), /go called after wait/);

  const limited = new ErrGroup(ctx);
  limited.setLimit(2);
  const pending = limited.go(async () => {});
  assert.throws(() => limited.setLimit(3), /setLimit called after go/);
  await pending;
  await limited.wait();

  // A floated failing task still surfaces through wait().
  const failing = new ErrGroup(ctx);
  void failing.go(async () => {
    throw new Error("floated boom");
  });
  await assert.rejects(() => failing.wait(), /floated boom/);
});

test("v2 migration validates appId and never moves a symlinked branch", async () => {
  setup();
  try {
    const store = new FakeStore();
    for (const bad of ["../evil", "a/b", "", "..", "a\\b"]) {
      await assert.rejects(() => moveRootKeysUnder(ctx, store, bad), /invalid appId/);
      await assert.rejects(
        () => moveLocalRootEntriesUnder("/root", bad),
        /invalid appId/,
      );
    }
    // DirEntry semantics: a symlink to a directory reports
    // isDir=false and stays put even if it looks like a branch.
    const renamed: string[] = [];
    const fs: MigrationFs = {
      readDir: async (path) => {
        if (path === "/root/app-1") throw new Error("no such directory");
        if (path === "/root") {
          return [
            { name: "linked", isDir: false },
            { name: "main", isDir: true },
          ];
        }
        if (path.endsWith("/1.0.0")) return [{ name: "17000000000001", isDir: true }];
        return [{ name: "1.0.0", isDir: true }];
      },
      mkdirAll: async () => {},
      rename: async (from) => {
        renamed.push(from);
      },
      stat: async () => {},
      isNotExist: () => false,
    };
    initBucketDeps({ migrationFs: fs });
    await moveLocalRootEntriesUnder("/root", "app-1");
    assert.deepEqual(renamed, ["/root/main"]);
  } finally {
    teardown();
  }
});
