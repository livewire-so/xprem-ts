// Gate-16 retention tests (stage-10 audit A-1): stale staged
// scratch is reaped, and rollback targets, old-runtime assets,
// and objects referenced by incomplete downloads -- all final
// keys -- survive regardless of age. In-flight (young) staged
// uploads and anything whose age cannot be proven also survive.

import assert from "node:assert/strict";
import test from "node:test";

import { bytesReader } from "../bucket/bucket.ts";
import { UploadRequest, type Store } from "../objectstore/store.ts";
import { BucketFile } from "../types/types.ts";
import { FakeClock } from "../types/clock.ts";
import { zeroTime } from "../gostd/time.ts";
import { Workers } from "./client.ts";
import {
  StagedUploadCleanupArgs,
  decodeStagedUploadCleanupArgs,
  isPendingObjectKey,
  registerStagedUploadCleanupWorker,
  runStagedUploadCleanup,
  stagedUploadCleanupIntervalNs,
  stagedUploadCleanupJobKind,
  stagedUploadCleanupPeriodicJob,
  stagedUploadMaxAgeNs,
  stagedUploadUpdateId,
} from "./staged_upload_cleanup.ts";

const hash = "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ";
const otherHash = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const uuid = "123e4567-e89b-42d3-a456-426614174000";

// Fixed "now": 2027-01-01T00:00:00Z in Unix nanoseconds.
const nowNs = 1_798_761_600_000_000_000n;
const dayNs = 24n * 3_600_000_000_000n;

// Packed publish timestamp (millisecond * 10 + platform digit),
// the spelling generateUpdateTimestamp mints.
function updateIdAt(ageNs: bigint): string {
  const milli = (nowNs - ageNs) / 1_000_000n;
  return (milli * 10n + 1n).toString();
}

const oldUpdateId = updateIdAt(30n * dayNs);
const youngUpdateId = updateIdAt(3_600_000_000_000n);
const boundaryUpdateId = updateIdAt(stagedUploadMaxAgeNs);
const futureUpdateId = updateIdAt(-dayNs);

class FakeStore implements Store {
  objects = new Map<string, { bytes: Uint8Array; createdAt: bigint }>();
  failDelete = new Set<string>();
  deleted: string[] = [];

  seed(key: string, createdAt: bigint = nowNs - 30n * dayNs): void {
    this.objects.set(key, { bytes: new Uint8Array([1]), createdAt });
  }
  has(key: string): boolean {
    return this.objects.has(key);
  }
  async exists(_ctx: AbortSignal, key: string): Promise<boolean> {
    return this.objects.has(key);
  }
  async get(_ctx: AbortSignal, key: string): Promise<BucketFile | null> {
    const found = this.objects.get(key);
    if (found === undefined) return null;
    return new BucketFile({
      reader: bytesReader(found.bytes),
      createdAt: found.createdAt,
    });
  }
  async put(
    _ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    await body.cancel();
    this.seed(key);
  }
  async delete(_ctx: AbortSignal, key: string): Promise<void> {
    if (this.failDelete.has(key)) {
      throw new Error("delete unavailable");
    }
    this.deleted.push(key);
    this.objects.delete(key);
  }
  async deletePrefix(_ctx: AbortSignal, prefix: string): Promise<void> {
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) this.objects.delete(key);
    }
  }
  async copy(_ctx: AbortSignal, from: string, to: string): Promise<void> {
    const found = this.objects.get(from);
    if (found === undefined) throw new Error("copy: not found");
    this.objects.set(to, found);
  }
  async list(_ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort();
    return keys.length === 0 ? null : keys;
  }
  async listPrefixes(
    _ctx: AbortSignal,
    prefix: string,
  ): Promise<string[] | null> {
    const names = new Set<string>();
    for (const key of this.objects.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) names.add(rest.slice(0, slash));
    }
    const sorted = [...names].sort();
    return sorted.length === 0 ? null : sorted;
  }
  async presignPut(_ctx: AbortSignal, key: string): Promise<UploadRequest> {
    return new UploadRequest({ url: "https://store.example/" + key });
  }
}

function deps(store: FakeStore) {
  return {
    stores: [store],
    clock: new FakeClock({ wallNs: nowNs }),
    logPrintf: () => {},
  };
}

const ctx = new AbortController().signal;

test("stale staged scratch is reaped; final referenced objects survive", async () => {
  const store = new FakeStore();
  const updatePrefix = `app-1/main/1.0.0/${oldUpdateId}/`;
  // Stale staged scratch: update uploads (blob + config), a
  // staged source map, and promote scratch in both locations.
  const staged = [
    updatePrefix + ".uploads/" + hash,
    updatePrefix + ".uploads/metadata.json",
    updatePrefix + ".uploads/assets/icon.png",
    `sourcemaps/app-1/.uploads/main/1.0.0/${oldUpdateId}/${hash}.map`,
    `app-1/cas/${hash}.pending-${uuid}`,
    `sourcemaps/app-1/${hash}.map.pending-${uuid}`,
  ];
  // Final objects a rollback, an old-runtime client, or an
  // incomplete download can still reference. All are older than
  // the retention age; age alone must never reap them.
  const finals = [
    updatePrefix + ".check",
    updatePrefix + "update-metadata.json",
    updatePrefix + "metadata.json",
    updatePrefix + "bundles/ios.js",
    // Old-runtime update folder.
    `app-1/main/0.9.0/${oldUpdateId}/bundles/ios.js`,
    `app-1/main/0.9.0/${oldUpdateId}/.check`,
    // The CAS blob the staged upload promoted to, and another
    // blob with no staged twin.
    `app-1/cas/${hash}`,
    `app-1/cas/${otherHash}`,
    // Source-map final and its index.
    `sourcemaps/app-1/${hash}.map`,
    `sourcemaps/app-1/${hash}.map.idx`,
    // Bundle patch and instance marker.
    `app-1/bsdiff/main/${uuid}/${uuid}`,
    ".instanceid",
  ];
  for (const key of [...staged, ...finals]) store.seed(key);

  const result = await runStagedUploadCleanup(ctx, deps(store));

  assert.equal(result.deleted, staged.length);
  assert.equal(result.errors, 0);
  for (const key of staged) {
    assert.equal(store.has(key), false, `staged ${key} reaped`);
  }
  for (const key of finals) {
    assert.equal(store.has(key), true, `final ${key} survives`);
  }
});

test("young and boundary-age staged uploads survive", async () => {
  const store = new FakeStore();
  const young = `app-1/main/1.0.0/${youngUpdateId}/.uploads/${hash}`;
  const boundary = `app-1/main/1.0.0/${boundaryUpdateId}/.uploads/${hash}`;
  const youngPending = `app-1/cas/${hash}.pending-${uuid}`;
  store.seed(young);
  store.seed(boundary);
  store.seed(youngPending, nowNs - 3_600_000_000_000n);

  const result = await runStagedUploadCleanup(ctx, deps(store));

  assert.equal(result.deleted, 0);
  assert.equal(store.has(young), true);
  assert.equal(store.has(boundary), true);
  assert.equal(store.has(youngPending), true);
  // The young updates are not even listed; only the pending
  // candidate is examined and kept as young.
  assert.equal(result.keptYoung, 1);
});

test("unprovable age keeps the object (fail closed)", async () => {
  const store = new FakeStore();
  const future = `app-1/main/1.0.0/${futureUpdateId}/.uploads/${hash}`;
  const unparseable = `app-1/main/1.0.0/not-a-timestamp/.uploads/${hash}`;
  const unknownPending = `app-1/cas/${hash}.pending-${uuid}`;
  const futurePending = `app-1/cas/${otherHash}.pending-${uuid}`;
  store.seed(future);
  store.seed(unparseable);
  store.seed(unknownPending, zeroTime);
  store.seed(futurePending, nowNs + dayNs);

  const result = await runStagedUploadCleanup(ctx, deps(store));

  assert.equal(result.deleted, 0);
  assert.equal(result.keptUnknownAge, 2);
  for (const key of [future, unparseable, unknownPending, futurePending]) {
    assert.equal(store.has(key), true, `${key} survives`);
  }
});

test("classification is strict: only staged shapes are candidates", () => {
  assert.equal(
    stagedUploadUpdateId(`app-1/main/1.0.0/${oldUpdateId}/.uploads/${hash}`),
    oldUpdateId,
  );
  assert.equal(
    stagedUploadUpdateId(
      `sourcemaps/app-1/.uploads/main/1.0.0/${oldUpdateId}/${hash}.map`,
    ),
    oldUpdateId,
  );
  const notStaged = [
    `app-1/main/1.0.0/${oldUpdateId}/bundles/ios.js`,
    `app-1/main/1.0.0/${oldUpdateId}/.uploads`,
    `app-1/cas/${hash}`,
    // Reserved branch names cannot carry staged uploads.
    `app-1/cas/1.0.0/${oldUpdateId}/.uploads/${hash}`,
    `app-1/bsdiff/1.0.0/${oldUpdateId}/.uploads/${hash}`,
    // A branch literally named like the uploads dir at the wrong
    // depth is a final path, not staged scratch.
    `app-1/.uploads/1.0.0/${oldUpdateId}/bundles/ios.js`,
    `sourcemaps/app-1/${hash}.map`,
    `sourcemaps/app-1/.uploads/main/1.0.0/${oldUpdateId}/not-a-hash.map`,
    `sourcemaps/app-1/.uploads/main/1.0.0/${oldUpdateId}/${hash}.map/extra`,
    "",
    `app-1//1.0.0/${oldUpdateId}/.uploads/${hash}`,
  ];
  for (const key of notStaged) {
    assert.equal(stagedUploadUpdateId(key), null, key);
  }

  assert.equal(isPendingObjectKey(`app-1/cas/${hash}.pending-${uuid}`), true);
  assert.equal(
    isPendingObjectKey(`sourcemaps/app-1/${hash}.map.pending-${uuid}`),
    true,
  );
  const notPending = [
    `app-1/cas/${hash}`,
    `app-1/cas/${hash}.pending-not-a-uuid`,
    `app-1/cas/${hash}.idx`,
    `sourcemaps/app-1/${hash}.map`,
    `sourcemaps/app-1/${hash}.map.idx`,
    `sourcemaps/app-1/${hash}.pending-${uuid}`,
    `app-1/main/1.0.0/${oldUpdateId}/.uploads/${hash}.pending-${uuid}`,
  ];
  for (const key of notPending) {
    assert.equal(isPendingObjectKey(key), false, key);
  }
});

test("delete cap bounds one run and the next run continues", async () => {
  const store = new FakeStore();
  for (let i = 0; i < 5; i++) {
    store.seed(
      `app-1/main/1.0.0/${oldUpdateId}/.uploads/file-${i}.js`,
    );
  }
  const capped = await runStagedUploadCleanup(ctx, {
    ...deps(store),
    maxDeletesPerRun: 2,
  });
  assert.equal(capped.deleted, 2);
  assert.equal(capped.deleteCapReached, true);
  assert.equal(store.objects.size, 3);

  const rest = await runStagedUploadCleanup(ctx, deps(store));
  assert.equal(rest.deleted, 3);
  assert.equal(store.objects.size, 0);
});

test("a delete failure is reported after other candidates are reaped", async () => {
  const store = new FakeStore();
  const bad = `app-1/main/1.0.0/${oldUpdateId}/.uploads/bad.js`;
  const good = `app-1/main/1.0.0/${oldUpdateId}/.uploads/good.js`;
  store.seed(bad);
  store.seed(good);
  store.failDelete.add(bad);

  await assert.rejects(
    runStagedUploadCleanup(ctx, deps(store)),
    /1 failure\(s\)/,
  );
  assert.equal(store.has(good), false);
  assert.equal(store.has(bad), true);
});

test("an aborted context deletes nothing", async () => {
  const store = new FakeStore();
  const key = `app-1/main/1.0.0/${oldUpdateId}/.uploads/${hash}`;
  store.seed(key);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    runStagedUploadCleanup(controller.signal, deps(store)),
    /aborted/,
  );
  assert.equal(store.has(key), true);
  assert.equal(store.deleted.length, 0);
});

test("the same store passed twice is scanned once", async () => {
  const store = new FakeStore();
  store.seed(`app-1/main/1.0.0/${oldUpdateId}/.uploads/${hash}`);
  const result = await runStagedUploadCleanup(ctx, {
    ...deps(store),
    stores: [store, store],
  });
  assert.equal(result.deleted, 1);
  assert.equal(result.scanned, 1);
});

test("invalid configuration fails closed before touching the store", async () => {
  const store = new FakeStore();
  store.seed(`app-1/main/1.0.0/${oldUpdateId}/.uploads/${hash}`);
  await assert.rejects(
    runStagedUploadCleanup(ctx, { ...deps(store), maxAgeNs: 0n }),
    /retention age must be positive/,
  );
  await assert.rejects(
    runStagedUploadCleanup(ctx, { ...deps(store), stores: [] }),
    /no store configured/,
  );
  assert.equal(store.deleted.length, 0);
});

test("args, worker, and periodic schedule follow the jobs contract", () => {
  const args = new StagedUploadCleanupArgs();
  assert.equal(args.kind(), stagedUploadCleanupJobKind);
  assert.equal(args.encodeArgs(), "{}");
  assert.deepEqual(args.insertOpts().uniqueOpts?.byState, [
    "available",
    "pending",
    "running",
    "retryable",
    "scheduled",
  ]);
  const decoded = decodeStagedUploadCleanupArgs(
    new TextEncoder().encode("{}"),
  );
  assert.equal(decoded.kind(), stagedUploadCleanupJobKind);
  assert.throws(
    () =>
      decodeStagedUploadCleanupArgs(
        new TextEncoder().encode('{"appId":"app-1"}'),
      ),
    /cannot unmarshal/,
  );
  assert.throws(
    () => decodeStagedUploadCleanupArgs(new TextEncoder().encode("[]")),
    /cannot unmarshal/,
  );

  const workers = new Workers();
  registerStagedUploadCleanupWorker(workers, deps(new FakeStore()));
  assert.deepEqual(workers.kinds(), [stagedUploadCleanupJobKind]);
  const definition = workers.get(stagedUploadCleanupJobKind);
  assert.ok(definition);
  assert.equal(
    definition.timeout?.({} as never),
    15n * 60n * 1_000_000_000n,
  );

  const periodic = stagedUploadCleanupPeriodicJob();
  assert.equal(periodic.opts.id, stagedUploadCleanupJobKind);
  assert.equal(periodic.schedule.intervalNs, stagedUploadCleanupIntervalNs);
  assert.equal(
    periodic.schedule(nowNs),
    nowNs + stagedUploadCleanupIntervalNs,
  );
  const constructed = periodic.constructorFn();
  assert.ok(constructed);
  assert.equal(constructed.args.kind(), stagedUploadCleanupJobKind);
});
