// Real-Redis conformance for the RESP client + RedisCache (D-18).
//
// The unit tests drive redisWire against an in-process fake RESP
// server (platform/node-compat/redisTestServer.ts); that proves the client
// speaks the protocol the fake expects, not the protocol Redis
// speaks. This harness runs the production wiring --
// createRedisClientFactory(connectRedisSocket) behind newRedisCache,
// the same composition the Node entry will use -- against a real
// Redis and asserts the Cache contract end to end: RESP3 HELLO/AUTH
// handshake, set/get/delete, TTL expiry, tryLock contention between
// two independent clients (the cross-replica lock shape), sadd/scard,
// the incr Lua script (EVALSHA -> NOSCRIPT -> EVAL on first use),
// large/unicode values, and the seam's documented edge semantics
// (missing key, negative-TTL setNx error).
//
// Keys are namespaced by a per-run CACHE_KEY_PREFIX and deleted at
// the end, so the harness is safe against a shared Redis.
//
// Env:
//   CONFORMANCE_REDIS_ADDR      host:port (default 127.0.0.1:6379)
//   CONFORMANCE_REDIS_PASSWORD  optional
//   CONFORMANCE_REDIS_USERNAME  optional
//   CONFORMANCE_REDIS_DB        optional logical DB index
// Run: node scripts/conformance/redis.ts

import { randomBytes } from "node:crypto";
import { initConfigDefaults } from "../../config/config.ts";
import { createRedisClientFactory } from "../../internal/cache/redisWire.ts";
import { newRedisCache, type RedisCache } from "../../internal/cache/redisCache.ts";
import { connectRedisSocket } from "../../platform/node/redisSocket.ts";

const failures: string[] = [];
let checkCount = 0;
function check(name: string, ok: boolean, detail = ""): boolean {
  checkCount++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures.push(name);
  return ok;
}

const addr = process.env.CONFORMANCE_REDIS_ADDR ?? "127.0.0.1:6379";
const password = process.env.CONFORMANCE_REDIS_PASSWORD ?? "";
const username = process.env.CONFORMANCE_REDIS_USERNAME ?? "";
const db = process.env.CONFORMANCE_REDIS_DB
  ? Number(process.env.CONFORMANCE_REDIS_DB)
  : undefined;
const prefix = `conformance-${randomBytes(4).toString("hex")}`;
initConfigDefaults((key) => (key === "CACHE_KEY_PREFIX" ? prefix : ""));

const [host, port] = addr.split(":");

async function makeCache(): Promise<RedisCache> {
  // newRedisCache builds RedisOptions without a db field; when a
  // logical DB is requested, wrap the factory to inject it (the seam
  // type carries db, the Go-shaped constructor does not set it).
  const baseFactory = createRedisClientFactory(connectRedisSocket);
  const factory: typeof baseFactory = (options) =>
    baseFactory(db === undefined ? options : { ...options, db });
  return newRedisCache(host, password, port, false, username, "", factory);
}

async function closeCache(cache: RedisCache): Promise<void> {
  const client = cache.client as { close?: () => Promise<void> };
  await client.close?.().catch(() => undefined);
}

async function main(): Promise<number> {
  let a: RedisCache | null = null;
  let b: RedisCache | null = null;
  const keys = [
    "plain", "ttl", "lock", "members", "counter", "large", "unicode",
  ];
  try {
    a = await makeCache();
    check("connect + RESP3 HELLO/AUTH handshake + PING", true, addr);
    b = await makeCache();

    check("missing key reads as empty string", (await a.get("plain")) === "");
    await a.set("plain", "value-1", null);
    check("set/get round-trip across clients", (await b.get("plain")) === "value-1");
    await a.delete("plain");
    check("delete removes the key", (await b.get("plain")) === "");

    await a.set("ttl", "short-lived", 1);
    check("TTL key readable before expiry", (await a.get("ttl")) === "short-lived");
    await new Promise((resolve) => setTimeout(resolve, 1_400));
    check("TTL key expired after 1s", (await a.get("ttl")) === "");

    const first = await a.tryLock("lock", 2);
    const second = await b.tryLock("lock", 2);
    check("tryLock: first client acquires", first === true);
    check("tryLock: second client is refused while held", second === false);
    await new Promise((resolve) => setTimeout(resolve, 2_400));
    const third = await b.tryLock("lock", 2);
    check("tryLock: acquirable again after TTL expiry", third === true);

    await a.sadd("members", ["m1", "m2", "m2", "m3"], 60);
    check("sadd/scard counts distinct members", (await b.scard("members")) === 3n,
      `scard=${await b.scard("members")}`);

    const inc1 = await a.incr("counter", 60);
    const inc2 = await b.incr("counter", 60);
    check("incr script increments atomically across clients",
      inc1 === 1n && inc2 === 2n, `${inc1} -> ${inc2}`);

    const large = "x".repeat(128 * 1024) + randomBytes(8).toString("hex");
    await a.set("large", large, 60);
    check("128 KiB value round-trips byte-exact", (await b.get("large")) === large);

    const unicode = "café — 日本語 — \u{1f600}";
    await a.set("unicode", unicode, 60);
    check("unicode value round-trips", (await b.get("unicode")) === unicode);

    // Seam edge semantics (redisCache.ts contract): setNx with a
    // negative TTL reaches Redis as SET ... EX <negative> NX and the
    // server's invalid-expire-time error surfaces, unclamped.
    let negativeError: unknown = null;
    try {
      await a.client.setNx(`${prefix}:negative`, "locked", -1);
    } catch (error) {
      negativeError = error;
    }
    check("setNx negative TTL surfaces the Redis error (no clamping)",
      negativeError !== null,
      negativeError instanceof Error ? negativeError.message : String(negativeError));

    // Deadline semantics: an already-expired timeout fails without
    // sending, per the seam contract.
    let deadlineError: unknown = null;
    try {
      await a.client.get(`${prefix}:plain`, 0);
    } catch (error) {
      deadlineError = error;
    }
    check("timeoutMs <= 0 fails as already-expired", deadlineError !== null,
      deadlineError instanceof Error ? deadlineError.message : String(deadlineError));
  } catch (error) {
    check("redis conformance completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    if (a) {
      for (const key of keys) await a.delete(key).catch(() => undefined);
      await closeCache(a);
    }
    if (b) await closeCache(b);
  }
  if (failures.length) {
    console.log(`redis: FAILED ${failures.length}/${checkCount}: ${failures.join("; ")}`);
    return 1;
  }
  console.log(`redis: passed (${checkCount} checks) against ${addr}`);
  return 0;
}

process.exit(await main());
