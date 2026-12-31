import { goByteLength } from "../../stubs/go_stdlib.ts";
import { newGaugeVec, newCounterVec, mustRegister, unregister, promhttpHandler } from "../../stubs/prometheus.ts";
import { getCache, getEnv } from "../../stubs/cache_config.ts";

// A manifest request carries its runtime version and current update id in
// headers, so those two label values are whatever the client sent. Prometheus
// never drops a series once created, so an unbounded set of them is a remotely
// driven memory leak: maxSeriesPerMetric caps how many combinations a metric
// keeps, and maxLabelValueLen caps one value, since a header can be far larger
// than any real version or id.
const maxSeriesPerMetric = 10000;
const maxLabelValueLen = 128;
const overflowLabel = "other";

// seriesLimiter remembers the label combinations a metric already carries, so a
// new one can be refused once that metric is at capacity.
class seriesLimiter {
  seen: Set<string> | null = null;

  admit(key: string): boolean {
    if (this.seen?.has(key)) {
      return true;
    }
    if ((this.seen?.size ?? 0) >= maxSeriesPerMetric) {
      return false;
    }
    if (this.seen === null) {
      this.seen = new Set();
    }
    this.seen.add(key);
    return true;
  }

  reset(): void {
    this.seen = null;
  }
}

const activeUsersLimiter = new seriesLimiter();
const updateErrorUsersLimiter = new seriesLimiter();

// boundClientLabels folds the two client-supplied label values into
// overflowLabel when either is oversized or the metric is already at capacity.
// Callers must use the returned values for the cache key as well, so folded
// traffic shares one key instead of inventing one per request.
function boundClientLabels(limiter: seriesLimiter, appId: string, platform: string, runtime: string, branch: string, update: string): [string, string] {
  if (goByteLength(runtime) > maxLabelValueLen || goByteLength(update) > maxLabelValueLen) {
    return [overflowLabel, overflowLabel];
  }
  if (!limiter.admit([appId, platform, runtime, branch, update].join("\x00"))) {
    return [overflowLabel, overflowLabel];
  }
  return [runtime, update];
}

// All metrics are scoped by appId. In multi-app deployments (v2), two
// different apps can publish identically named branches / runtime versions,
// so we include appId in the label set AND in the Redis cache keys, if we
// didn't, the seen-users sets would merge across apps and skew the unique
// counts.
let activeUsersVec = newGaugeVec(
  { name: "active_users_total", help: "Total number of unique active users per appId, platform, runtime version, branch and update" },
  ["appId", "platform", "runtime", "branch", "update"],
);

let globalActiveUsersVec = newGaugeVec(
  { name: "global_active_users_total", help: "Total number of unique active users per appId and platform across all runtime versions, branches and updates" },
  ["appId", "platform"],
);

let updateDownloadsVec = newGaugeVec(
  { name: "update_downloads_total", help: "Total number of update downloads per appId, platform, runtime version, branch and update" },
  ["appId", "platform", "runtime", "branch", "update", "updateType"],
);

let updateErrorUsersVec = newGaugeVec(
  { name: "update_error_users_total", help: "Total number of users who encountered an error for a given appId, platform, runtime version, branch and update" },
  ["appId", "platform", "runtime", "branch", "update"],
);

// Authentication throttling (internal/ratelimit). The only label is the
// scope, a fixed set of five constants. Labelling by email or by client
// address is the first thing an operator will ask for and is exactly what
// must not happen: the cardinality is unbounded, so one credential-stuffing
// run invents a time series per address and takes the scrape down with it,
// and it writes personal data into a store rarely treated as holding any.
// Who was throttled is a question for the audit log, which records it.
let authThrottledVec = newCounterVec(
  { name: "auth_throttled_attempts_total", help: "Total number of authentication attempts refused because the subject was over its rate limit, per scope" },
  ["scope"],
);

// The denominator for the counter above. Without it a throttle count has no
// scale, and there is no telling a limit that is working from one set so
// low it is throttling ordinary mistyped passwords.
let authFailedVec = newCounterVec(
  { name: "auth_failed_attempts_total", help: "Total number of rejected authentication credentials counted against a rate limit, per scope" },
  ["scope"],
);

// TrackAuthThrottled counts one request refused by the rate limiter.
export function trackAuthThrottled(scope: string): void {
  authThrottledVec.withLabelValues(scope).inc();
}

// TrackAuthFailure counts one rejected credential.
export function trackAuthFailure(scope: string): void {
  authFailedVec.withLabelValues(scope).inc();
}

export function initMetrics(): void {
  mustRegister(activeUsersVec);
  mustRegister(updateDownloadsVec);
  mustRegister(updateErrorUsersVec);
  mustRegister(globalActiveUsersVec);
  mustRegister(authThrottledVec);
  mustRegister(authFailedVec);
}

export function cleanupMetrics(): void {
  unregister(activeUsersVec);
  unregister(updateDownloadsVec);
  unregister(updateErrorUsersVec);
  unregister(globalActiveUsersVec);
  unregister(authThrottledVec);
  unregister(authFailedVec);
}

export function trackUpdateErrorUsers(appId: string, clientId: string, platform: string, runtime: string, branch: string, update: string): void {
  if (!cardinalityMetricsEnabled()) {
    return;
  }
  let computedUpdate = update;
  if (computedUpdate === "") {
    computedUpdate = "unknown";
  }
  if (appId === "" || clientId === "" || platform === "" || runtime === "" || branch === "") {
    return;
  }
  // clientId is an unvalidated header, and it lands in a cache set, not a label.
  if (goByteLength(clientId) > maxLabelValueLen) {
    return;
  }
  [runtime, computedUpdate] = boundClientLabels(updateErrorUsersLimiter, appId, platform, runtime, branch, computedUpdate);
  const resolvedCache = getCache();
  const key = `update_error_users:${appId}:${branch}:${platform}:${runtime}:${computedUpdate}`;
  const ttl = 600;

  try { resolvedCache.sadd(key, [clientId], ttl); } catch { /* ignored */ }

  let count: bigint;
  try { count = resolvedCache.scard(key); } catch { return; }
  updateErrorUsersVec.withLabelValues(appId, platform, runtime, branch, computedUpdate).set(Number(count));
}

// cardinalityMetricsEnabled reports whether per-client tracking should run;
// read live because tests toggle PROMETHEUS_ENABLED between cases.
function cardinalityMetricsEnabled(): boolean {
  return getEnv("PROMETHEUS_ENABLED") === "true";
}

export function trackActiveUser(appId: string, clientId: string, platform: string, runtime: string, branch: string, update: string): void {
  if (!cardinalityMetricsEnabled()) {
    return;
  }
  if (appId === "" || clientId === "" || platform === "" || branch === "" || update === "" || runtime === "") {
    return;
  }
  if (goByteLength(clientId) > maxLabelValueLen) {
    return;
  }
  [runtime, update] = boundClientLabels(activeUsersLimiter, appId, platform, runtime, branch, update);

  const resolvedCache = getCache();
  const activeUserKey = `seen_users:${appId}:${branch}:${platform}:${runtime}:${update}`;
  const ttl = 14400;

  try { resolvedCache.sadd(activeUserKey, [clientId], ttl); } catch { /* ignored */ }

  let count: bigint;
  try { count = resolvedCache.scard(activeUserKey); } catch { return; }
  activeUsersVec.withLabelValues(appId, platform, runtime, branch, update).set(Number(count));

  const globalActiveUserKey = `global_active_users:${appId}:${platform}`;
  try { resolvedCache.sadd(globalActiveUserKey, [clientId], ttl); } catch { /* ignored */ }
  try { count = resolvedCache.scard(globalActiveUserKey); } catch { return; }
  globalActiveUsersVec.withLabelValues(appId, platform).set(Number(count));
}

export function trackUpdateDownload(appId: string, platform: string, runtime: string, branch: string, update: string, updateType: string): void {
  if (appId === "" || update === "" || platform === "" || branch === "") {
    return;
  }
  updateDownloadsVec.withLabelValues(appId, platform, runtime, branch, update, updateType).inc();
}

export function prometheusHandler(): (request: Request) => Response {
  return promhttpHandler();
}

export function resetMetricsForTest(): void {
  activeUsersLimiter.reset();
  updateErrorUsersLimiter.reset();
  activeUsersVec = newGaugeVec(
    { name: "active_users_total", help: "Total number of unique active users per appId, platform, runtime version, branch and update" },
    ["appId", "platform", "runtime", "branch", "update"],
  );
  updateDownloadsVec = newGaugeVec(
    { name: "update_downloads_total", help: "Total number of update downloads per appId, platform, runtime version, branch and update" },
    ["appId", "platform", "runtime", "branch", "update", "updateType"],
  );
  updateErrorUsersVec = newGaugeVec(
    { name: "update_error_users_total", help: "Total number of users who encountered an error for a given appId, platform, runtime version, branch and update" },
    ["appId", "platform", "runtime", "branch", "update"],
  );
  globalActiveUsersVec = newGaugeVec(
    { name: "global_active_users_total", help: "Total number of unique active users per appId and platform across all runtime versions, branches and updates" },
    ["appId", "platform"],
  );
}
