import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalCache } from "../src/internal/cache/localCache.ts";

function fixture(start = 10_000) {
  const state = { now: start, reads: 0, version: "development", prefix: "" };
  const logs: string[] = [];
  const prefixKeys: string[] = [];
  const cache = new LocalCache({
    nowMs() {
      state.reads++;
      return state.now;
    },
    getPrefix(key) {
      prefixKeys.push(key);
      return state.prefix;
    },
    version: () => state.version,
    log: (message) => logs.push(message),
  });
  return { cache, state, logs, prefixKeys };
}

test("Get expires strictly after Set's deadline, including a zero and nil TTL", () => {
  const { cache, state, prefixKeys } = fixture(0);
  cache.set("ttl", "v", 1n);
  state.now = 999.999999;
  assert.equal(cache.get("ttl"), "v");
  state.now = 1_000;
  assert.equal(cache.get("ttl"), "v");
  state.now = 1_000.000001;
  prefixKeys.length = 0;
  assert.equal(cache.get("ttl"), "");
  assert.deepEqual(prefixKeys, ["CACHE_KEY_PREFIX", "CACHE_KEY_PREFIX", "CACHE_KEY_PREFIX"]);
  const reads = state.reads;
  assert.equal(cache.get("ttl"), "");
  assert.equal(state.reads, reads);

  cache.set("zero", "v", 0n);
  cache.set("nil", "v", null);
  cache.set("negative", "v", -1n);
  assert.equal(cache.get("zero"), "v");
  assert.equal(cache.get("negative"), "");
  state.now++;
  assert.equal(cache.get("zero"), "");
  assert.equal(cache.get("nil"), "v");
});

test("sweep is due at one minute from construction and drops only strictly expired entries", () => {
  const { cache, state } = fixture();
  assert.equal(state.reads, 1);
  cache.set("old", "expired", 1n);
  cache.sadd("old", ["expired"], 1n);
  cache.set("exact", "boundary", 60n);
  cache.sadd("exact", ["boundary"], 60n);
  cache.set("no ttl", "keep", null);
  cache.sadd("no ttl", ["keep"], null);

  state.now = 69_999;
  cache.set("write", "v", null);
  const before = state.reads;
  assert.equal(cache.scard("old"), 0n);
  assert.equal(state.reads - before, 1);

  state.now = 70_000;
  cache.set("write", "v", null);
  const after = state.reads;
  assert.equal(cache.get("old"), "");
  assert.equal(cache.scard("old"), 0n);
  assert.equal(state.reads, after);
  assert.equal(cache.get("exact"), "boundary");
  assert.equal(cache.scard("exact"), 1n);
  assert.equal(cache.get("no ttl"), "keep");
  assert.equal(cache.scard("no ttl"), 1n);

  state.now = 129_999;
  cache.set("write", "v", null);
  const next = state.reads;
  assert.equal(cache.scard("exact"), 0n);
  assert.equal(state.reads - next, 1);
  state.now = 130_000;
  cache.set("write", "v", null);
  const swept = state.reads;
  assert.equal(cache.get("exact"), "");
  assert.equal(cache.scard("exact"), 0n);
  assert.equal(state.reads, swept);
});

test("only Set, Sadd, successful TryLock and creating or restarting Incr trigger sweeps", () => {
  for (const write of ["set", "sadd", "tryLock", "incr", "restart"] as const) {
    const { cache, state } = fixture(0);
    cache.sadd("expired", ["member"], 1n);
    cache.set("expired", "item", 1n);
    cache.sadd("second expired", ["member"], 1n);
    cache.set("second expired", "item", 1n);
    cache.set("counter", "1", 1n);
    cache.set("held", "1", 100n);
    cache.set("bad", "nonnumeric", null);
    state.now = 60_000;
    assert.equal(cache.get("held"), "1");
    cache.delete("absent");
    assert.equal(cache.tryLock("held", 1n), false);
    assert.equal(cache.incr("held", 1n), 2n);
    assert.throws(() => cache.incr("bad", 1n), { message: 'cache: value at "bad" is not an integer' });
    const before = state.reads;
    assert.equal(cache.scard("expired"), 0n);
    assert.equal(cache.get("expired"), "");
    assert.equal(state.reads - before, 3);

    switch (write) {
      case "set": cache.set("new", "v", null); break;
      case "sadd": cache.sadd("new", ["v"], null); break;
      case "tryLock": assert.equal(cache.tryLock("new", 1n), true); break;
      case "incr": assert.equal(cache.incr("new", 1n), 1n); break;
      case "restart": assert.equal(cache.incr("counter", 1n), 1n); break;
    }
    const after = state.reads;
    assert.equal(cache.get("second expired"), "");
    assert.equal(cache.scard("second expired"), 0n);
    assert.equal(state.reads, after, write);
  }
});

test("Clear is development-only and Clear and Delete remove items without clearing sets", () => {
  const { cache, state, logs } = fixture(0);
  cache.set("same", "item", null);
  cache.sadd("same", ["member"], 100n);
  state.prefix = "other";
  cache.set("same", "other item", null);
  state.prefix = "";
  state.version = "Development";
  cache.clear();
  assert.deepEqual(logs, ["Cache can only be cleared in development mode."]);
  assert.equal(cache.get("same"), "item");

  cache.delete("same");
  LocalCache.prototype.delete.call(null, "same");
  assert.equal(cache.get("same"), "");
  assert.equal(cache.scard("same"), 1n);
  state.prefix = "other";
  assert.equal(cache.get("same"), "other item");

  state.version = "development";
  cache.set("delete on clear", "item", null);
  cache.tryLock("claim", 100n);
  cache.clear();
  assert.equal(cache.get("same"), "");
  assert.equal(cache.get("delete on clear"), "");
  assert.equal(cache.get("claim"), "");
  state.prefix = "";
  state.now = 100_000;
  assert.equal(cache.scard("same"), 1n);
  state.now++;
  assert.equal(cache.scard("same"), 0n);
  assert.equal(logs.length, 1);
});

test("development Clear leaves lastSweep unchanged and does not run a sweep", () => {
  const { cache, state } = fixture(0);
  cache.sadd("expired", ["member"], 1n);
  state.now = 59_999;
  cache.clear();
  const before = state.reads;
  assert.equal(cache.scard("expired"), 0n);
  assert.equal(state.reads - before, 1);
  state.now = 60_000;
  cache.set("new", "item", null);
  const after = state.reads;
  assert.equal(cache.scard("expired"), 0n);
  assert.equal(state.reads, after);
});

test("TryLock claims with 'locked' and reclaims at equality or after expiration", () => {
  const { cache, state } = fixture(0);
  assert.equal(cache.tryLock("claim", 1n), true);
  assert.equal(cache.get("claim"), "locked");
  state.now = 999;
  assert.equal(cache.tryLock("claim", 2n), false);
  state.now = 1_000;
  assert.equal(cache.get("claim"), "locked");
  assert.equal(cache.tryLock("claim", 2n), true);
  state.now = 3_001;
  assert.equal(cache.tryLock("claim", 1n), true);
  cache.set("permanent", "item", null);
  assert.equal(cache.tryLock("permanent", 1n), false);
  assert.equal(cache.get("permanent"), "item");
});

test("Sadd and Scard keep members at equality and only set TTL on creation or recreation", () => {
  const { cache, state } = fixture(0);
  cache.sadd("set", ["a", "a"], 1n);
  state.now = 500;
  cache.sadd("set", ["b"], 9n);
  state.now = 1_000;
  cache.sadd("set", ["c"], 9n);
  assert.equal(cache.scard("set"), 3n);
  state.now++;
  assert.equal(cache.scard("set"), 0n);
  cache.sadd("set", ["c", "d"], 2n);
  assert.equal(cache.scard("set"), 2n);
  state.now = 3_001;
  assert.equal(cache.scard("set"), 2n);
  state.now++;
  cache.sadd("set", ["d"], null);
  state.now += 100_000;
  cache.sadd("set", ["e"], 0n);
  state.now++;
  assert.equal(cache.scard("set"), 2n);
  assert.equal(cache.scard("missing"), 0n);
});

test("Incr creates a deadline, keeps an existing deadline and restarts at equality", () => {
  const { cache, state } = fixture(0);
  assert.equal(cache.incr("counter", 2n), 1n);
  state.now = 1_999;
  assert.equal(cache.incr("counter", 90n), 2n);
  state.now = 2_000;
  assert.equal(cache.get("counter"), "2");
  assert.equal(cache.incr("counter", 1n), 1n);
  state.now = 3_001;
  assert.equal(cache.incr("counter", 1n), 1n);

  cache.set("no deadline", "+0007", null);
  assert.equal(cache.incr("no deadline", 1n), 8n);
  state.now = 4_000;
  assert.equal(cache.incr("no deadline", 100n), 9n);
  state.now = 4_001;
  assert.equal(cache.incr("no deadline", 1n), 1n);

  cache.set("expired text", "text", 0n);
  assert.equal(cache.incr("expired text", 1n), 1n);
});

test("Incr parses signed int64 decimal, wraps the maximum and reports Go %q errors", () => {
  const { cache, state } = fixture(0);
  const vectors = [
    ["9007199254740993", 9007199254740994n],
    ["9223372036854775807", -9223372036854775808n],
    ["-9223372036854775808", -9223372036854775807n],
    ["-000", 1n],
    ["+0000000000000000000000009223372036854775807", -9223372036854775808n],
  ] as const;
  for (const [value, next] of vectors) {
    cache.set("counter", value, null);
    assert.equal(cache.incr("counter", 1n), next, value);
    assert.equal(cache.get("counter"), String(next));
  }
  const key = 'a"\\\n\x00\x07\v\x7f\u0085\u00a0\u2028é😀';
  state.prefix = "tenant";
  for (const value of ["", "+", "-", "1\n", " 1", "1 ", "0x10", "1_000", "①", "9223372036854775808", "-9223372036854775809"]) {
    cache.set(key, value, null);
    assert.throws(() => cache.incr(key, 1n), {
      // Not String.raw: Bun 1.4.4 escapes non-ASCII in String.raw templates.
      message: "cache: value at \"a\\\"\\\\\\n\\x00\\a\\v\\x7f\\u0085\\u00a0\\u2028é😀\" is not an integer",
    }, value);
    assert.equal(cache.get(key), value);
  }
});

test("prefix lookup uses CACHE_KEY_PREFIX each time, including the default and literal colon join", () => {
  const { cache, state, prefixKeys } = fixture(0);
  cache.set("k", "default", null);
  state.prefix = "expoopenota";
  assert.equal(cache.get("k"), "default");
  state.prefix = "tenant";
  assert.equal(cache.get("k"), "");
  assert.equal(cache.tryLock("k", 1n), true);
  assert.equal(cache.get("k"), "locked");
  cache.sadd("a:k", ["x"], null);
  cache.incr("a:n", 1n);
  state.prefix = "tenant:a";
  assert.equal(cache.scard("k"), 1n);
  assert.equal(cache.incr("n", 1n), 2n);
  state.prefix = "";
  assert.equal(cache.get("k"), "default");
  assert.deepEqual(prefixKeys, Array(10).fill("CACHE_KEY_PREFIX"));
});

test("time.Duration multiplication wraps at int64 before adding to the deadline", () => {
  const { cache } = fixture(0);
  cache.set("wrapped", "item", 9_223_372_037n);
  assert.equal(cache.get("wrapped"), "");
  assert.equal(cache.tryLock("wrapped", 9_223_372_037n), true);
  assert.equal(cache.tryLock("wrapped", 1n), true);
});
