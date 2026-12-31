// Port of internal/cache/cache_test.go, plus the D-18 Redis semantics over
// a recording fake client, getCache once/refusal behavior, and json.go.
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { FakeClock } from "../types/clock.ts";
import { jsonUnmarshal } from "../gostd/encoding_json.ts";
import { ChannelResolution } from "../types/types.ts";
import { decodeChannelResolution, marshalChannelResolution } from "../types/types.marshal.ts";
import {
  getCache,
  initCache,
  key,
  parseSentinelAddrs,
  resetCacheForTest,
  resolveCacheType,
  withPrefix,
  type Cache,
} from "./cache.ts";
import { getJson, setJson } from "./json.ts";
import { localCacheDelete, newLocalCache } from "./localCache.ts";
import {
  buildTlsConfig,
  incrWithTtlScript,
  newRedisCache,
  newRedisSentinelCache,
  RedisCache,
  sentinelFailoverOptions,
  type RedisClient,
  type RedisFailoverOptions,
  type RedisOptions,
} from "./redisCache.ts";

const env = new Map<string, string>();
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetCacheForTest();
}

test("parseSentinelAddrs trims whitespace and drops empty entries", () => {
  assert.deepEqual(
    parseSentinelAddrs(" sentinel-0:26379, sentinel-1:26379,,\t sentinel-2:26379 , "),
    ["sentinel-0:26379", "sentinel-1:26379", "sentinel-2:26379"],
  );
  assert.deepEqual(parseSentinelAddrs(" , \t,"), []);
});

test("sentinelFailoverOptions keeps credentials apart", () => {
  const opts = sentinelFailoverOptions(["sentinel-0:26379"], "mymaster", "node-secret", "sentinel-secret", false, "", "");
  assert.equal(opts.password, "node-secret");
  assert.equal(opts.sentinelPassword, "sentinel-secret");
  assert.equal(opts.username, "");
  assert.equal(opts.tlsConfig, null);

  const bare = sentinelFailoverOptions(["sentinel-0:26379"], "mymaster", "node-secret", "", false, "", "");
  assert.equal(bare.password, "node-secret");
  assert.equal(bare.sentinelPassword, "");
});

test("concurrent expired gets", async () => {
  setupEnv();
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.set("expired-key", "value", 0);
  clock.advance(5_000_000n);
  await Promise.all(Array.from({ length: 32 }, () => c.get("expired-key")));
  assert.equal(await c.get("expired-key"), "");
});

test("key escapes separator segments", () => {
  assert.equal(
    key("lastUpdate", "1.0.0", "app", "main", "52.0.0", "ios"),
    "lastUpdate:1.0.0:app:main:52.0.0:ios",
  );
  assert.notEqual(key("k", "x", "1:evil"), key("k", "x:1", "evil"));
  assert.notEqual(key("k", "x%3A1"), key("k", "x:1"));
  assert.equal(key("k", "exposdk:52.0.0"), "k:exposdk%3A52.0.0");
  assert.equal(key(), "");
});

test("withPrefix default and configured prefix, resolveCacheType", () => {
  setupEnv();
  assert.equal(withPrefix("k"), "expoopenota:k");
  assert.equal(resolveCacheType(), "local");
  setupEnv({ CACHE_KEY_PREFIX: "deploy-1", CACHE_MODE: "redis" });
  assert.equal(withPrefix("k"), "deploy-1:k");
  assert.equal(resolveCacheType(), "redis");
  setupEnv({ CACHE_MODE: "redis-sentinel" });
  assert.equal(resolveCacheType(), "redis-sentinel");
  setupEnv({ CACHE_MODE: "bogus" });
  assert.equal(resolveCacheType(), "local");
});

test("localCacheDelete nil guard and clear asymmetry", async () => {
  setupEnv();
  await localCacheDelete(null, "k");

  const printed: string[] = [];
  const dev = newLocalCache({ version: "development", print: (l) => printed.push(l) });
  await dev.set("k", "v", null);
  await dev.sadd("s", ["a"], null);
  await dev.clear();
  assert.equal(await dev.get("k"), "");
  // Set state survives a local clear, matching Go.
  assert.equal(await dev.scard("s"), 1n);
  assert.equal(printed.length, 0);

  const prod = newLocalCache({ version: "1.2.3", print: (l) => printed.push(l) });
  await prod.set("k", "v", null);
  await prod.clear();
  assert.equal(await prod.get("k"), "v");
  assert.deepEqual(printed, ["Cache can only be cleared in development mode."]);
});

test("local sadd with no members still creates the set (Redis does not)", async () => {
  setupEnv();
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  await c.sadd("empty", [], 60);
  assert.equal(c.setItems.has(withPrefix("empty")), true);
  assert.equal(await c.scard("empty"), 0n);
});

test("tryLock claim, hold, expiry at equality", async () => {
  setupEnv();
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  assert.equal(await c.tryLock("job", 60), true);
  assert.equal(await c.tryLock("job", 60), false);
  assert.equal(await c.get("job"), "locked");
  clock.advance(59_000_000_000n);
  assert.equal(await c.tryLock("job", 60), false);
  clock.advance(1_000_000_000n); // exactly at expiry: claim wins
  assert.equal(await c.tryLock("job", 60), true);
});

class FakeRedis implements RedisClient {
  calls: unknown[][] = [];
  store = new Map<string, string>();
  sets = new Map<string, Set<string>>();
  pingError: Error | null = null;
  getError: Error | null = null;

  async ping(timeoutMs: number): Promise<void> {
    this.calls.push(["ping", timeoutMs]);
    if (this.pingError) throw this.pingError;
  }
  async get(k: string, timeoutMs: number): Promise<string | null> {
    this.calls.push(["get", k, timeoutMs]);
    if (this.getError) throw this.getError;
    return this.store.get(k) ?? null;
  }
  async set(k: string, v: string, exp: number, timeoutMs: number): Promise<void> {
    this.calls.push(["set", k, v, exp, timeoutMs]);
    this.store.set(k, v);
  }
  async del(k: string, timeoutMs: number): Promise<void> {
    this.calls.push(["del", k, timeoutMs]);
    this.store.delete(k);
  }
  async setNx(k: string, v: string, ttl: number): Promise<boolean> {
    this.calls.push(["setNx", k, v, ttl]);
    if (this.store.has(k)) return false;
    this.store.set(k, v);
    return true;
  }
  async sAdd(k: string, members: string[], timeoutMs: number): Promise<bigint> {
    this.calls.push(["sAdd", k, members, timeoutMs]);
    let set = this.sets.get(k);
    if (!set) {
      set = new Set();
      this.sets.set(k, set);
    }
    let added = 0n;
    for (const m of members) {
      if (!set.has(m)) added++;
      set.add(m);
    }
    return added;
  }
  async sCard(k: string, timeoutMs: number): Promise<bigint> {
    this.calls.push(["sCard", k, timeoutMs]);
    return BigInt(this.sets.get(k)?.size ?? 0);
  }
  async expire(k: string, ttl: number, timeoutMs: number): Promise<void> {
    this.calls.push(["expire", k, ttl, timeoutMs]);
  }
  async eval(script: string, keys: string[], args: (string | number)[], timeoutMs: number): Promise<bigint> {
    this.calls.push(["eval", script, keys, args, timeoutMs]);
    const next = BigInt(this.store.get(keys[0]) ?? "0") + 1n;
    this.store.set(keys[0], String(next));
    return next;
  }
}

test("redis semantics over the client seam (D-18)", async () => {
  setupEnv();
  const fake = new FakeRedis();
  const printed: string[] = [];
  const c = new RedisCache(fake, { print: (l) => printed.push(l), clock: new FakeClock() });

  assert.equal(await c.get("missing"), "");
  await c.set("k", "v", null);
  assert.deepEqual(fake.calls.at(-1), ["set", "expoopenota:k", "v", 0, 2000]);
  assert.equal(await c.get("k"), "v");
  fake.getError = new Error("down");
  assert.equal(await c.get("k"), "", "any get error is a miss");
  fake.getError = null;

  // Clear is always a no-op print, even in development.
  await c.clear();
  assert.deepEqual(printed, ["Cache can only be cleared in development mode."]);
  assert.equal(await c.get("k"), "v");

  assert.equal(await c.tryLock("job", 30), true);
  assert.deepEqual(fake.calls.at(-1), ["setNx", "expoopenota:job", "locked", 30]);
  assert.equal(await c.tryLock("job", 30), false);

  await c.sadd("s", [], 60);
  assert.equal(fake.calls.filter((call) => call[0] === "sAdd").length, 0, "empty sadd never reaches Redis");
  await c.sadd("s", ["a", "b"], 60);
  assert.deepEqual(fake.calls.at(-1), ["expire", "expoopenota:s", 60, 2000]);
  await c.sadd("s", ["a"], 60);
  assert.equal(
    fake.calls.filter((call) => call[0] === "expire").length,
    1,
    "expire only when members were added",
  );
  assert.equal(await c.scard("s"), 2n);

  assert.equal(await c.incr("counter", 60), 1n);
  const evalCall = fake.calls.at(-1) as unknown[];
  assert.equal(evalCall[0], "eval");
  assert.equal(evalCall[1], incrWithTtlScript);
  assert.deepEqual(evalCall[2], ["expoopenota:counter"]);
  assert.deepEqual(evalCall[3], [60]);

  await c.delete("k");
  assert.equal(await c.get("k"), "");
});

test("incr Lua script is byte-identical to Go", () => {
  assert.equal(
    incrWithTtlScript,
    "\n\tlocal value = redis.call('INCR', KEYS[1])\n\tif redis.call('TTL', KEYS[1]) < 0 then\n\t\tredis.call('EXPIRE', KEYS[1], ARGV[1])\n\tend\n\treturn value\n",
  );
});

test("buildTlsConfig CA handling", () => {
  const logs: string[] = [];
  const deps = { logPrintf: (f: string, ...a: unknown[]) => logs.push(f + " " + a.map(String).join(" ")) };

  assert.deepEqual(buildTlsConfig("", deps), { minVersion: "TLS1.2", rootCAsPem: null });

  const bad = buildTlsConfig("not-base64!!", deps);
  assert.equal(bad.rootCAsPem, null);
  assert.match(logs.at(-1) ?? "", /Failed to decode CA certificate from base64:/);

  const notPem = buildTlsConfig(Buffer.from("hello").toString("base64"), deps);
  assert.equal(notPem.rootCAsPem, null);
  assert.match(logs.at(-1) ?? "", /Failed to append CA certificate to pool/);

  // Decodable base64 that is not a DER certificate ("hello") is refused:
  // Go's AppendCertsFromPEM parses the X.509 structure, not just base64.
  const notCert = "-----BEGIN CERTIFICATE-----\naGVsbG8=\n-----END CERTIFICATE-----\n";
  assert.equal(buildTlsConfig(Buffer.from(notCert).toString("base64"), deps).rootCAsPem, null);
  assert.match(logs.at(-1) ?? "", /Failed to append CA certificate to pool/);

  // A real self-signed CA certificate (openssl req -x509, EC P-256).
  const pem =
    "-----BEGIN CERTIFICATE-----\n" +
    "MIIBhTCCASugAwIBAgIUai7YtxK/B+aswEKBIGi3VoPM2+UwCgYIKoZIzj0EAwIw\n" +
    "GDEWMBQGA1UEAwwNeHByZW0tdGVzdC1jYTAeFw0yNjEyMzExMzM0MDNaFw0zNjEy\n" +
    "MjgxMzM0MDNaMBgxFjAUBgNVBAMMDXhwcmVtLXRlc3QtY2EwWTATBgcqhkjOPQIB\n" +
    "BggqhkjOPQMBBwNCAAT33f/AToGlDlHRglNC0ErkoKWAGHnSoKUtYt/+VXg6Ly1n\n" +
    "A13/Z4PEd3Fl9qyH4ablGCoCT6d5TykQ6DpsK+N6o1MwUTAdBgNVHQ4EFgQUHjF9\n" +
    "YWKR6Ft4ngNcECzjG6gvLgAwHwYDVR0jBBgwFoAUHjF9YWKR6Ft4ngNcECzjG6gv\n" +
    "LgAwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiBvpMgi6ojfGO7m\n" +
    "1yZvgB4IFlXqcNQhlCbuxjnm+b8t9QIhAPhdUa5xBDuj3kheteZTj3hq0ku4mJCm\n" +
    "f6ufPouKIQ0s\n" +
    "-----END CERTIFICATE-----\n";
  const good = buildTlsConfig(Buffer.from(pem).toString("base64"), deps);
  assert.equal(new TextDecoder().decode(good.rootCAsPem ?? new Uint8Array()), pem);

  // Truncated DER and a bundle whose first block is junk but second is
  // the real CA: Go skips bad blocks, appends the good one.
  const truncated = pem.slice(0, pem.length - 40) + "\n-----END CERTIFICATE-----\n";
  assert.equal(buildTlsConfig(Buffer.from(truncated).toString("base64"), deps).rootCAsPem, null);
  const bundle = notCert + pem;
  assert.equal(
    new TextDecoder().decode(
      buildTlsConfig(Buffer.from(bundle).toString("base64"), deps).rootCAsPem ?? new Uint8Array(),
    ),
    bundle,
  );
});

test("newRedisCache options and ping panic; sentinel variant", async () => {
  setupEnv();
  let seen: RedisOptions | RedisFailoverOptions | null = null;
  const fake = new FakeRedis();
  const factory = (opts: RedisOptions | RedisFailoverOptions) => {
    seen = opts;
    return fake;
  };
  await newRedisCache("redis.internal", "pw", "6379", false, "", "", factory);
  assert.deepEqual(seen, { addr: "redis.internal:6379", password: "pw", username: "", tlsConfig: null });
  assert.deepEqual(fake.calls.at(-1), ["ping", 3000]);

  fake.pingError = new Error("connection refused");
  await assert.rejects(
    () => newRedisCache("h", "pw", "6379", true, "user", "", factory),
    /connection refused/,
  );
  assert.equal((seen as unknown as RedisOptions).username, "user");
  assert.deepEqual((seen as unknown as RedisOptions).tlsConfig, { minVersion: "TLS1.2", rootCAsPem: null });

  const logs: string[] = [];
  await assert.rejects(
    () =>
      newRedisSentinelCache(["s:26379"], "mymaster", "pw", "spw", false, "", "", factory, {
        logPrintf: (f, ...a) => logs.push(f + a.map(String).join(" ")),
      }),
    /Redis Sentinel connection failed: connection refused/,
  );
  fake.pingError = null;
  await newRedisSentinelCache(["s:26379"], "mymaster", "pw", "spw", false, "", "", factory, {
    logPrintf: (f, ...a) => logs.push(f.replace("%s", String(a[0]))),
  });
  assert.deepEqual(fake.calls.at(-1), ["ping", 5000]);
  assert.deepEqual(logs, ["Connected to Redis via Sentinel (master: mymaster)"]);
});

test("getCache local singleton", async () => {
  setupEnv();
  initCache({ clock: new FakeClock(), version: "development" });
  const a = await getCache();
  const b = await getCache();
  assert.ok(a !== null);
  assert.equal(a, b);
});

test("getCache redis without client refuses, never falls back", async () => {
  setupEnv({ CACHE_MODE: "redis", REDIS_HOST: "h", REDIS_PORT: "6379" });
  initCache({ version: "1.2.3" });
  await assert.rejects(() => getCache(), /CACHE_MODE=redis requires a Redis client/);
  // sync.Once: later callers get the instance as left (null), no re-run.
  assert.equal(await getCache(), null);
});

test("getCache sentinel without addrs panics with Go message", async () => {
  setupEnv({ CACHE_MODE: "redis-sentinel" });
  initCache({ version: "1.2.3", redisClientFactory: () => new FakeRedis() });
  await assert.rejects(
    () => getCache(),
    /REDIS_SENTINEL_ADDRS must contain at least one Sentinel address/,
  );
  assert.equal(await getCache(), null);
});

test("getCache concurrent failure: first caller throws, others get null", async () => {
  setupEnv({ CACHE_MODE: "redis" });
  initCache({ version: "1.2.3" });
  const first = getCache();
  const second = getCache();
  await assert.rejects(first, /requires a Redis client/);
  assert.equal(await second, null);
});

test("getJson/setJson round trip and failure shapes", async () => {
  setupEnv();
  const c: Cache = newLocalCache({ clock: new FakeClock(), version: "development" });
  const decode = (bytes: Uint8Array) => jsonUnmarshal(bytes) as { n: number };
  const marshal = (v: { n: number }) => JSON.stringify(v);

  assert.deepEqual(await getJson(c, "missing", decode), [null, false]);
  await setJson(c, "k", { n: 3 }, 60, marshal);
  assert.deepEqual(await getJson(c, "k", decode), [{ n: 3 }, true]);

  await c.set("broken", "{not json", null);
  assert.deepEqual(await getJson(c, "broken", decode), [null, false]);

  await setJson(c, "skipped", { n: 1 }, null, () => {
    throw new Error("marshal failed");
  });
  assert.equal(await c.get("skipped"), "");

  await c.set("merged", '{"id":"first","ID":null,"branchName":"main","BRANCHNAME":null,"id":"last"}', null);
  assert.deepEqual(await getJson(c, "merged", decodeChannelResolution),
    [new ChannelResolution({ id: "last", branchName: "main" }), true]);
  await c.set("wrong-type", '{"id":42}', null);
  assert.deepEqual(await getJson(c, "wrong-type", decodeChannelResolution), [null, false]);
  await setJson(c, "channel", new ChannelResolution({ id: "one", branchName: "main" }), null, marshalChannelResolution);
  assert.equal(await c.get("channel"), '{"id":"one","branchName":"main"}');
  const failing = Object.create(c) as Cache;
  failing.get = async () => { throw new Error("get failed"); };
  failing.set = async () => { throw new Error("set failed"); };
  assert.deepEqual(await getJson(failing, "key", decodeChannelResolution), [null, false]);
  await assert.doesNotReject(() => setJson(failing, "key", new ChannelResolution(), null, marshalChannelResolution));
});

test("getCache before initCache/config rejects without consuming the once", async () => {
  setupEnv();
  // setupEnv reset the cache deps; config is initialized, cache is not.
  await assert.rejects(() => getCache(), /getCache called before initCache/);
  initCache({ clock: new FakeClock(), version: "development" });
  const c = await getCache();
  assert.ok(c !== null, "once must survive the rejected early call");

  // Before config init the CACHE_MODE read would throw; that rejection
  // also leaves the once unconsumed instead of fixing a null cache.
  resetCacheForTest();
  resetConfigForTest();
  initCache({ version: "development" });
  await assert.rejects(() => getCache(), /before initConfigDefaults/);
  setupEnv();
  initCache({ clock: new FakeClock(), version: "development" });
  assert.ok((await getCache()) !== null);
});

test("localCache version injection is required, no development default", () => {
  setupEnv();
  assert.throws(
    () => newLocalCache({} as { version: string }),
    /version must be injected/,
  );
  assert.throws(() => newLocalCache({ version: "" }), /version must be injected/);
});

test("ttl number boundary: fractions truncate, non-finite throws PortError", async () => {
  setupEnv();
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.set("k", "v", 1.9); // truncates to 1s, no RangeError from BigInt
  clock.advance(1_500_000_000n);
  assert.equal(await c.get("k"), "");
  await assert.rejects(() => c.set("k", "v", Number.NaN), /not a finite number of seconds/);
  await assert.rejects(() => c.tryLock("k", Infinity), /not a finite number of seconds/);
  await assert.rejects(() => c.incr("k", Number.NaN), /not a finite number of seconds/);
  // Absurd finite ttl wraps int64 like Go time.Duration, never RangeError.
  await c.set("big", "v", 1e30);

  const fake = new FakeRedis();
  const redis = new RedisCache(fake, { clock: new FakeClock() });
  await redis.set("k", "v", 60.9);
  assert.deepEqual(fake.calls.at(-1), ["set", "expoopenota:k", "v", 60, 2000]);
  await assert.rejects(() => redis.incr("k", Number.NaN), /not a finite number of seconds/);
});

test("redis sadd sAdd+expire share one 2s deadline", async () => {
  setupEnv();
  const clock = new FakeClock();
  const fake = new FakeRedis();
  const slowSAdd = fake.sAdd.bind(fake);
  fake.sAdd = async (k, members, timeoutMs) => {
    const added = await slowSAdd(k, members, timeoutMs);
    clock.advance(1_500_000_000n); // sAdd consumed 1.5s of the shared ctx
    return added;
  };
  const c = new RedisCache(fake, { clock });
  await c.sadd("s", ["a"], 60);
  assert.deepEqual(fake.calls.at(-2), ["sAdd", "expoopenota:s", ["a"], 2000]);
  assert.deepEqual(fake.calls.at(-1), ["expire", "expoopenota:s", 60, 500]);
});
