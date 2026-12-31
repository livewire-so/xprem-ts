// Port of internal/metrics/metrics_test.go. The Go setup swaps in a fresh
// Prometheus registry, resets, and re-registers; the equivalent here is
// cleanup + reset + init against the explicit registry state. The cache is
// reset per setup for determinism (Go leaves set state across tests and
// uses unique app ids; those ids are kept).
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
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
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetCacheForTest();
  initCache({ clock: new FakeClock(), version: "development" });
  resetRegistryForTest();
  resetMetricsForTest();
  // Test isolation only: Go leaves auth counter values across tests and
  // reads them back; exposition assertions here need a known body. The
  // reset-semantics test asserts persistence across resetMetricsForTest
  // within itself, which this does not mask.
  authThrottledVec.series.clear();
  authFailedVec.series.clear();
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

test("prometheusHandler exposition matches client_golang", async () => {
  setupMetrics();
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  const handler = prometheusHandler();
  const res = await handler(new Request("http://x/metrics"));
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("content-type"),
    "text/plain; version=0.0.4; charset=utf-8; escaping=values",
  );
  const body = await res.text();
  // Exact body: only the family with series appears (the other five
  // registered vecs are empty and client_golang omits them), and label
  // pairs render in alphabetical label-name order, not declaration order.
  assert.equal(
    body,
    "# HELP update_downloads_total Total number of update downloads per appId, platform, runtime version, branch and update\n" +
      "# TYPE update_downloads_total gauge\n" +
      'update_downloads_total{appId="app-1",branch="stable",platform="ios",runtime="1.0.0",update="update42",updateType="normal"} 1\n',
  );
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
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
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
  // The pre-reset update_downloads vec is still registered and gathered
  // with its series; empty families are omitted, so no active_users.
  assert.ok(body.includes('update_downloads_total{appId="app-1"'), body);
  assert.ok(!body.includes("active_users_total"), body);
});

test("trackUpdateDownload is not gated by PROMETHEUS_ENABLED", () => {
  setupMetrics();
  env.set("PROMETHEUS_ENABLED", "false");
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  assert.equal(getTotalUpdateDownloads("app-1", "ios", "1.0.0", "stable", "update42", "normal"), 1);
});

test("empty registry renders empty body; series-only families", async () => {
  setupMetrics();
  // All six vecs registered, none has series: client_golang Gather
  // returns no families and the handler body is "".
  assert.equal(gatherMetrics(), "");
  const res = await prometheusHandler()(new Request("http://x/metrics"));
  assert.equal(await res.text(), "");
  assert.equal(
    res.headers.get("content-type"),
    "text/plain; version=0.0.4; charset=utf-8; escaping=values",
  );

  trackAuthThrottled("login");
  const body = gatherMetrics();
  assert.equal(
    body,
    "# HELP auth_throttled_attempts_total Total number of authentication attempts refused because the subject was over its rate limit, per scope\n" +
      "# TYPE auth_throttled_attempts_total counter\n" +
      'auth_throttled_attempts_total{scope="login"} 1\n',
  );
});

test("series sort by alphabetical label tuple, families by name", () => {
  setupMetrics();
  // Same appId; branch decides before platform in alphabetical label
  // order (appId, branch, platform, ...), unlike declaration order
  // (appId, platform, runtime, branch, ...) where platform would decide.
  trackUpdateDownload("app-1", "ios", "1.0.0", "alpha", "u1", "normal");
  trackUpdateDownload("app-1", "android", "1.0.0", "beta", "u1", "normal");
  trackAuthFailure("login");
  const body = gatherMetrics();
  const lines = body.trimEnd().split("\n");
  assert.deepEqual(lines, [
    "# HELP auth_failed_attempts_total Total number of rejected authentication credentials counted against a rate limit, per scope",
    "# TYPE auth_failed_attempts_total counter",
    'auth_failed_attempts_total{scope="login"} 1',
    "# HELP update_downloads_total Total number of update downloads per appId, platform, runtime version, branch and update",
    "# TYPE update_downloads_total gauge",
    'update_downloads_total{appId="app-1",branch="alpha",platform="ios",runtime="1.0.0",update="u1",updateType="normal"} 1',
    'update_downloads_total{appId="app-1",branch="beta",platform="android",runtime="1.0.0",update="u1",updateType="normal"} 1',
  ]);
});

test("label values escape and -0 renders 0; NUL tuples do not collide", () => {
  setupMetrics();
  trackAuthThrottled('a"b\\c\nd');
  assert.ok(gatherMetrics().includes('auth_throttled_attempts_total{scope="a\\"b\\\\c\\nd"} 1'));

  // Distinct tuples whose NUL-join would collide stay distinct series.
  updateDownloadsVec.withLabelValues("a\x00b", "ios", "1", "main", "u", "normal").inc();
  updateDownloadsVec.withLabelValues("a", "b\x00ios", "1", "main", "u", "normal").inc();
  assert.equal(updateDownloadsVec.series.size, 2);

  globalActiveUsersVec.withLabelValues("app-1", "ios").set(-0);
  assert.ok(gatherMetrics().includes('global_active_users_total{appId="app-1",platform="ios"} 0\n'));
});

test("handler gzip negotiation follows promhttp", async () => {
  setupMetrics();
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  const handler = prometheusHandler();
  const plain = await (await handler(new Request("http://x/metrics"))).text();

  const gz = await handler(
    new Request("http://x/metrics", { headers: { "accept-encoding": "gzip" } }),
  );
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  const compressed = new Uint8Array(await gz.arrayBuffer());
  assert.deepEqual([...compressed.slice(0, 2)], [0x1f, 0x8b]);
  const roundTrip = await new Response(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).text();
  assert.equal(roundTrip, plain);

  // q values decide; "*" matches identity first; gzip;q=0 refuses gzip.
  for (const [header, expected] of [
    ["gzip;q=0", null],
    ["*", null],
    ["identity;q=0.8, gzip;q=0.5", null],
    ["gzip;q=0.5, identity;q=0.8", null],
    ["deflate, gzip", "gzip"],
    ["gzip, identity;q=0.5", "gzip"],
    ["zstd", null],
  ] as const) {
    const res = await handler(
      new Request("http://x/metrics", { headers: { "accept-encoding": header } }),
    );
    assert.equal(res.headers.get("content-encoding"), expected, header);
    await res.arrayBuffer();
  }
});

test("handler content-type escaping negotiation", async () => {
  setupMetrics();
  const handler = prometheusHandler();
  const cases: [string | undefined, string][] = [
    [undefined, "escaping=values"],
    ["*/*", "escaping=values"],
    ["text/plain;version=0.0.4;escaping=allow-utf-8", "escaping=allow-utf-8"],
    ["text/plain;escaping=dots;q=0.9, text/plain;q=0.1", "escaping=dots"],
    ["text/plain;escaping=bogus", "escaping=values"],
  ];
  for (const [accept, suffix] of cases) {
    const res = await handler(
      new Request("http://x/metrics", {
        headers: accept === undefined ? {} : { accept },
      }),
    );
    assert.equal(
      res.headers.get("content-type"),
      `text/plain; version=0.0.4; charset=utf-8; ${suffix}`,
      accept,
    );
    await res.text();
  }
});
