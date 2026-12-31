import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeClock } from "../types/clock.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import { Cache } from "./secretcache.ts";

const testSecret = "xprem/private-key";
const hour = 3_600_000_000_000n;
const millisecond = 1_000_000n;

const errOutage = new PortError("no answer", { code: "ErrOutage" });
const errDenied = new PortError("access denied", { code: "ErrDenied" });

type ReadFn = () => Promise<string>;

// Cache fields are private (Go unexported); same-package Go tests
// assign retryPause/read and inspect reading directly, so the TS
// tests reach them through this cast - the same-package equivalent,
// not a public seam.
interface CacheInternals {
  retryPause: bigint;
  read: (name: string) => Promise<string>;
  reading: Map<string, unknown>;
}

function internals(cache: Cache): CacheInternals {
  return cache as unknown as CacheInternals;
}

// newTestCache reads with one function per read, the last one repeating, and
// counts the reads. A ttl of 0 makes every known value due for a refresh.
// Time is a FakeClock: tests advance it where Go slept or polled.
function newTestCache(ttl: bigint, ...reads: ReadFn[]) {
  const clock = new FakeClock();
  const logs: string[] = [];
  let count = 0;
  const cache = new Cache(
    ttl,
    async () => {
      count++;
      return reads[Math.min(count, reads.length) - 1]();
    },
    (err) => errorsIs(err, errOutage),
    clock,
    (message) => logs.push(message),
  );
  return { cache, clock, logs, reads: () => count };
}

function answer(value: string): ReadFn {
  return async () => value;
}

function failure(err: unknown): ReadFn {
  return async () => {
    throw err;
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function assertServes(cache: Cache, want: string): Promise<void> {
  assert.equal(await cache.get(testSecret), want);
}

async function assertEventuallyServes(cache: Cache, want: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      if ((await cache.get(testSecret)) === want) return;
    } catch {
      // keep polling, as Go's assert.Eventually does
    }
    await flush();
  }
  assert.fail(`never served ${want}`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("TestGetReadsOnceWithinTheTTL", async () => {
  const { cache, reads } = newTestCache(hour, answer("key"));
  await assertServes(cache, "key");
  await assertServes(cache, "key");
  assert.equal(reads(), 1);
});

test("TestGetReadsAgainOnlyAfterThePauseThatFollowsAFailedFirstRead", async () => {
  const { cache, clock, reads } = newTestCache(hour, failure(errDenied), answer("key"));
  internals(cache).retryPause = 100n * millisecond;

  for (let i = 0; i < 5; i++) {
    await assert.rejects(cache.get(testSecret), (err: unknown) => err === errDenied);
  }
  assert.equal(reads(), 1);

  clock.advance(100n * millisecond);
  await assertServes(cache, "key");
  assert.equal(reads(), 2);
});

test("TestGetReadsAgainAtOnceAfterAReadAsLongAsThePause", async () => {
  const { cache, clock } = newTestCache(
    hour,
    async () => {
      clock.advance(20n * millisecond);
      throw errOutage;
    },
    answer("key"),
  );
  internals(cache).retryPause = 20n * millisecond;

  await assert.rejects(cache.get(testSecret), (err: unknown) => err === errOutage);
  await assertServes(cache, "key");
});

test("TestFreshReadsDuringThePauseAndEndsIt", async () => {
  const { cache } = newTestCache(hour, failure(errDenied), answer("key"));
  await assert.rejects(cache.get(testSecret), (err: unknown) => err === errDenied);

  assert.equal(await cache.fresh(testSecret), "key");
  await assertServes(cache, "key");
});

test("TestGetServesTheLastValueWhileOneRefreshRuns", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const { cache, reads } = newTestCache(
    0n,
    answer("old"),
    async () => {
      started.resolve();
      await release.promise;
      return "new";
    },
    answer("new"),
  );
  await assertServes(cache, "old");

  // None of these calls waits for the read the first one started.
  for (let i = 0; i < 5; i++) {
    await assertServes(cache, "old");
  }
  await started.promise;
  assert.equal(reads(), 2);

  release.resolve();
  await assertEventuallyServes(cache, "new");
});

test("TestGetKeepsTheLastValueWhenTheRefreshGetsNoAnswer", async () => {
  const { cache, reads, logs } = newTestCache(0n, answer("old"), failure(errOutage), answer("new"));
  internals(cache).retryPause = hour;
  await assertServes(cache, "old");

  // The pause holds the next refresh back, however many calls come in.
  for (let i = 0; i < 20; i++) {
    await assertServes(cache, "old");
    await flush();
    assert.ok(reads() <= 2);
  }
  assert.deepEqual(logs, [
    "Failed to read secret xprem/private-key, its last value stays in use: no answer",
  ]);
});

test("TestGetRefreshesAgainAfterThePause", async () => {
  const { cache, clock } = newTestCache(0n, answer("old"), failure(errOutage), answer("new"));
  internals(cache).retryPause = millisecond;
  await assertServes(cache, "old");
  // Go polls with real time passing; here the fake clock advances per poll.
  for (let i = 0; i < 200; i++) {
    clock.advance(millisecond);
    if ((await cache.get(testSecret)) === "new") return;
    await flush();
  }
  assert.fail("never served new");
});

test("TestGetDropsTheLastValueWhenTheSecretIsNotReadable", async () => {
  const { cache, logs } = newTestCache(0n, answer("old"), failure(errDenied));
  await assertServes(cache, "old");

  // The call that starts the refresh is still served.
  await assertServes(cache, "old");
  await flush();
  await assert.rejects(cache.get(testSecret), (err: unknown) => err === errDenied);
  assert.ok(logs.includes(
    "Failed to read secret xprem/private-key, its last value is dropped: access denied",
  ));
});

test("TestFreshReadsAgainWithinTheTTL", async () => {
  const { cache, reads } = newTestCache(hour, answer("first"), answer("second"));
  await assertServes(cache, "first");

  assert.equal(await cache.fresh(testSecret), "second");
  await assertServes(cache, "second");
  assert.equal(reads(), 2);
});

test("TestFreshFailsOnAnOutageAndKeepsTheLastValue", async () => {
  const { cache } = newTestCache(hour, answer("old"), failure(errOutage));
  internals(cache).retryPause = hour;
  await assertServes(cache, "old");

  await assert.rejects(cache.fresh(testSecret), (err: unknown) => err === errOutage);
  await assertServes(cache, "old");
});

test("TestFreshFailsAndDropsTheLastValueWhenTheSecretIsNotReadable", async () => {
  const { cache } = newTestCache(hour, answer("old"), failure(errDenied));
  await assertServes(cache, "old");

  await assert.rejects(cache.fresh(testSecret), (err: unknown) => err === errDenied);
  await assert.rejects(cache.get(testSecret), (err: unknown) => err === errDenied);
});

test("TestFreshWaitsForTheReadUnderWayAndMakesItsOwn", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  let reading = 0;
  let overlaps = 0;
  const slow: ReadFn = async () => {
    started.resolve();
    await release.promise;
    return "first";
  };
  const { cache, reads } = newTestCache(hour, slow, answer("second"));
  const inner = internals(cache).read;
  internals(cache).read = async (name: string) => {
    reading++;
    if (reading > 1) overlaps++;
    try {
      return await inner(name);
    } finally {
      reading--;
    }
  };

  const first = cache.get(testSecret);
  await started.promise;
  let freshSettled = false;
  const fresh = cache.fresh(testSecret).then((value) => {
    freshSettled = true;
    return value;
  });
  // Fresh did not join the first read: it is still waiting for its turn.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(freshSettled, false);

  release.resolve();
  assert.equal(await first, "first");
  assert.equal(await fresh, "second");
  assert.equal(reads(), 2);
  assert.equal(overlaps, 0);
});

test("TestClearMakesTheNextGetReadAgain", async () => {
  const { cache, reads } = newTestCache(hour, answer("first"), answer("second"));
  await assertServes(cache, "first");

  cache.clear();
  await assertServes(cache, "second");
  assert.equal(reads(), 2);
});

test("TestGetOfAnUnknownSecretTakesTheValueOfTheReadItWaitedFor", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const slow: ReadFn = async () => {
    started.resolve();
    await release.promise;
    return "first";
  };
  const { cache, reads } = newTestCache(hour, slow, failure(errOutage));

  const fresh = cache.fresh(testSecret);
  await started.promise;
  const got = cache.get(testSecret);
  // Let get wait for its turn behind the read under way.
  await new Promise((resolve) => setTimeout(resolve, 50));

  release.resolve();
  assert.equal(await fresh, "first");
  assert.equal(await got, "first");
  assert.equal(reads(), 1);
});

test("TestTheLockOfASecretDoesNotOutliveItsReads", async () => {
  const { cache } = newTestCache(hour, failure(errDenied));
  for (const name of ["unreadable-1", "unreadable-2"]) {
    await assert.rejects(cache.get(name), (err: unknown) => err === errDenied);
    await assert.rejects(cache.fresh(name), (err: unknown) => err === errDenied);
  }
  const reading = internals(cache).reading;
  assert.equal(reading.size, 0);
});

test("concurrent gets of an unknown secret share one read and its error", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const { cache, reads } = newTestCache(hour, async () => {
    started.resolve();
    await release.promise;
    throw errDenied;
  });
  const pending = [cache.get(testSecret), cache.get(testSecret), cache.get(testSecret)];
  await started.promise;
  release.resolve();
  for (const p of pending) {
    await assert.rejects(p, (err: unknown) => err === errDenied);
  }
  assert.equal(reads(), 1);
});

test("getWithoutRecordingFailure does not pause later gets", async () => {
  const { cache, reads } = newTestCache(hour, failure(errDenied), answer("key"));
  await assert.rejects(
    cache.getWithoutRecordingFailure(testSecret),
    (err: unknown) => err === errDenied,
  );
  // No pause was recorded, so this get reads again at once.
  await assertServes(cache, "key");
  assert.equal(reads(), 2);
});

test("getWithoutRecordingFailure serves known value without refreshing", async () => {
  const { cache, reads } = newTestCache(0n, answer("old"), answer("new"));
  await assertServes(cache, "old");
  assert.equal(await cache.getWithoutRecordingFailure(testSecret), "old");
  await flush();
  assert.equal(reads(), 1);
});

test("reread leaves the known value alone and ends the pause", async () => {
  const { cache, reads } = newTestCache(hour, answer("old"), answer("new"));
  await assertServes(cache, "old");
  assert.equal(await cache.reread(testSecret), "new");
  await assertServes(cache, "old");
  assert.equal(reads(), 2);

  const paused = newTestCache(hour, failure(errDenied), answer("key"), answer("key2"));
  await assert.rejects(paused.cache.get(testSecret), (err: unknown) => err === errDenied);
  assert.equal(await paused.cache.reread(testSecret), "key");
  // The pause ended and reread stored nothing, so get reads again.
  await assertServes(paused.cache, "key2");
});

test("a throwing logPrintf never masks the read error or the drop decision", async () => {
  const clock = new FakeClock();
  const logFailure = new Error("log sink down");
  let reads = 0;
  const cache = new Cache(
    0n,
    async () => {
      reads++;
      if (reads === 1) return "old";
      throw errDenied;
    },
    () => false,
    clock,
    () => {
      throw logFailure;
    },
  );
  await assertServes(cache, "old");
  // Refresh fails with a denial; the log line throws, but the value
  // is still dropped and the next caller sees the read error, not
  // the log error.
  await assertServes(cache, "old");
  await flush();
  await assert.rejects(cache.get(testSecret), (err: unknown) => err === errDenied);

  const unknown = new Cache(
    hour,
    async () => {
      throw errDenied;
    },
    () => false,
    clock,
    () => {
      throw logFailure;
    },
  );
  await assert.rejects(unknown.get(testSecret), (err: unknown) => err === errDenied);
});

test("refresh releases its claim when settle fails before replacing the entry", async () => {
  const clock = new FakeClock();
  let reads = 0;
  let transientCalls = 0;
  const cache = new Cache(
    hour,
    async () => {
      reads++;
      if (reads === 1) return "old";
      if (reads === 2) throw errOutage;
      return "new";
    },
    () => {
      transientCalls++;
      if (transientCalls === 1) throw new Error("transient check down");
      return true;
    },
    clock,
    () => {},
  );
  await assertServes(cache, "old");
  clock.advance(hour);
  // This refresh dies inside settle before the entry is replaced.
  // The stale value must not stay pinned: a later get starts another
  // refresh and the new value lands.
  await assertServes(cache, "old");
  await flush();
  await assertEventuallyServes(cache, "new");
  assert.equal(reads, 3);
});

test("default log line carries the section 14 date/time prefix", async () => {
  const clock = new FakeClock({
    wallNs: BigInt(Date.UTC(2026, 0, 2, 3, 4, 5)) * 1_000_000n,
  });
  const cache = new Cache(
    hour,
    async () => {
      throw errDenied;
    },
    () => false,
    clock,
  );
  const lines: string[] = [];
  const original = console.log;
  console.log = (message: string) => lines.push(message);
  try {
    await assert.rejects(cache.get(testSecret), (err: unknown) => err === errDenied);
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} Failed to read secret xprem\/private-key: access denied$/,
  );
});
