// Port of internal/metrics/metrics_test.go. The Go setup swaps in a fresh
// Prometheus registry, resets, and re-registers; the equivalent here is
// cleanup + reset + init against the explicit registry state. The cache is
// reset per setup for determinism (Go leaves set state across tests and
// uses unique app ids; those ids are kept).
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults } from "../../config/config.ts";
import { getCache, initCache, resetCacheForTest } from "../cache/cache.ts";
import { FakeClock } from "../types/clock.ts";
import {
  activeUsersVec,
  authFailedVec,
  authThrottledVec,
  cleanupMetrics,
  gatherMetrics,
  globalActiveUsersVec,
  initMetrics,
  prometheusHandler,
  resetMetricsForTest,
  resetRegistryForTest,
  trackActiveUser,
  trackAuthFailure,
  trackAuthThrottled,
  trackUpdateDownload,
  trackUpdateErrorUsers,
  updateDownloadsVec,
  updateErrorUsersVec,
  type CounterVec,
  type GaugeVec,
} from "./metrics.ts";

const env = new Map<string, string>();

function setupMetrics(): void {
  env.clear();
  env.set("PROMETHEUS_ENABLED", "true");
  initConfigDefaults((key) => env.get(key) ?? "");
  initCache({ clock: new FakeClock() });
  resetCacheForTest();
  resetRegistryForTest();
  resetMetricsForTest();
  initMetrics();
}

function metricValue(
  vec: GaugeVec | CounterVec,
  labelFilter: Record<string, string>,
): number {
  for (const series of vec.series.values()) {
    let match = true;
    for (const [name, filter] of Object.entries(labelFilter)) {
      const idx = vec.labelNames.indexOf(name);
      if (idx < 0 || !new RegExp(filter).test(series.labelValues[idx])) {
        match = false;
        break;
      }
    }
    if (match) return series.value;
  }
  return 0;
}

function getActiveUsers(appId: string, platform: string, runtime: string, branch: string, update: string): number {
  return metricValue(activeUsersVec, { appId, platform, runtime, branch, update });
}

function getTotalUpdateDownloads(
  appId: string,
  platform: string,
  runtime: string,
  branch: string,
  update: string,
  updateType: string,
): number {
  return metricValue(updateDownloadsVec, { appId, platform, runtime, branch, update, updateType });
}

test("trackUpdateDownload", () => {
  setupMetrics();
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  assert.equal(getTotalUpdateDownloads("app-1", "ios", "1.0.0", "stable", "update42", "normal"), 1);
});

test("trackActiveUser counts unique clients", async () => {
  setupMetrics();
  assert.equal(getActiveUsers("app-1", "ios", "1.0.0", "stable", "update42"), 0);
  await trackActiveUser("app-1", "client1", "ios", "1.0.0", "stable", "update42");
  assert.equal(getActiveUsers("app-1", "ios", "1.0.0", "stable", "update42"), 1);
  await trackActiveUser("app-1", "client1", "ios", "1.0.0", "stable", "update42");
  assert.equal(getActiveUsers("app-1", "ios", "1.0.0", "stable", "update42"), 1);
  await trackActiveUser("app-1", "client2", "ios", "1.0.0", "stable", "update42");
  assert.equal(getActiveUsers("app-1", "ios", "1.0.0", "stable", "update42"), 2);
  assert.equal(metricValue(globalActiveUsersVec, { appId: "app-1", platform: "ios" }), 2);
});

test("update downloads accumulate per update", () => {
  setupMetrics();
  assert.equal(getTotalUpdateDownloads("app-1", "ios", "1.0.0", "stable", "update42", "normal"), 0);
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  assert.equal(getTotalUpdateDownloads("app-1", "ios", "1.0.0", "stable", "update42", "normal"), 1);
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  assert.equal(getTotalUpdateDownloads("app-1", "ios", "1.0.0", "stable", "update42", "normal"), 2);
});

test("active users and downloads isolated per app", async () => {
  setupMetrics();
  await trackActiveUser("iso-active-a", "client1", "ios", "1.0.0", "stable", "update42");
  await trackActiveUser("iso-active-b", "client1", "ios", "1.0.0", "stable", "update42");
  assert.equal(getActiveUsers("iso-active-a", "ios", "1.0.0", "stable", "update42"), 1);
  assert.equal(getActiveUsers("iso-active-b", "ios", "1.0.0", "stable", "update42"), 1);

  trackUpdateDownload("iso-dl-a", "ios", "1.0.0", "stable", "update42", "normal");
  trackUpdateDownload("iso-dl-a", "ios", "1.0.0", "stable", "update42", "normal");
  trackUpdateDownload("iso-dl-b", "ios", "1.0.0", "stable", "update42", "normal");
  assert.equal(getTotalUpdateDownloads("iso-dl-a", "ios", "1.0.0", "stable", "update42", "normal"), 2);
  assert.equal(getTotalUpdateDownloads("iso-dl-b", "ios", "1.0.0", "stable", "update42", "normal"), 1);
});

test("prometheusHandler exposition", async () => {
  setupMetrics();
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  const handler = prometheusHandler();
  const res = await handler(new Request("http://x/metrics"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/plain; version=0.0.4; charset=utf-8");
  const body = await res.text();
  assert.ok(body.includes("update_downloads_total"), body);
  assert.ok(body.includes('appId="app-1"'), body);
  assert.ok(
    body.includes(
      "# HELP update_downloads_total Total number of update downloads per appId, platform, runtime version, branch and update\n" +
        "# TYPE update_downloads_total gauge\n" +
        'update_downloads_total{appId="app-1",platform="ios",runtime="1.0.0",branch="stable",update="update42",updateType="normal"} 1\n',
    ),
    body,
  );
  // Families sorted by name; only registered vecs gathered.
  const names = [...body.matchAll(/^# TYPE (\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(names, [...names].sort());
  assert.equal(names.length, 6);
});

test("oversized labels fold to other", async () => {
  setupMetrics();
  const longRuntime = "v".repeat(129);
  await trackActiveUser("fold-app", "client-1", "ios", longRuntime, "main", "update-1");
  assert.equal(getActiveUsers("fold-app", "ios", longRuntime, "main", "update-1"), 0);
  assert.equal(getActiveUsers("fold-app", "ios", "other", "main", "other"), 1);

  const longUpdate = "u".repeat(129);
  await trackUpdateErrorUsers("err-app", "client-1", "ios", "1.0.0", "main", longUpdate);
  assert.equal(
    metricValue(updateErrorUsersVec, { appId: "err-app", update: "^other$", runtime: "^other$" }),
    1,
  );
});

test("series count is capped", async () => {
  setupMetrics();
  for (let i = 0; i < 10100; i++) {
    await trackActiveUser("cap-app", "client-1", "ios", "1.0.0", "main", `update-${i}`);
  }
  assert.ok(activeUsersVec.series.size <= 10001, `series count ${activeUsersVec.series.size}`);
  assert.notEqual(getActiveUsers("cap-app", "ios", "other", "main", "other"), 0);
});

test("per-client tracking skipped when prometheus disabled", async () => {
  setupMetrics();
  const c = await getCache();
  if (c === null) throw new Error("cache not initialized");
  const key = "seen_users:disabled-metrics-app:main:ios:1.0.0:update-1";
  const errKey = "update_error_users:disabled-metrics-app:main:ios:1.0.0:update-1";

  env.set("PROMETHEUS_ENABLED", "false");
  await trackActiveUser("disabled-metrics-app", "client-a", "ios", "1.0.0", "main", "update-1");
  await trackUpdateErrorUsers("disabled-metrics-app", "client-a", "ios", "1.0.0", "main", "update-1");
  assert.equal(await c.scard(key), 0n);
  assert.equal(await c.scard(errKey), 0n);

  env.set("PROMETHEUS_ENABLED", "true");
  await trackActiveUser("disabled-metrics-app", "client-a", "ios", "1.0.0", "main", "update-1");
  assert.equal(await c.scard(key), 1n);
});

test("reset does not reset auth counters; registration is once-only", () => {
  setupMetrics();
  trackAuthThrottled("login");
  trackAuthFailure("login");
  const throttledBefore = metricValue(authThrottledVec, { scope: "login" });
  const failedBefore = metricValue(authFailedVec, { scope: "login" });
  assert.ok(throttledBefore >= 1 && failedBefore >= 1);

  // Go ResetMetricsForTest: limiters + four vecs recreated, auth vecs and
  // registration untouched. Re-registering without cleanup must fail.
  resetMetricsForTest();
  assert.equal(metricValue(authThrottledVec, { scope: "login" }), throttledBefore);
  assert.equal(metricValue(authFailedVec, { scope: "login" }), failedBefore);
  assert.equal(activeUsersVec.series.size, 0);
  assert.throws(() => initMetrics(), /duplicate metrics collector registration/);

  // Cleanup unregisters the current vecs; the previously registered
  // (pre-reset) vecs remain gathered, exactly as in Go.
  cleanupMetrics();
  const body = gatherMetrics();
  assert.ok(body.includes("active_users_total"), body);
});

test("trackUpdateDownload is not gated by PROMETHEUS_ENABLED", () => {
  setupMetrics();
  env.set("PROMETHEUS_ENABLED", "false");
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  assert.equal(getTotalUpdateDownloads("app-1", "ios", "1.0.0", "stable", "update42", "normal"), 1);
});
