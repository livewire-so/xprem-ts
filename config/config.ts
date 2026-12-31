// Port of config/config.go.
// Env and logging are injected at bootstrap. Defaults capture PORT before dotenv.
// Local IP and float parsers cover the gostd net.ParseIP/IP.String and
// strconv.ParseFloat gaps.

import { sprintf } from "../internal/gostd/fmt.ts";
import { parseUrl } from "../internal/gostd/net_url.ts";
import { atoi, INT64_MAX, parseBool, strconvParseInt } from "../internal/gostd/strconv.ts";
import { trimRight } from "../internal/gostd/strings.ts";
import { PortError } from "../internal/types/errors.ts";

export type EnvLookup = (key: string) => string;

export interface ConfigLogger {
  printf(format: string, ...args: unknown[]): void;
  fatalf(format: string, ...args: unknown[]): never;
}

export function validateStorageMode(storageMode: string): boolean {
  return storageMode === "local" || storageMode === "s3" || storageMode === "gcs" || storageMode === "azure";
}

export function getPort(): string {
  const port = getEnv("PORT");
  return port === "" ? "3000" : port;
}

// getBindAddress returns the address the API server listens on
// (BIND_TO_ADDRESS). The default 0.0.0.0 accepts traffic on every interface.
// Set it to 127.0.0.1 to keep the server on the
// loopback interface, for example behind a reverse proxy on the same host.
export function getBindAddress(): string {
  const bindToAddress = getEnv("BIND_TO_ADDRESS");

  const bindAddress = parseIpCanonical(bindToAddress);

  if (bindAddress === null) {
    return logger.fatalf("Invalid BIND_TO_ADDRESS set; must be a valid IP");
  }

  return bindAddress;
}

export function getDbUrl(): string {
  return getEnv("DB_URL");
}

export function isDbMode(): boolean {
  return getDbUrl() !== "";
}

// getClickHouseUrl returns the ClickHouse DSN the Observe feature persists
// telemetry through (e.g. clickhouse://user:password@host:9000/database).
// Empty means Observe (identity included) is not enabled.
export function getClickHouseUrl(): string {
  return getEnv("CLICKHOUSE_URL");
}

// isDeviceTelemetryDisabled reports whether the operator turned off every
// recording made about a device: the manifest check-ins that populate the
// Postgres registry (device_identity and the update-health tables it feeds),
// the identity ops and the telemetry rows the Observe SDK dispatches, and the
// ClickHouse connection those rows would land in. It is the privacy switch a
// deployment flips when it wants to serve updates and collect nothing about
// who receives them.
//
// It disables COLLECTION, not the schema: the tables stay, and whatever was
// recorded before the switch stays with them. Deleting it is the operator's
// call, not a boot side effect.
export function isDeviceTelemetryDisabled(): boolean {
  return parseBoolOrFalse(getEnv("DISABLE_DEVICE_TELEMETRY"));
}

export function isServerTelemetryDisabled(): boolean {
  return parseBoolOrFalse(getEnv("DISABLE_TELEMETRY"));
}

export function validateMasterKey(): void {
  const awsKeyId = getEnv("AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID");
  const localKey = getEnv("DB_KEYS_MASTER_KEY_B64");
  if (awsKeyId === "" && localKey === "") {
    throw new PortError("Neither AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID nor DB_KEYS_MASTER_KEY_B64 is set: DB mode requires a master key to seal the per-app Expo signing keys stored in Postgres. Generate one with `openssl rand -base64 32`");
  }
  if (awsKeyId !== "" && localKey !== "") {
    logger.printf("Both AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID and DB_KEYS_MASTER_KEY_B64 are set; please set only one");
    throw new PortError("Both AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID and DB_KEYS_MASTER_KEY_B64 are set; please set only one");
  }
}

export function validateBucketParams(storageMode: string): boolean {
  switch (storageMode) {
    case "s3": {
      const bucketName = getEnv("S3_BUCKET_NAME");
      if (bucketName === "") {
        logger.printf("S3_BUCKET_NAME not set");
        return false;
      }
      const region = getEnv("AWS_REGION");
      if (region === "") {
        logger.printf("AWS_REGION not set");
        return false;
      }
      break;
    }
    case "gcs": {
      const bucketName = getEnv("GCS_BUCKET_NAME");
      if (bucketName === "") {
        logger.printf("GCS_BUCKET_NAME not set");
        return false;
      }
      break;
    }
    case "azure":
      if (getEnv("AZURE_BLOB_CONTAINER_NAME") === "") {
        logger.printf("AZURE_BLOB_CONTAINER_NAME not set");
        return false;
      }
      if (getEnv("AZURE_STORAGE_ACCOUNT_NAME") === "") {
        logger.printf("AZURE_STORAGE_ACCOUNT_NAME not set");
        return false;
      }
      // The account key is required in every case: shared key auth is the
      // only supported mode and SAS URLs cannot be signed without it.
      if (getEnv("AZURE_STORAGE_ACCOUNT_KEY") === "") {
        logger.printf("AZURE_STORAGE_ACCOUNT_KEY not set");
        return false;
      }
      break;
    case "local":
      // Already handled by default values
      return true;
    default:
      return false;
  }
  return true;
}

export function validateBaseUrl(baseUrl: string): boolean {
  if (baseUrl === "" || !isValidUrlInternal(baseUrl)) {
    return false;
  }
  try {
    const parsed = parseUrl(baseUrl);
    // Paths are appended to BASE_URL, so a query or fragment would end up
    // before them.
    return parsed.rawQuery === "" && !parsed.forceQuery && parsed.fragment === "";
  } catch {
    return false;
  }
}

// baseUrl is BASE_URL without any trailing slash.
export function baseUrl(): string {
  return trimRight(getEnv("BASE_URL"), "/");
}

// serveFromSubPath reports whether the server itself serves under BASE_URL's
// path; when false the reverse proxy is expected to strip the prefix.
export function serveFromSubPath(): boolean {
  return getEnv("SERVE_FROM_SUB_PATH") === "true";
}

// publicPath is the path component of BASE_URL, empty when BASE_URL has none.
export function publicPath(): string {
  const url = baseUrl();
  let parsed: ReturnType<typeof parseUrl>;
  try {
    parsed = parseUrl(url);
  } catch {
    return "";
  }
  const p = trimRight(parsed.path, "/");
  if (p === "" || p === "/") {
    return "";
  }
  if (!p.startsWith("/")) {
    return "/" + p;
  }
  return p;
}

// publicHref is path as a root-relative URL under BASE_URL.
export function publicHref(path: string): string {
  if (path === "") {
    path = "/";
  }
  if (!path.startsWith("/")) {
    path = "/" + path;
  }
  return publicPath() + path;
}

let testMode = false;

export function isTestMode(): boolean {
  return testMode;
}

export function setTestModeForTest(v: boolean): void {
  testMode = v;
}

export function resolveDefaultBaseUrl(): string {
  const port = getenv("PORT");
  if (port === "") {
    return "http://localhost:3000";
  }
  return "http://localhost:" + port;
}

export function loadConfig(loadDotenv: () => boolean): void {
  if (!loadDotenv()) {
    logger.printf("No .env file found, continuing with runtime environment variables.");
  }
  const storageMode = getEnv("STORAGE_MODE");
  if (!validateStorageMode(storageMode)) {
    logger.fatalf("Invalid STORAGE_MODE: %s", storageMode);
  }
  const bucketParamsValid = validateBucketParams(storageMode);
  if (!bucketParamsValid) {
    logger.fatalf("Invalid bucket parameters");
  }
  const baseUrl = getEnv("BASE_URL");
  if (!validateBaseUrl(baseUrl)) {
    logger.fatalf("Invalid BASE_URL: %s", baseUrl);
  }
  const jwtSecret = getEnv("JWT_SECRET");
  if (jwtSecret === "") {
    logger.fatalf("JWT_SECRET not set");
  }
  try {
    parseBundleDiffingMaxBundleSize();
  } catch (err) {
    logger.fatalf("Invalid BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: %v", err);
  }
  try {
    parseBundleDiffingPatchMaxRatio();
  } catch (err) {
    logger.fatalf("Invalid BUNDLE_DIFFING_PATCH_MAX_RATIO: %v", err);
  }
  try {
    parseBundleDiffingPatchCacheSize();
  } catch (err) {
    logger.fatalf("Invalid BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: %v", err);
  }
  for (const key of ["OBSERVE_INGEST_LIMIT_PER_IP", "OBSERVE_INGEST_LIMIT_PER_APP"]) {
    try {
      parseLimit(getEnv(key));
    } catch (err) {
      logger.fatalf("Invalid %s: %v", key, err);
    }
  }
}

// isSourcemapUploadEnabled reports whether publishes store the bundle's source
// map alongside the update (UPLOAD_SOURCEMAPS=true, off by default).
export function isSourcemapUploadEnabled(): boolean {
  const enabled = parseBoolOrFalse(getEnv("UPLOAD_SOURCEMAPS"));
  return enabled && isDbMode();
}

// isBundleDiffingEnabled reports whether bundle patches are computed at
// publish and served to devices (BUNDLE_DIFFING=true, off by default).
export function isBundleDiffingEnabled(): boolean {
  const enabled = parseBoolOrFalse(getEnv("BUNDLE_DIFFING"));
  return enabled && isDbMode();
}

// isBundleDiffingCdnRedirect reports whether patch requests are redirected to
// the CDN instead of served by this server (BUNDLE_DIFFING_CDN_REDIRECT=true).
// The operator asserts that the CDN edge adds the im and expo-base-update-id
// response headers on the bsdiff objects; nothing here can check it.
export function isBundleDiffingCdnRedirect(): boolean {
  return parseBoolOrFalse(getEnv("BUNDLE_DIFFING_CDN_REDIRECT"));
}

// isPreventCdnRedirectionHeaderEnabled reports whether clients may force asset
// delivery through the server with prevent-cdn-redirection: true. It is off by
// default because enabling it lets any asset client bypass the configured CDN.
export function isPreventCdnRedirectionHeaderEnabled(): boolean {
  return parseBoolOrFalse(getEnv("ENABLE_PREVENT_CDN_REDIRECTION_HEADER"));
}

export function hideIpAddressInLogs(): boolean {
  return parseBoolOrFalse(getEnv("HIDE_IP_ADDRESS_IN_LOGS"));
}

// bundleDiffingMaxBundleSize is the largest launch asset, in bytes, a patch
// job loads in memory (BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB, default 64). A job
// peaks at about six times this size, and two jobs run at once.
export function bundleDiffingMaxBundleSize(): bigint {
  try {
    return parseBundleDiffingMaxBundleSize();
  } catch {
    return parseDefault("BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", parseMb, 0n);
  }
}

// bundleDiffingPatchMaxRatio is the largest patch worth storing, as a fraction
// of the gzipped bundle a full download would cost
// (BUNDLE_DIFFING_PATCH_MAX_RATIO in (0, 1], default 0.3).
export function bundleDiffingPatchMaxRatio(): number {
  try {
    return parseBundleDiffingPatchMaxRatio();
  } catch {
    return parseDefault("BUNDLE_DIFFING_PATCH_MAX_RATIO", parseRatio, 0);
  }
}

// bundleDiffingPatchCacheSize is how many bytes of patches the server keeps in
// memory (BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB, default 32, 0 keeps none).
export function bundleDiffingPatchCacheSize(): bigint {
  try {
    return parseBundleDiffingPatchCacheSize();
  } catch {
    return parseDefault("BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB", parseMb, 0n);
  }
}

export function parseBundleDiffingMaxBundleSize(): bigint {
  return parseMb(getEnv("BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB"));
}

export function parseBundleDiffingPatchCacheSize(): bigint {
  const value = getEnv("BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB");
  if (value === "0") {
    return 0n;
  }
  return parseMb(value);
}

export function parseBundleDiffingPatchMaxRatio(): number {
  return parseRatio(getEnv("BUNDLE_DIFFING_PATCH_MAX_RATIO"));
}

// observeIngestLimitPerIp is how many telemetry batches one address may send
// to one app per minute (OBSERVE_INGEST_LIMIT_PER_IP, default 120, 0 disables).
export function observeIngestLimitPerIp(): bigint {
  return limitOrDefault("OBSERVE_INGEST_LIMIT_PER_IP");
}

// observeIngestLimitPerApp is how many telemetry batches one app may receive
// per minute (OBSERVE_INGEST_LIMIT_PER_APP, default 6000, 0 disables).
export function observeIngestLimitPerApp(): bigint {
  return limitOrDefault("OBSERVE_INGEST_LIMIT_PER_APP");
}

export function limitOrDefault(key: string): bigint {
  const value = getEnv(key);
  try {
    return parseLimit(value);
  } catch {
    return parseDefault(key, parseLimit, 0n);
  }
}

export function parseLimit(value: string): bigint {
  const limit = atoi(value);
  if (limit < 0n) {
    throw new PortError(sprintf("%d is negative", limit));
  }
  return limit;
}

export function parseMb(value: string): bigint {
  const mb = strconvParseInt(value, 10, 64);
  if (mb <= 0n || mb > (INT64_MAX >> 20n)) {
    throw new PortError(sprintf("%d is not a usable number of megabytes", mb));
  }
  return mb << 20n;
}

export function parseRatio(value: string): number {
  const ratio = parseFloatGo(value);
  if (Number.isNaN(ratio) || ratio <= 0 || ratio > 1) {
    throw new PortError(sprintf("%v is not in (0, 1]", ratio));
  }
  return ratio;
}

function buildDefaultEnvValues(defaultBaseUrl: string): Map<string, string> {
  return new Map([
    ["LOCAL_BUCKET_BASE_PATH", "./updates"],
    ["STORAGE_MODE", "local"],
    ["BASE_URL", defaultBaseUrl],
    ["JWT_SECRET", ""],
    ["AWS_REGION", "eu-west-3"],
    ["AWS_BASE_ENDPOINT", ""],

    // Audit archive (ee/audit): opt-in periodic NDJSON export of the audit
    // log to a DEDICATED bucket/container/directory (per-provider name
    // variables, see ee/audit). Off by default:
    // writing to the operator's storage must be a choice.
    ["ARCHIVE_AUDIT_LOGS", "false"],
    ["AUDIT_LOGS_EXPORT_INTERVAL_SECONDS", "300"],
    ["LOCAL_AUDIT_LOGS_BASE_PATH", "./audit-logs"],

    // Audit log retention (ee/audit): about 1.5 years, matching EAS and the
    // 1-3 year industry norm. Purged rows are gone from Postgres; anything
    // longer lived belongs to the operator's own pipeline (database backups,
    // the audit stream once enabled).
    ["AUDIT_LOG_RETENTION_DAYS", "550"],

    // Bundle diffing (bsdiff patches between updates): off by default. Patches
    // are served by this server, not the CDN, so a patch is only kept when it
    // beats the gzipped bundle by a wide margin.
    ["BUNDLE_DIFFING", "false"],
    ["BUNDLE_DIFFING_CDN_REDIRECT", "false"],
    ["BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", "64"],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "0.3"],
    ["BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB", "32"],

    // Source map uploads: off by default. The maps land in their own store,
    // which may be the updates one when it is not publicly readable: a map
    // embeds the app's source code.
    ["UPLOAD_SOURCEMAPS", "false"],
    ["LOCAL_SOURCEMAPS_BASE_PATH", "./sourcemaps"],

    // Client-controlled CDN bypass: opt-in because every asset client can use
    // the header once it is enabled.
    ["ENABLE_PREVENT_CDN_REDIRECTION_HEADER", "false"],

    ["HIDE_IP_ADDRESS_IN_LOGS", "false"],

    // Telemetry ingestion budgets, in batches per minute. The SDK sends a few
    // batches each time the app goes to the background, so the per-app default
    // leaves room for about 100K monthly active users.
    ["OBSERVE_INGEST_LIMIT_PER_IP", "120"],
    ["OBSERVE_INGEST_LIMIT_PER_APP", "6000"],

    // Default address to bind to
    ["BIND_TO_ADDRESS", "0.0.0.0"],

    // Database connection defaults
    ["DB_URL", ""],
    ["DB_MAX_CONNS", "25"],
    ["DB_MIN_CONNS", "5"],
    ["DB_MAX_CONN_LIFETIME", "30m"],
    ["DB_MAX_CONN_IDLE_TIME", "5m"],
  ]);
}

const defaultLogger: ConfigLogger = {
  printf(format, ...args) {
    console.log(sprintf(format, ...args));
  },
  fatalf(format, ...args) {
    throw new PortError(sprintf(format, ...args));
  },
};

let envLookup: EnvLookup = () => "";
let logger = defaultLogger;

export let defaultEnvValues = buildDefaultEnvValues("http://localhost:3000");

export function initConfigDefaults(env: EnvLookup, configLogger = defaultLogger): void {
  envLookup = env;
  logger = configLogger;
  defaultEnvValues = buildDefaultEnvValues(resolveDefaultBaseUrl());
}

export function getEnv(key: string): string {
  const value = getenv(key);
  return value === "" ? defaultEnvValues.get(key) ?? "" : value;
}

export function getenv(key: string): string {
  return envLookup(key);
}

function parseBoolOrFalse(value: string): boolean {
  try {
    return parseBool(value);
  } catch {
    return false;
  }
}

function parseDefault<T>(key: string, parse: (value: string) => T, zero: T): T {
  try {
    return parse(defaultEnvValues.get(key) ?? "");
  } catch {
    return zero;
  }
}

// Integration replaces this helper with isValidUrl from ../internal/helpers/url.ts.
function isValidUrlInternal(value: string): boolean {
  try {
    const parsed = parseUrl(value);
    return parsed.scheme !== "" && parsed.host !== "";
  } catch {
    return false;
  }
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9][0-9]{0,2})(?![\s\S])/.test(part))) {
    return null;
  }
  const octets = parts.map(Number);
  return octets.some((octet) => octet > 255) ? null : octets;
}

function parseIpCanonical(value: string): string | null {
  const lastColon = value.lastIndexOf(":");
  if (lastColon < 0) {
    return parseIpv4(value)?.join(".") ?? null;
  }
  if (value.includes(".")) {
    const octets = parseIpv4(value.slice(lastColon + 1));
    if (octets === null) {
      return null;
    }
    const [a, b, c, d] = octets;
    value = value.slice(0, lastColon + 1) + (a * 256 + b).toString(16) + ":" + (c * 256 + d).toString(16);
  }

  const halves = value.split("::");
  if (halves.length > 2) {
    return null;
  }
  const [left, right] = halves;
  const prefix = left === "" ? [] : left.split(":");
  const suffix = right === undefined || right === "" ? [] : right.split(":");
  if ([...prefix, ...suffix].some((part) => !/^[0-9a-fA-F]{1,4}(?![\s\S])/.test(part))) {
    return null;
  }

  const missing = 8 - prefix.length - suffix.length;
  if (right === undefined ? missing !== 0 : missing < 1) {
    return null;
  }
  const words = [...prefix, ...Array<string>(missing).fill("0"), ...suffix].map((part) => Number("0x" + part));
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join(".");
  }

  // Compress the first longest run of at least two zero words.
  let bestStart = 0;
  let bestLength = 1;
  let runLength = 0;
  for (let i = 0; i < words.length; i++) {
    runLength = words[i] === 0 ? runLength + 1 : 0;
    if (runLength > bestLength) {
      bestStart = i - runLength + 1;
      bestLength = runLength;
    }
  }
  const hex = words.map((word) => word.toString(16));
  if (bestLength === 1) {
    return hex.join(":");
  }
  return hex.slice(0, bestStart).join(":") + "::" + hex.slice(bestStart + bestLength).join(":");
}

function parseFloatGo(value: string): number {
  const negative = value.startsWith("-");
  // Go accepts a sign before Inf/Infinity but not before NaN.
  if (/^nan(?![\s\S])/i.test(value)) {
    return NaN;
  }
  if (/^[+-]?inf(?:inity)?(?![\s\S])/i.test(value)) {
    return negative ? -Infinity : Infinity;
  }

  const decimal = /^[+-]?(?:[0-9](?:_?[0-9])*(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:e[+-]?[0-9](?:_?[0-9])*)?(?![\s\S])/i;
  const hex = /^[+-]?0x(?:_?([0-9a-f](?:_?[0-9a-f])*)(?:\.([0-9a-f](?:_?[0-9a-f])*)?)?|\.([0-9a-f](?:_?[0-9a-f])*))p([+-]?[0-9](?:_?[0-9])*)(?![\s\S])/i;
  const match = hex.exec(value);
  let result: number;
  if (match !== null) {
    const whole = (match[1] ?? "").replaceAll("_", "");
    const fraction = (match[2] ?? match[3] ?? "").replaceAll("_", "");
    const mantissa = BigInt("0x" + whole + fraction);
    const exponent = Number(match[4].replaceAll("_", "")) - 4 * fraction.length;
    const magnitude = hexFloat64(mantissa, exponent);
    result = negative ? -magnitude : magnitude;
  } else if (decimal.test(value)) {
    result = Number(value.replaceAll("_", ""));
  } else {
    throw new PortError(sprintf("strconv.ParseFloat: parsing %q: invalid syntax", value));
  }
  if (!Number.isFinite(result)) {
    throw new PortError(sprintf("strconv.ParseFloat: parsing %q: value out of range", value));
  }
  return result;
}

function hexFloat64(mantissa: bigint, exponent: number): number {
  if (mantissa === 0n) {
    return 0;
  }
  const topBit = mantissa.toString(2).length - 1;
  const topExponent = topBit + exponent;
  if (topExponent > 1023) {
    return Infinity;
  }
  if (topExponent < -1075) {
    return 0;
  }

  // Round once to the float64 significand, including at the subnormal boundary.
  const unitExponent = Math.max(topExponent - 52, -1074);
  const discardedBits = unitExponent - exponent;
  if (discardedBits > 0) {
    const shift = BigInt(discardedBits);
    const truncated = mantissa >> shift;
    const remainder = mantissa - (truncated << shift);
    const halfway = 1n << (shift - 1n);
    mantissa = truncated;
    if (remainder > halfway || (remainder === halfway && mantissa % 2n !== 0n)) {
      mantissa++;
    }
  } else {
    mantissa <<= BigInt(-discardedBits);
  }
  return Number(mantissa) * 2 ** unitExponent;
}
