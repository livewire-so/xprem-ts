// Port of internal/cache/local_cache_sweep_test.go, driven by a fake clock
// instead of back-dating lastSweep by hand where the assertions allow it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { FakeClock } from "../types/clock.ts";
import { withPrefix } from "./cache.ts";
import { CacheItem, newLocalCache, sweepIntervalNs } from "./localCache.ts";

resetConfigForTest();
initConfigDefaults(() => "");

const minuteNs = 60_000_000_000n;

test("expired keys are freed without being read", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  for (let i = 0; i < 500; i++) {
    await c.set("observe:app_exists:" + i, "0", 1);
  }
  assert.equal(c.items.size, 500);

  // Past their TTL, and past the sweep interval, without a single Get.
  clock.advance(2n * sweepIntervalNs);

  await c.set("observe:app_exists:trigger", "1", 1);
  assert.equal(c.items.size, 1, "expired entries must be gone");
});

test("sweep keeps entries without TTL", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.set("permanent", "value", null);
  c.items.set(
    withPrefix("transient"),
    new CacheItem({ value: "v", expiration: clock.nowMonotonicNs() - minuteNs }),
  );
  clock.advance(2n * sweepIntervalNs);
  await c.set("trigger", "1", 1);
  assert.equal(await c.get("permanent"), "value");
  assert.equal(await c.get("transient"), "");
});

test("sweep frees expired sets", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.sadd("devices", ["a", "b"], 1);
  clock.advance(2n * sweepIntervalNs);
  await c.set("trigger", "1", 1);
  assert.equal(c.setItems.size, 0);
  assert.equal(c.setExpirations.size, 0);
});

test("sadd sweeps too", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.sadd("seen_users:app-1:stale", ["device-a"], 1);
  c.items.set(
    withPrefix("expired-string"),
    new CacheItem({ value: "v", expiration: clock.nowMonotonicNs() - minuteNs }),
  );
  clock.advance(2n * sweepIntervalNs);

  // A second Sadd, with not a single Set anywhere in this test.
  await c.sadd("seen_users:app-1:live", ["device-b"], 1);

  assert.equal(c.setItems.has(withPrefix("seen_users:app-1:stale")), false);
  assert.equal(c.items.has(withPrefix("expired-string")), false);
  assert.equal(c.setItems.has(withPrefix("seen_users:app-1:live")), true);
});

test("sweep is rate limited", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.set("first", "1", 1);
  c.items.set(
    withPrefix("first"),
    new CacheItem({ value: "1", expiration: clock.nowMonotonicNs() - minuteNs }),
  );
  const before = c.lastSweep;
  await c.set("second", "2", 1);
  assert.equal(c.lastSweep, before, "a Set within the interval must not pay for a sweep");
  assert.equal(c.items.has(withPrefix("first")), true);
});

test("sadd/scard expiry and deadline preservation", async () => {
  const clock = new FakeClock();
  const c = newLocalCache({ clock, version: "development" });
  await c.sadd("devices", ["a"], 60);
  clock.advance(30_000_000_000n);
  // Existing unexpired set keeps its original deadline.
  await c.sadd("devices", ["b"], 600);
  assert.equal(await c.scard("devices"), 2n);
  clock.advance(31_000_000_000n);
  assert.equal(await c.scard("devices"), 0n);
  // Sadd after expiry recreates with the new TTL.
  await c.sadd("devices", ["c"], 60);
  assert.equal(await c.scard("devices"), 1n);
});
