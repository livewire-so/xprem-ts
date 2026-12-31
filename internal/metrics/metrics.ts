// Port of internal/metrics/metrics.go. The Prometheus client is a
// dependency decision, so the registry is explicit state in this file: the
// six vec collectors, registration-once semantics, and text exposition
// matching client_golang v1.20.5 / common v0.55.0 behavior: families with
// no series are omitted (an empty registry renders ""), families sort by
// name, label pairs render in alphabetical label-name order, series sort
// by their label values in that order, the negotiated Content-Type
// carries escaping=values by default, and Accept-Encoding gzip is honored.
// Recorded divergences: Go's default registry also exports go_* and
// process_* runtime metrics and promhttp.Handler adds
// promhttp_metric_handler_* instrumentation; this port exposes only the
// six vecs until a decision lands on reproducing those sets (PORTING.md
// section 14). Accept negotiation for protobuf/OpenMetrics and
// Accept-Encoding zstd are likewise not reproduced: the handler always
// serves text, gzip or identity.

import { getEnv } from "../../config/config.ts";
import { formatFloat, sprintf } from "../gostd/fmt.ts";
import { byteLength, stringCompare } from "../gostd/strings.ts";
import { getCache } from "../cache/cache.ts";
import { PortError } from "../types/errors.ts";

// A manifest request carries its runtime version and current update id in
// headers, so those two label values are whatever the client sent.
// Prometheus never drops a series once created, so an unbounded set of them
// is a remotely driven memory leak: maxSeriesPerMetric caps how many
// combinations a metric keeps, and maxLabelValueLen caps one value, since a
// header can be far larger than any real version or id.
export const maxSeriesPerMetric = 10000;
export const maxLabelValueLen = 128;
export const overflowLabel = "other";

// seriesLimiter remembers the label combinations a metric already carries,
// so a new one can be refused once that metric is at capacity.
export class SeriesLimiter {
  seen: Set<string> | null = null;

  admit(key: string): boolean {
    if (this.seen !== null && this.seen.has(key)) {
      return true;
    }
    if ((this.seen?.size ?? 0) >= maxSeriesPerMetric) {
      return false;
    }
    if (this.seen === null) {
      this.seen = new Set<string>();
    }
    this.seen.add(key);
    return true;
  }

  reset(): void {
    this.seen = null;
  }
}

export const activeUsersLimiter = new SeriesLimiter();
export const updateErrorUsersLimiter = new SeriesLimiter();

// boundClientLabels folds the two client-supplied label values into
// overflowLabel when either is oversized or the metric is already at
// capacity. Callers must use the returned values for the cache key as well,
// so folded traffic shares one key instead of inventing one per request.
export function boundClientLabels(
  limiter: SeriesLimiter,
  appId: string,
  platform: string,
  runtime: string,
  branch: string,
  update: string,
): [string, string] {
  if (byteLength(runtime) > maxLabelValueLen || byteLength(update) > maxLabelValueLen) {
    return [overflowLabel, overflowLabel];
  }
  // JSON tuple key, not Go's "\x00" join: a label value containing NUL
  // (unreachable through HTTP headers in Go, reachable here) must not
  // collide two distinct tuples onto one limiter entry.
  if (!limiter.admit(JSON.stringify([appId, platform, runtime, branch, update]))) {
    return [overflowLabel, overflowLabel];
  }
  return [runtime, update];
}

export interface MetricSeries {
  labelValues: string[];
  value: number;
}

// GaugeVec and CounterVec are the prometheus vec surface this package
// uses: series keyed by the full label-value tuple, created on first use
// and never dropped.
export class GaugeVec {
  readonly name: string;
  readonly help: string;
  readonly labelNames: string[];
  readonly series = new Map<string, MetricSeries>();

  constructor(name: string, help: string, labelNames: string[]) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
  }

  withLabelValues(...labelValues: string[]): {
    set(value: number): void;
    inc(): void;
  } {
    const found = seriesFor(this, labelValues);
    return {
      set(value: number): void {
        found.value = value;
      },
      inc(): void {
        found.value += 1;
      },
    };
  }
}

export class CounterVec {
  readonly name: string;
  readonly help: string;
  readonly labelNames: string[];
  readonly series = new Map<string, MetricSeries>();

  constructor(name: string, help: string, labelNames: string[]) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
  }

  withLabelValues(...labelValues: string[]): { inc(): void } {
    const found = seriesFor(this, labelValues);
    return {
      inc(): void {
        found.value += 1;
      },
    };
  }
}

type Vec = GaugeVec | CounterVec;

function seriesFor(vec: Vec, labelValues: string[]): MetricSeries {
  if (labelValues.length !== vec.labelNames.length) {
    // Go panics in WithLabelValues on a cardinality mismatch.
    throw new PortError("inconsistent label cardinality");
  }
  // JSON tuple key: injective for arbitrary label values, where a
  // separator join collides when a value contains the separator.
  const key = JSON.stringify(labelValues);
  let found = vec.series.get(key);
  if (found === undefined) {
    found = { labelValues: [...labelValues], value: 0 };
    vec.series.set(key, found);
  }
  return found;
}

// All metrics are scoped by appId. In multi-app deployments (v2), two
// different apps can publish identically named branches / runtime versions,
// so we include appId in the label set AND in the Redis cache keys, if we
// didn't, the seen-users sets would merge across apps and skew the unique
// counts.
export let activeUsersVec = new GaugeVec(
  "active_users_total",
  "Total number of unique active users per appId, platform, runtime version, branch and update",
  ["appId", "platform", "runtime", "branch", "update"],
);

export let globalActiveUsersVec = new GaugeVec(
  "global_active_users_total",
  "Total number of unique active users per appId and platform across all runtime versions, branches and updates",
  ["appId", "platform"],
);

export let updateDownloadsVec = new GaugeVec(
  "update_downloads_total",
  "Total number of update downloads per appId, platform, runtime version, branch and update",
  ["appId", "platform", "runtime", "branch", "update", "updateType"],
);

export let updateErrorUsersVec = new GaugeVec(
  "update_error_users_total",
  "Total number of users who encountered an error for a given appId, platform, runtime version, branch and update",
  ["appId", "platform", "runtime", "branch", "update"],
);

// Authentication throttling (internal/ratelimit). The only label is the
// scope, a fixed set of five constants. Labelling by email or by client
// address is the first thing an operator will ask for and is exactly what
// must not happen: the cardinality is unbounded, so one credential-stuffing
// run invents a time series per address and takes the scrape down with it,
// and it writes personal data into a store rarely treated as holding any.
// Who was throttled is a question for the audit log, which records it.
export const authThrottledVec = new CounterVec(
  "auth_throttled_attempts_total",
  "Total number of authentication attempts refused because the subject was over its rate limit, per scope",
  ["scope"],
);

// The denominator for the counter above. Without it a throttle count has no
// scale, and there is no telling a limit that is working from one set so
// low it is throttling ordinary mistyped passwords.
export const authFailedVec = new CounterVec(
  "auth_failed_attempts_total",
  "Total number of rejected authentication credentials counted against a rate limit, per scope",
  ["scope"],
);

// The registry is explicit state: which vecs exposition gathers.
// Registration is once-only, like prometheus.MustRegister.
const registeredVecs = new Set<Vec>();

function mustRegister(vec: Vec): void {
  for (const registered of registeredVecs) {
    if (registered === vec || registered.name === vec.name) {
      throw new PortError(
        sprintf("duplicate metrics collector registration attempted: %s", vec.name),
      );
    }
  }
  registeredVecs.add(vec);
}

function unregister(vec: Vec): void {
  registeredVecs.delete(vec);
}

// trackAuthThrottled counts one request refused by the rate limiter.
export function trackAuthThrottled(scope: string): void {
  authThrottledVec.withLabelValues(scope).inc();
}

// trackAuthFailure counts one rejected credential.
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

// resetRegistryForTest drops every registration, the equivalent of the Go
// tests replacing prometheus.DefaultRegisterer with a fresh registry.
export function resetRegistryForTest(): void {
  registeredVecs.clear();
}

export function cleanupMetrics(): void {
  unregister(activeUsersVec);
  unregister(updateDownloadsVec);
  unregister(updateErrorUsersVec);
  unregister(globalActiveUsersVec);
  unregister(authThrottledVec);
  unregister(authFailedVec);
}

export async function trackUpdateErrorUsers(
  appId: string,
  clientId: string,
  platform: string,
  runtime: string,
  branch: string,
  update: string,
): Promise<void> {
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
  if (byteLength(clientId) > maxLabelValueLen) {
    return;
  }
  [runtime, computedUpdate] = boundClientLabels(
    updateErrorUsersLimiter,
    appId,
    platform,
    runtime,
    branch,
    computedUpdate,
  );
  const resolvedCache = await requireCache();
  const key = sprintf(
    "update_error_users:%s:%s:%s:%s:%s",
    appId,
    branch,
    platform,
    runtime,
    computedUpdate,
  );
  const ttl = 600;

  try {
    await resolvedCache.sadd(key, [clientId], ttl);
  } catch {
    // Go discards the Sadd error.
  }

  let count: bigint;
  try {
    count = await resolvedCache.scard(key);
  } catch {
    return;
  }
  updateErrorUsersVec
    .withLabelValues(appId, platform, runtime, branch, computedUpdate)
    .set(Number(count));
}

// cardinalityMetricsEnabled reports whether per-client tracking should run;
// read live because tests toggle PROMETHEUS_ENABLED between cases.
export function cardinalityMetricsEnabled(): boolean {
  return getEnv("PROMETHEUS_ENABLED") === "true";
}

export async function trackActiveUser(
  appId: string,
  clientId: string,
  platform: string,
  runtime: string,
  branch: string,
  update: string,
): Promise<void> {
  if (!cardinalityMetricsEnabled()) {
    return;
  }
  if (appId === "" || clientId === "" || platform === "" || branch === "" || update === "" || runtime === "") {
    return;
  }
  if (byteLength(clientId) > maxLabelValueLen) {
    return;
  }
  [runtime, update] = boundClientLabels(activeUsersLimiter, appId, platform, runtime, branch, update);

  const resolvedCache = await requireCache();
  const activeUserKey = sprintf("seen_users:%s:%s:%s:%s:%s", appId, branch, platform, runtime, update);
  const ttl = 14400;

  try {
    await resolvedCache.sadd(activeUserKey, [clientId], ttl);
  } catch {
    // Go discards the Sadd error.
  }

  let count: bigint;
  try {
    count = await resolvedCache.scard(activeUserKey);
  } catch {
    return;
  }
  activeUsersVec.withLabelValues(appId, platform, runtime, branch, update).set(Number(count));

  const globalActiveUserKey = sprintf("global_active_users:%s:%s", appId, platform);
  try {
    await resolvedCache.sadd(globalActiveUserKey, [clientId], ttl);
  } catch {
    // Go discards the Sadd error.
  }
  try {
    count = await resolvedCache.scard(globalActiveUserKey);
  } catch {
    return;
  }
  globalActiveUsersVec.withLabelValues(appId, platform).set(Number(count));
}

export function trackUpdateDownload(
  appId: string,
  platform: string,
  runtime: string,
  branch: string,
  update: string,
  updateType: string,
): void {
  if (appId === "" || update === "" || platform === "" || branch === "") {
    return;
  }
  updateDownloadsVec.withLabelValues(appId, platform, runtime, branch, update, updateType).inc();
}

// requireCache resolves the process cache. A null cache means construction
// already failed for an earlier caller (sync.Once semantics); Go would
// panic calling a method on the nil interface, so this throws instead of
// silently dropping the observation.
async function requireCache() {
  const resolved = await getCache();
  if (resolved === null) {
    throw new PortError("metrics: cache is not initialized");
  }
  return resolved;
}

function escapeLabelValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

function escapeHelp(help: string): string {
  return help.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
}

// writeFloat mirrors expfmt's: 0 renders "0" even for -0 (f == 0 in Go),
// everything else is strconv.AppendFloat 'g' -1, which gostd formatFloat
// reproduces.
function writeFloat(value: number): string {
  return value === 0 ? "0" : formatFloat(value);
}

// gatherMetrics renders the registered vecs in Prometheus text exposition
// format, matching client_golang's Gather + expfmt text encoder:
// families sorted by name bytewise, a family with no series omitted
// entirely (vec Collect sends nothing, so an empty registry renders ""),
// label pairs in alphabetical label-name order (value.go sorts them),
// and series sorted by label values in that alphabetical order
// (internal.MetricSorter), all bytewise.
export function gatherMetrics(): string {
  const vecs = [...registeredVecs].sort((a, b) => stringCompare(a.name, b.name));
  let out = "";
  for (const vec of vecs) {
    if (vec.series.size === 0) {
      continue;
    }
    out += `# HELP ${vec.name} ${escapeHelp(vec.help)}\n`;
    out += `# TYPE ${vec.name} ${vec instanceof CounterVec ? "counter" : "gauge"}\n`;
    const labelOrder = vec.labelNames
      .map((name, i) => i)
      .sort((a, b) => stringCompare(vec.labelNames[a], vec.labelNames[b]));
    const series = [...vec.series.values()].sort((a, b) => {
      for (const i of labelOrder) {
        const cmp = stringCompare(a.labelValues[i], b.labelValues[i]);
        if (cmp !== 0) return cmp;
      }
      return 0;
    });
    for (const s of series) {
      const labels = labelOrder
        .map((i) => `${vec.labelNames[i]}="${escapeLabelValue(s.labelValues[i])}"`)
        .join(",");
      out += `${vec.name}{${labels}} ${writeFloat(s.value)}\n`;
    }
  }
  return out;
}

interface AcceptClause {
  type: string;
  subtype: string;
  q: number;
  params: Map<string, string>;
}

// parseAccept mirrors goautoneg.ParseAccept as expfmt.Negotiate uses it:
// comma clauses, type/subtype, ;-params, q defaulting to 1 and to 0 when
// unparseable, sorted by q descending then specificity. Matching is
// case-sensitive, as in Go.
function parseAccept(header: string): AcceptClause[] {
  const clauses: AcceptClause[] = [];
  for (const part of header.split(",")) {
    const segments = part.split(";");
    const mediaType = segments[0].trim();
    const slash = mediaType.indexOf("/");
    let type: string;
    let subtype: string;
    if (slash < 0) {
      if (mediaType !== "*") continue;
      type = "*";
      subtype = "*";
    } else {
      type = mediaType.slice(0, slash).trim();
      subtype = mediaType.slice(slash + 1).trim();
      if (subtype.includes("/")) continue;
    }
    const clause: AcceptClause = { type, subtype, q: 1, params: new Map() };
    for (const segment of segments.slice(1)) {
      const eq = segment.indexOf("=");
      if (eq < 0) continue;
      const name = segment.slice(0, eq).trim();
      const value = segment.slice(eq + 1).trim();
      if (value.includes("=")) continue;
      if (name === "q") {
        const q = Number(value);
        clause.q = Number.isNaN(q) ? 0 : q;
      } else {
        clause.params.set(name, value);
      }
    }
    clauses.push(clause);
  }
  // Array.prototype.sort is stable, as the clause order breaks ties.
  clauses.sort((a, b) => {
    if (a.q !== b.q) return b.q - a.q;
    if ((a.type === "*") !== (b.type === "*")) return a.type === "*" ? 1 : -1;
    if ((a.subtype === "*") !== (b.subtype === "*")) return a.subtype === "*" ? 1 : -1;
    return 0;
  });
  return clauses;
}

const escapingSchemes = new Set(["allow-utf-8", "underscores", "dots", "values"]);

// negotiateContentType mirrors expfmt.Negotiate for the text format: the
// escaping parameter of each clause examined (in q order) updates the
// scheme when valid, the default scheme is values, and the result is
// always the text Content-Type. Protobuf/OpenMetrics clauses do not
// match here (recorded divergence in the file header), so scanning
// continues past them where Go would return that format.
function negotiateContentType(accept: string | null): string {
  let escaping = "values";
  if (accept !== null) {
    for (const clause of parseAccept(accept)) {
      const param = clause.params.get("escaping");
      if (param !== undefined && escapingSchemes.has(param)) {
        escaping = param;
      }
      const version = clause.params.get("version");
      if (
        clause.type === "text" &&
        clause.subtype === "plain" &&
        (version === undefined || version === "0.0.4")
      ) {
        break;
      }
    }
  }
  return `text/plain; version=0.0.4; charset=utf-8; escaping=${escaping}`;
}

// parseAcceptEncoding mirrors gddo header.ParseAccept: token specs with
// an optional ;q=quality (0, 0.xxx, 1, 1.000 forms only). A malformed
// spec stops parsing the rest of the header, as Go's continue loop does
// for a single header line.
function parseAcceptEncoding(header: string): { value: string; q: number }[] {
  const specs: { value: string; q: number }[] = [];
  let rest = header;
  const tokenChar = /[!#$%&'*+\-.^_`|~0-9A-Za-z/]/;
  for (;;) {
    rest = rest.replace(/^[ \t\r\n]+/, "");
    let i = 0;
    while (i < rest.length && tokenChar.test(rest[i])) i++;
    if (i === 0) break;
    const value = rest.slice(0, i);
    rest = rest.slice(i).replace(/^[ \t\r\n]+/, "");
    let q = 1;
    if (rest.startsWith(";")) {
      rest = rest.slice(1).replace(/^[ \t\r\n]+/, "");
      if (!rest.startsWith("q=")) break;
      const match = /^(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)/.exec(rest.slice(2));
      if (match === null) break;
      q = Number(match[1]);
      rest = rest.slice(2 + match[1].length);
    }
    specs.push({ value, q });
    rest = rest.replace(/^[ \t\r\n]+/, "");
    if (!rest.startsWith(",")) break;
    rest = rest.slice(1);
  }
  return specs;
}

// negotiateContentEncoding mirrors promhttp's negotiateEncodingWriter
// over the offers this port serves (identity, gzip; zstd is a recorded
// divergence): the first offer reaching the highest q wins, "*" matches
// any offer (so a bare "*" selects identity, the first offer), and a
// best q of 0 falls back to identity with no Content-Encoding header,
// which is what Go's error path produces.
function negotiateContentEncoding(acceptEncoding: string | null): "identity" | "gzip" {
  if (acceptEncoding === null) return "identity";
  const specs = parseAcceptEncoding(acceptEncoding);
  let best: "identity" | "gzip" = "identity";
  let bestQ = -1;
  for (const offer of ["identity", "gzip"] as const) {
    for (const spec of specs) {
      if (spec.q > bestQ && (spec.value === "*" || spec.value === offer)) {
        bestQ = spec.q;
        best = offer;
      }
    }
  }
  return bestQ === 0 ? "identity" : best;
}

async function gzipBody(body: string): Promise<ArrayBuffer | null> {
  // CompressionStream is web-standard on Node/Bun/Workers/Deno. Where a
  // runtime lacks it, the handler serves identity instead of failing the
  // scrape; that platform boundary is recorded in the file header.
  if (typeof CompressionStream === "undefined") {
    return null;
  }
  const stream = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

export function prometheusHandler(): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const body = gatherMetrics();
    const headers: Record<string, string> = {
      "Content-Type": negotiateContentType(request.headers.get("accept")),
    };
    if (negotiateContentEncoding(request.headers.get("accept-encoding")) === "gzip") {
      const compressed = await gzipBody(body);
      if (compressed !== null) {
        headers["Content-Encoding"] = "gzip";
        return new Response(compressed, { status: 200, headers });
      }
    }
    return new Response(body, { status: 200, headers });
  };
}

// resetMetricsForTest reproduces Go's reset semantics exactly: the two
// series limiters and the four cardinality vecs are recreated, the auth
// counters are NOT reset (their values persist), and registration is not
// touched, so recreated vecs stay unregistered until initMetrics and any
// previously registered vecs remain registered.
export function resetMetricsForTest(): void {
  activeUsersLimiter.reset();
  updateErrorUsersLimiter.reset();
  activeUsersVec = new GaugeVec(
    "active_users_total",
    "Total number of unique active users per appId, platform, runtime version, branch and update",
    ["appId", "platform", "runtime", "branch", "update"],
  );
  updateDownloadsVec = new GaugeVec(
    "update_downloads_total",
    "Total number of update downloads per appId, platform, runtime version, branch and update",
    ["appId", "platform", "runtime", "branch", "update", "updateType"],
  );
  updateErrorUsersVec = new GaugeVec(
    "update_error_users_total",
    "Total number of users who encountered an error for a given appId, platform, runtime version, branch and update",
    ["appId", "platform", "runtime", "branch", "update"],
  );
  globalActiveUsersVec = new GaugeVec(
    "global_active_users_total",
    "Total number of unique active users per appId and platform across all runtime versions, branches and updates",
    ["appId", "platform"],
  );
}
