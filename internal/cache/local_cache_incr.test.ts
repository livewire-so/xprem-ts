// Port of internal/cache/local_cache_incr_test.go. The fake clock replaces
// sleeps and direct expiration edits where the Go test reached into the
// map; assertions are the Go ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { FakeClock } from "../types/clock.ts";
import { withPrefix } from "./cache.ts";
import { CacheItem, newLocalCache } from "./localCache.ts";

resetConfigForTest();
initConfigDefaults(() => "");

test("incr counts from one", async () => {
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  for (let want = 1n; want <= 3n; want++) {
    assert.equal(await c.incr("auth:login:ip", 60), want);
  }
});

test("incr is atomic under concurrency", async () => {
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  const attempts = 200;
  await Promise.all(
    Array.from({ length: attempts }, async () => {
      await Promise.resolve();
      await c.incr("auth:login:ip", 60);
    }),
  );
  assert.equal(await c.incr("auth:login:ip", 60), BigInt(attempts + 1));
});

test("incr does not extend the window", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.incr("auth:login:account", 60);
  const firstExpiry = c.items.get(withPrefix("auth:login:account"))?.expiration;
  clock.advance(5_000_000n);
  await c.incr("auth:login:account", 60);
  const secondExpiry = c.items.get(withPrefix("auth:login:account"))?.expiration;
  assert.equal(secondExpiry, firstExpiry);
});

test("incr restarts after the window passes", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.incr("auth:login:account", 60);
  clock.advance(61_000_000_000n);
  assert.equal(await c.incr("auth:login:account", 60), 1n);
  assert.equal(
    await c.incr("auth:login:account", 60),
    2n,
    "the new window is not counting, the counter is stuck at 1",
  );
});

test("incr keeps counters separate per key", async () => {
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  for (let i = 0; i < 3; i++) await c.incr("auth:login:ip:198.51.100.1", 60);
  assert.equal(await c.incr("auth:login:ip:203.0.113.9", 60), 1n);
  assert.equal(await c.incr("auth:login:ip:198.51.100.1", 60), 4n);
});

test("incr gives a deadline to a counter that has none", async () => {
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  await c.set("auth:login:ip", "5", null);
  assert.equal(await c.incr("auth:login:ip", 60), 6n);
  const expiration = c.items.get(withPrefix("auth:login:ip"))?.expiration;
  assert.notEqual(expiration, null, "the counter would never expire");
});

test("incr refuses a non-numeric value", async () => {
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  await c.set("occupied", "not-a-number", 60);
  await assert.rejects(
    () => c.incr("occupied", 60),
    /cache: value at "occupied" is not an integer/,
  );
  assert.equal(await c.get("occupied"), "not-a-number");
});

test("incr wraps at int64", async () => {
  const c = newLocalCache({ clock: new FakeClock(), version: "development" });
  c.items.set(
    withPrefix("big"),
    new CacheItem({ value: "9223372036854775807", expiration: null }),
  );
  assert.equal(await c.incr("big", 60), -9223372036854775808n);
});
