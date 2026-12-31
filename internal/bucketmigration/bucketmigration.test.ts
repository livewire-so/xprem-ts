// Judge tests for the bucketmigration port. The Go package has no
// tests of its own; these pin the registry ordering, history ledger,
// pending/run/rollback flow, and the ensureMigrations lock protocol
// (acquire, wait, renew, release on failure) against the Go semantics
// in runner.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import { errorsIs } from "../types/errors.ts";
import { PortError } from "../types/errors.ts";
import type { Cache } from "../cache/cache.ts";
import { BaseMigration } from "./base.ts";
import { newHistory } from "./history.ts";
import type { Bucket, BucketFile, Migration, ObjectStore } from "./migration.ts";
import { all, clearRegisteredMigrations, register } from "./registry.ts";
import {
  ensureMigrations,
  initBucketMigration,
  pending,
  resetBucketMigrationForTest,
  rollbackLastMigration,
  runMigrations,
} from "./runner.ts";

class FakeStore implements ObjectStore {
  objects = new Map<string, Uint8Array>();
  getError: Error | null = null;
  putError: Error | null = null;
  closed = 0;

  async get(_signal: AbortSignal, key: string): Promise<BucketFile | null> {
    if (this.getError !== null) throw this.getError;
    const data = this.objects.get(key);
    if (data === undefined) return null;
    const store = this;
    return {
      createdAt: 0n,
      reader: {
        async *[Symbol.asyncIterator]() {
          yield data;
        },
        close() {
          store.closed++;
        },
      },
    };
  }

  async put(_signal: AbortSignal, key: string, body: Uint8Array): Promise<void> {
    if (this.putError !== null) throw this.putError;
    this.objects.set(key, new Uint8Array(body));
  }

  historyText(): string {
    const data = this.objects.get(".migrationhistory");
    return data === undefined ? "" : new TextDecoder().decode(data);
  }
}

function fakeBucket(store: FakeStore): Bucket & { moved: string[] } {
  const moved: string[] = [];
  return {
    objectStore: store,
    moved,
    async moveRootEntriesUnder(_signal: AbortSignal, appId: string): Promise<void> {
      moved.push(appId);
    },
  };
}

function migration(
  id: string,
  time: bigint,
  up: (b: Bucket) => Promise<void> = async () => {},
  down: (b: Bucket) => Promise<void> = async () => {},
): BaseMigration {
  return new BaseMigration({ idInternal: id, time, upFunc: up, downFunc: down });
}

function reset(): void {
  clearRegisteredMigrations();
  resetBucketMigrationForTest();
}

test("registry sorts stable by timestamp and aliases the registry", () => {
  reset();
  const b = migration("b", 200n);
  const a = migration("a", 100n);
  const c = migration("c", 100n);
  register(b);
  register(a);
  register(c);
  const list = all();
  assert.deepEqual(
    list.map((m) => m.id()),
    ["a", "c", "b"],
  );
  // The returned array aliases the registry, as Go's slice does.
  register(migration("d", 50n));
  assert.equal(list.length, 4);
  clearRegisteredMigrations();
  assert.deepEqual(all(), []);
});

test("history applied/record/forget round-trip with nil semantics", async () => {
  const store = new FakeStore();
  const history = newHistory(store);
  assert.equal(await history.applied(), null);
  await history.record("m1");
  assert.equal(store.historyText(), "m1\n");
  await history.record("m1"); // already recorded: no duplicate
  assert.equal(store.historyText(), "m1\n");
  await history.record("m2");
  assert.deepEqual(await history.applied(), ["m1", "m2"]);
  await history.forget("m1");
  assert.deepEqual(await history.applied(), ["m2"]);
  await history.forget("missing"); // no-op, no write
  assert.equal(store.historyText(), "m2\n");
  await history.forget("m2");
  assert.equal(await history.applied(), null);
  assert.ok(store.closed > 0, "reader closed");
});

test("history trims lines and drops blanks like Go", async () => {
  const store = new FakeStore();
  store.objects.set(".migrationhistory", new TextEncoder().encode("  m1 \n\n\tm2\t\n"));
  assert.deepEqual(await newHistory(store).applied(), ["m1", "m2"]);
});

test("pending/runMigrations apply in order and record each", async () => {
  reset();
  const store = new FakeStore();
  const bucket = fakeBucket(store);
  const appliedOrder: string[] = [];
  register(migration("second", 200n, async () => { appliedOrder.push("second"); }));
  register(migration("first", 100n, async () => { appliedOrder.push("first"); }));
  const prints: string[] = [];
  initBucketMigration({ print: (line) => prints.push(line) });

  const pendingList = await pending(bucket);
  assert.deepEqual(
    pendingList?.map((m) => m.id()),
    ["first", "second"],
  );
  await runMigrations(bucket);
  assert.deepEqual(appliedOrder, ["first", "second"]);
  assert.deepEqual(prints, ["🔼 Applying migration: first", "🔼 Applying migration: second"]);
  assert.equal(store.historyText(), "first\nsecond\n");
  assert.equal(await pending(bucket), null);
});

test("runMigrations wraps up and record failures with the migration id", async () => {
  reset();
  const store = new FakeStore();
  const bucket = fakeBucket(store);
  const boom = new PortError("boom");
  register(
    migration("bad", 100n, async () => {
      throw boom;
    }),
  );
  initBucketMigration({ print: () => {} });
  await assert.rejects(runMigrations(bucket), (err: unknown) => {
    assert.ok(err instanceof PortError);
    assert.equal(err.message, "migration bad failed: boom");
    assert.ok(errorsIs(err, boom));
    return true;
  });
  assert.equal(store.historyText(), "");

  reset();
  register(migration("ok", 100n));
  store.putError = boom;
  await assert.rejects(runMigrations(bucket), (err: unknown) => {
    assert.ok(err instanceof PortError);
    assert.equal(err.message, "record migration ok: boom");
    assert.ok(errorsIs(err, boom));
    return true;
  });
});

test("pending wraps history read failures", async () => {
  reset();
  const store = new FakeStore();
  const boom = new PortError("store down");
  store.getError = boom;
  await assert.rejects(pending(fakeBucket(store)), (err: unknown) => {
    assert.ok(err instanceof PortError);
    assert.equal(err.message, "read history: store down");
    assert.ok(errorsIs(err, boom));
    return true;
  });
});

test("rollbackLastMigration downs the last recorded migration", async () => {
  reset();
  const store = new FakeStore();
  const bucket = fakeBucket(store);
  const downs: string[] = [];
  register(migration("m1", 100n, async () => {}, async () => { downs.push("m1"); }));
  register(migration("m2", 200n, async () => {}, async () => { downs.push("m2"); }));
  const prints: string[] = [];
  initBucketMigration({ print: (line) => prints.push(line) });

  await rollbackLastMigration(bucket);
  assert.deepEqual(prints, ["No migration to rollback."]);

  store.objects.set(".migrationhistory", new TextEncoder().encode("m1\nm2\n"));
  await rollbackLastMigration(bucket);
  assert.deepEqual(downs, ["m2"]);
  assert.equal(store.historyText(), "m1\n");
  assert.equal(prints[1], "🔽 Rolling back: m2");

  store.objects.set(".migrationhistory", new TextEncoder().encode("ghost\n"));
  await assert.rejects(rollbackLastMigration(bucket), /migration ghost not found/);
});

class FakeCache implements Cache {
  locks = new Map<string, string>();
  tryLockResults: (boolean | Error)[] = [];
  setCalls: [string, string, number | null][] = [];
  deleteCalls: string[] = [];
  deleteError: Error | null = null;

  async get(): Promise<string> {
    return "";
  }
  async set(key: string, value: string, ttl: number | null): Promise<void> {
    this.setCalls.push([key, value, ttl]);
    this.locks.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.deleteCalls.push(key);
    this.locks.delete(key);
    if (this.deleteError !== null) throw this.deleteError;
  }
  async clear(): Promise<void> {}
  async tryLock(key: string, _ttl: number): Promise<boolean> {
    const next = this.tryLockResults.shift();
    if (next instanceof Error) throw next;
    if (next === false) return false;
    this.locks.set(key, "locked");
    return true;
  }
  async sadd(): Promise<void> {}
  async scard(): Promise<bigint> {
    return 0n;
  }
  async incr(): Promise<bigint> {
    return 0n;
  }
}

test("ensureMigrations fails closed before init", async () => {
  reset();
  await assert.rejects(ensureMigrations(), /before initBucketMigration/);
});

test("ensureMigrations no-ops when nothing is pending", async () => {
  reset();
  const store = new FakeStore();
  const cache = new FakeCache();
  initBucketMigration({
    getBucket: () => fakeBucket(store),
    getCache: async () => cache,
    print: () => {},
    logPrintf: () => {},
  });
  await ensureMigrations();
  assert.deepEqual(cache.deleteCalls, []);
});

test("ensureMigrations acquires, applies, releases the lock", async () => {
  reset();
  const store = new FakeStore();
  const cache = new FakeCache();
  const logs: string[] = [];
  let ran = false;
  register(
    migration("m1", 100n, async () => {
      ran = true;
    }),
  );
  initBucketMigration({
    getBucket: () => fakeBucket(store),
    getCache: async () => cache,
    print: () => {},
    logPrintf: (format, ...args) => logs.push(format.replace("%d", String(args[0]))),
    sleep: () => new Promise<void>(() => {}), // renewal never fires
  });
  await ensureMigrations();
  assert.ok(ran);
  assert.equal(store.historyText(), "m1\n");
  assert.deepEqual(cache.deleteCalls, ["migration-lock"]);
  assert.ok(logs.some((l) => l.includes("Migration lock acquired, applying 1")));
  assert.ok(logs.some((l) => l.includes("Migrations completed successfully")));
});

test("ensureMigrations waits for the lock holder, then resumes", async () => {
  reset();
  const store = new FakeStore();
  const cache = new FakeCache();
  cache.tryLockResults = [false];
  const logs: string[] = [];
  const sleeps: number[] = [];
  register(migration("m1", 100n));
  initBucketMigration({
    getBucket: () => fakeBucket(store),
    getCache: async () => cache,
    print: () => {},
    logPrintf: (format, ...args) => logs.push(format.replace("%d", String(args[0]))),
    sleep: async (ms) => {
      sleeps.push(ms);
      // The other instance finishes while we wait.
      store.objects.set(".migrationhistory", new TextEncoder().encode("m1\n"));
    },
  });
  await ensureMigrations();
  assert.deepEqual(sleeps, [5000]);
  assert.ok(logs.some((l) => l.includes("another instance holds the lock")));
  assert.ok(logs.some((l) => l.includes("finished on another instance")));
  assert.deepEqual(cache.deleteCalls, []); // we never held the lock
});

test("ensureMigrations releases the lock and wraps on migration failure", async () => {
  reset();
  const store = new FakeStore();
  const cache = new FakeCache();
  cache.deleteError = new PortError("delete failed"); // discarded, as in Go
  const boom = new PortError("boom");
  register(
    migration("bad", 100n, async () => {
      throw boom;
    }),
  );
  initBucketMigration({
    getBucket: () => fakeBucket(store),
    getCache: async () => cache,
    print: () => {},
    logPrintf: () => {},
    sleep: () => new Promise<void>(() => {}),
  });
  await assert.rejects(ensureMigrations(), (err: unknown) => {
    assert.ok(err instanceof PortError);
    assert.equal(err.message, "bucket migration failed: migration bad failed: boom");
    assert.ok(errorsIs(err, boom));
    return true;
  });
  assert.deepEqual(cache.deleteCalls, ["migration-lock"]);
});

test("ensureMigrations renews the lock while migrations run", async () => {
  reset();
  const store = new FakeStore();
  const cache = new FakeCache();
  let releaseMigration: () => void = () => {};
  const migrationGate = new Promise<void>((resolve) => {
    releaseMigration = resolve;
  });
  register(migration("slow", 100n, async () => migrationGate));
  let renewSleepCalls = 0;
  initBucketMigration({
    getBucket: () => fakeBucket(store),
    getCache: async () => cache,
    print: () => {},
    logPrintf: () => {},
    sleep: async (ms, signal) => {
      assert.equal(ms, 20000);
      renewSleepCalls++;
      if (renewSleepCalls === 1) {
        return; // first renewal tick fires immediately
      }
      // Later ticks wait until stopped.
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });
  const done = ensureMigrations();
  // Let the renewal loop run its first tick.
  for (let i = 0; i < 20 && cache.setCalls.length === 0; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(cache.setCalls, [["migration-lock", "locked", 60]]);
  releaseMigration();
  await done;
  assert.equal(store.historyText(), "slow\n");
  assert.deepEqual(cache.deleteCalls, ["migration-lock"]);
});

test("ensureMigrations wraps lock acquisition failure", async () => {
  reset();
  const store = new FakeStore();
  const cache = new FakeCache();
  const boom = new PortError("redis down");
  cache.tryLockResults = [boom];
  register(migration("m1", 100n));
  initBucketMigration({
    getBucket: () => fakeBucket(store),
    getCache: async () => cache,
    print: () => {},
    logPrintf: () => {},
  });
  await assert.rejects(ensureMigrations(), (err: unknown) => {
    assert.ok(err instanceof PortError);
    assert.equal(err.message, "acquire migration lock: redis down");
    assert.ok(errorsIs(err, boom));
    return true;
  });
});

test("BaseMigration nil funcs throw, accessors read fields", async () => {
  const m = new BaseMigration({ idInternal: "x", time: 42n });
  assert.equal(m.id(), "x");
  assert.equal(m.timestamp(), 42n);
  const bucket = fakeBucket(new FakeStore());
  await assert.rejects(m.up(bucket), TypeError);
  await assert.rejects(m.down(bucket), TypeError);
  const asMigration: Migration = m;
  assert.equal(asMigration.id(), "x");
});
