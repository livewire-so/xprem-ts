export type Env = Readonly<Record<string, string | undefined>>;

export interface ConfigEnvironment {
  env: Env;
  defaultEnvValues: Record<string, string>;
}

export type Path = string | Uint8Array;

export interface ConfigDependencies {
  // TODO(port): godotenv reads .env and resolves interpolation against the current environment (G-22)
  loadDotEnv(env: Env): Env;
  // TODO(port): wire the MIT helpers.IsValidURL call (G-22)
  isValidUrl(str: string): boolean;
  // TODO(port): wire the flag.Lookup("test.v") presence check (G-22)
  lookupFlag(name: string): boolean;
  // TODO(port): supply Go log output, redaction, and fatal process exit (G-21 / G-22)
  log(message: string): void;
  fatal(message: string, exitCode: 1): never;
}

function validateStorageMode(storageMode: string): boolean {
  return storageMode === "local" || storageMode === "s3" || storageMode === "gcs" || storageMode === "azure";
}

export function getPort(config: ConfigEnvironment): string {
  let port = getEnv(config, "PORT");
  if (port === "") {
    port = "3000";
  }
  return port;
}

// getBindAddress returns the address the API server listens on
// (BIND_TO_ADDRESS). The default 0.0.0.0 accepts traffic on every interface.
// Set it to 127.0.0.1 to keep the server on the
// loopback interface, for example behind a reverse proxy on the same host.
export function getBindAddress(config: ConfigEnvironment, deps: Pick<ConfigDependencies, "fatal">): string {
  const bindToAddress = getEnv(config, "BIND_TO_ADDRESS");
  const bindAddress = parseIp(bindToAddress);
  if (bindAddress === null) {
    return deps.fatal("Invalid BIND_TO_ADDRESS set; must be a valid IP", 1);
  }
  return bindAddress;
}

export function getDbUrl(config: ConfigEnvironment): string {
  return getEnv(config, "DB_URL");
}

export function isDbMode(config: ConfigEnvironment): boolean {
  return getDbUrl(config) !== "";
}

// getClickHouseUrl returns the ClickHouse DSN the Observe feature persists
// telemetry through (e.g. clickhouse://user:password@host:9000/database).
// Empty means Observe (identity included) is not enabled.
export function getClickHouseUrl(config: ConfigEnvironment): string {
  return getEnv(config, "CLICKHOUSE_URL");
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
export function isDeviceTelemetryDisabled(config: ConfigEnvironment): boolean {
  const disabled = parseBool(getEnv(config, "DISABLE_DEVICE_TELEMETRY"));
  return disabled;
}

export function isServerTelemetryDisabled(config: ConfigEnvironment): boolean {
  const disabled = parseBool(getEnv(config, "DISABLE_TELEMETRY"));
  return disabled;
}

export function validateMasterKey(config: ConfigEnvironment, deps: Pick<ConfigDependencies, "log">): void {
  const awsKeyId = getEnv(config, "AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID");
  const localKey = getEnv(config, "DB_KEYS_MASTER_KEY_B64");
  if (awsKeyId === "" && localKey === "") {
    throw new ConfigError("Neither AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID nor DB_KEYS_MASTER_KEY_B64 is set: DB mode requires a master key to seal the per-app Expo signing keys stored in Postgres. Generate one with `openssl rand -base64 32`");
  }
  if (awsKeyId !== "" && localKey !== "") {
    deps.log("Both AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID and DB_KEYS_MASTER_KEY_B64 are set; please set only one");
    throw new ConfigError("Both AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID and DB_KEYS_MASTER_KEY_B64 are set; please set only one");
  }
}

function validateBucketParams(config: ConfigEnvironment, deps: Pick<ConfigDependencies, "log">, storageMode: string): boolean {
  switch (storageMode) {
    case "s3": {
      const bucketName = getEnv(config, "S3_BUCKET_NAME");
      if (bucketName === "") {
        deps.log("S3_BUCKET_NAME not set");
        return false;
      }
      const region = getEnv(config, "AWS_REGION");
      if (region === "") {
        deps.log("AWS_REGION not set");
        return false;
      }
      break;
    }
    case "gcs": {
      const bucketName = getEnv(config, "GCS_BUCKET_NAME");
      if (bucketName === "") {
        deps.log("GCS_BUCKET_NAME not set");
        return false;
      }
      break;
    }
    case "azure":
      if (getEnv(config, "AZURE_BLOB_CONTAINER_NAME") === "") {
        deps.log("AZURE_BLOB_CONTAINER_NAME not set");
        return false;
      }
      if (getEnv(config, "AZURE_STORAGE_ACCOUNT_NAME") === "") {
        deps.log("AZURE_STORAGE_ACCOUNT_NAME not set");
        return false;
      }
      // The account key is required in every case: shared key auth is the
      // only supported mode and SAS URLs cannot be signed without it.
      if (getEnv(config, "AZURE_STORAGE_ACCOUNT_KEY") === "") {
        deps.log("AZURE_STORAGE_ACCOUNT_KEY not set");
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

function validateBaseUrl(baseUrl: string, deps: Pick<ConfigDependencies, "isValidUrl">): boolean {
  if (baseUrl === "" || !deps.isValidUrl(baseUrl)) {
    return false;
  }
  const parsed = parseUrl(baseUrl);
  if (parsed === null) {
    return false;
  }
  // Paths are appended to BASE_URL, so a query or fragment would end up
  // before them.
  return parsed.rawQuery === "" && !parsed.forceQuery && parsed.fragment === "";
}

// baseUrl is BASE_URL without any trailing slash.
export function baseUrl(config: ConfigEnvironment): string {
  return getEnv(config, "BASE_URL").replace(/\/+$/, "");
}

// serveFromSubPath reports whether the server itself serves under BASE_URL's
// path; when false the reverse proxy is expected to strip the prefix.
export function serveFromSubPath(config: ConfigEnvironment): boolean {
  return getEnv(config, "SERVE_FROM_SUB_PATH") === "true";
}

// publicPath is the path component of BASE_URL, empty when BASE_URL has none.
export function publicPath(config: ConfigEnvironment): Path {
  const parsed = parseUrl(baseUrl(config));
  if (parsed === null) {
    return "";
  }
  if (parsed.path instanceof Uint8Array) {
    let end = parsed.path.length;
    while (parsed.path[end - 1] === 47) end--;
    const p = parsed.path.subarray(0, end);
    return p[0] === 47 ? p : joinPathBytes(Uint8Array.of(47), p);
  }
  const p = parsed.path.replace(/\/+$/, "");
  if (p === "" || p === "/") {
    return "";
  }
  if (!p.startsWith("/")) {
    return "/" + p;
  }
  return p;
}

// publicHref is path as a root-relative URL under BASE_URL.
export function publicHref(config: ConfigEnvironment, path: Path): Path {
  if (path instanceof Uint8Array) {
    const prefix = path[0] === 47 ? path : joinPathBytes(Uint8Array.of(47), path);
    return joinPathBytes(pathBytes(publicPath(config)), prefix);
  }
  if (path === "") {
    path = "/";
  }
  if (!path.startsWith("/")) {
    path = "/" + path;
  }
  const prefix = publicPath(config);
  return typeof prefix === "string" ? prefix + path : joinPathBytes(prefix, pathBytes(path));
}

export function isTestMode(deps: Pick<ConfigDependencies, "lookupFlag">): boolean {
  return deps.lookupFlag("test.v");
}

function resolveDefaultBaseUrl(env: Env): string {
  const port = readEnv(env, "PORT");
  if (port === "") {
    return "http://localhost:3000";
  }
  return "http://localhost:" + port;
}

export function loadConfig(config: ConfigEnvironment, deps: ConfigDependencies): void {
  try {
    const dotEnv = deps.loadDotEnv(config.env);
    const env = { ...config.env };
    for (const [key, value] of Object.entries(dotEnv)) {
      if (readEnvValue(env, key) === undefined && value !== undefined) {
        Object.defineProperty(env, key, { value, enumerable: true, writable: true, configurable: true });
      }
    }
    config.env = env;
  } catch {
    deps.log("No .env file found, continuing with runtime environment variables.");
  }
  const storageMode = getEnv(config, "STORAGE_MODE");
  if (!validateStorageMode(storageMode)) {
    return deps.fatal(`Invalid STORAGE_MODE: ${storageMode}`, 1);
  }
  const bucketParamsValid = validateBucketParams(config, deps, storageMode);
  if (!bucketParamsValid) {
    return deps.fatal("Invalid bucket parameters", 1);
  }
  const baseUrl = getEnv(config, "BASE_URL");
  if (!validateBaseUrl(baseUrl, deps)) {
    return deps.fatal(`Invalid BASE_URL: ${baseUrl}`, 1);
  }
  const jwtSecret = getEnv(config, "JWT_SECRET");
  if (jwtSecret === "") {
    return deps.fatal("JWT_SECRET not set", 1);
  }
  try {
    parseBundleDiffingMaxBundleSize(config);
  } catch (err) {
    return deps.fatal(`Invalid BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: ${errorText(err)}`, 1);
  }
  try {
    parseBundleDiffingPatchMaxRatio(config);
  } catch (err) {
    return deps.fatal(`Invalid BUNDLE_DIFFING_PATCH_MAX_RATIO: ${errorText(err)}`, 1);
  }
  try {
    parseBundleDiffingPatchCacheSize(config);
  } catch (err) {
    return deps.fatal(`Invalid BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: ${errorText(err)}`, 1);
  }
  for (const key of ["OBSERVE_INGEST_LIMIT_PER_IP", "OBSERVE_INGEST_LIMIT_PER_APP"]) {
    try {
      parseLimit(getEnv(config, key));
    } catch (err) {
      return deps.fatal(`Invalid ${key}: ${errorText(err)}`, 1);
    }
  }
}

// isSourcemapUploadEnabled reports whether publishes store the bundle's source
// map alongside the update (UPLOAD_SOURCEMAPS=true, off by default).
export function isSourcemapUploadEnabled(config: ConfigEnvironment): boolean {
  const enabled = parseBool(getEnv(config, "UPLOAD_SOURCEMAPS"));
  return enabled && isDbMode(config);
}

// isBundleDiffingEnabled reports whether bundle patches are computed at
// publish and served to devices (BUNDLE_DIFFING=true, off by default).
export function isBundleDiffingEnabled(config: ConfigEnvironment): boolean {
  const enabled = parseBool(getEnv(config, "BUNDLE_DIFFING"));
  return enabled && isDbMode(config);
}

// isBundleDiffingCdnRedirect reports whether patch requests are redirected to
// the CDN instead of served by this server (BUNDLE_DIFFING_CDN_REDIRECT=true).
// The operator asserts that the CDN edge adds the im and expo-base-update-id
// response headers on the bsdiff objects; nothing here can check it.
export function isBundleDiffingCdnRedirect(config: ConfigEnvironment): boolean {
  const enabled = parseBool(getEnv(config, "BUNDLE_DIFFING_CDN_REDIRECT"));
  return enabled;
}

// isPreventCdnRedirectionHeaderEnabled reports whether clients may force asset
// delivery through the server with prevent-cdn-redirection: true. It is off by
// default because enabling it lets any asset client bypass the configured CDN.
export function isPreventCdnRedirectionHeaderEnabled(config: ConfigEnvironment): boolean {
  const enabled = parseBool(getEnv(config, "ENABLE_PREVENT_CDN_REDIRECTION_HEADER"));
  return enabled;
}

export function hideIpAddressInLogs(config: ConfigEnvironment): boolean {
  const hidden = parseBool(getEnv(config, "HIDE_IP_ADDRESS_IN_LOGS"));
  return hidden;
}

// bundleDiffingMaxBundleSize is the largest launch asset, in bytes, a patch
// job loads in memory (BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB, default 64). A job
// peaks at about six times this size, and two jobs run at once.
export function bundleDiffingMaxBundleSize(config: ConfigEnvironment): bigint {
  try {
    return parseBundleDiffingMaxBundleSize(config);
  } catch (err) {
    errorText(err);
    return orZero(() => parseMb(readEnv(config.defaultEnvValues, "BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB")), 0n);
  }
}

// bundleDiffingPatchMaxRatio is the largest patch worth storing, as a fraction
// of the gzipped bundle a full download would cost
// (BUNDLE_DIFFING_PATCH_MAX_RATIO in (0, 1], default 0.3).
export function bundleDiffingPatchMaxRatio(config: ConfigEnvironment): number {
  try {
    return parseBundleDiffingPatchMaxRatio(config);
  } catch (err) {
    errorText(err);
    return orZero(() => parseRatio(readEnv(config.defaultEnvValues, "BUNDLE_DIFFING_PATCH_MAX_RATIO")), 0);
  }
}

// bundleDiffingPatchCacheSize is how many bytes of patches the server keeps in
// memory (BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB, default 32, 0 keeps none).
export function bundleDiffingPatchCacheSize(config: ConfigEnvironment): bigint {
  try {
    return parseBundleDiffingPatchCacheSize(config);
  } catch (err) {
    errorText(err);
    return orZero(() => parseMb(readEnv(config.defaultEnvValues, "BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB")), 0n);
  }
}

function parseBundleDiffingMaxBundleSize(config: ConfigEnvironment): bigint {
  return parseMb(getEnv(config, "BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB"));
}

function parseBundleDiffingPatchCacheSize(config: ConfigEnvironment): bigint {
  const value = getEnv(config, "BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB");
  if (value === "0") {
    return 0n;
  }
  return parseMb(value);
}

function parseBundleDiffingPatchMaxRatio(config: ConfigEnvironment): number {
  return parseRatio(getEnv(config, "BUNDLE_DIFFING_PATCH_MAX_RATIO"));
}

// observeIngestLimitPerIp is how many telemetry batches one address may send
// to one app per minute (OBSERVE_INGEST_LIMIT_PER_IP, default 120, 0 disables).
export function observeIngestLimitPerIp(config: ConfigEnvironment): bigint {
  return limitOrDefault(config, "OBSERVE_INGEST_LIMIT_PER_IP");
}

// observeIngestLimitPerApp is how many telemetry batches one app may receive
// per minute (OBSERVE_INGEST_LIMIT_PER_APP, default 6000, 0 disables).
export function observeIngestLimitPerApp(config: ConfigEnvironment): bigint {
  return limitOrDefault(config, "OBSERVE_INGEST_LIMIT_PER_APP");
}

function limitOrDefault(config: ConfigEnvironment, key: string): bigint {
  try {
    return parseLimit(getEnv(config, key));
  } catch (err) {
    errorText(err);
    return orZero(() => parseLimit(readEnv(config.defaultEnvValues, key)), 0n);
  }
}

function parseLimit(value: string): bigint {
  const limit = parseInt64(value, "Atoi");
  if (limit < 0n) {
    throw new ConfigError(`${limit} is negative`);
  }
  return limit;
}

function parseMb(value: string): bigint {
  const mb = parseInt64(value, "ParseInt");
  if (mb <= 0n || mb > maxInt64 >> 20n) {
    throw new ConfigError(`${mb} is not a usable number of megabytes`);
  }
  return mb << 20n;
}

function parseRatio(value: string): number {
  const ratio = parseFloat64(value);
  if (Number.isNaN(ratio) || ratio <= 0 || ratio > 1) {
    throw new ConfigError(`${formatFloat64(ratio)} is not in (0, 1]`);
  }
  return ratio;
}

export function defaultEnvValues(env: Env): Record<string, string> {
  return {
    LOCAL_BUCKET_BASE_PATH: "./updates",
    STORAGE_MODE: "local",
    BASE_URL: resolveDefaultBaseUrl(env),
    JWT_SECRET: "",
    AWS_REGION: "eu-west-3",
    AWS_BASE_ENDPOINT: "",

    // Audit archive (ee/audit): opt-in periodic NDJSON export of the audit
    // log to a DEDICATED bucket/container/directory (per-provider name
    // variables, see ee/audit). Off by default:
    // writing to the operator's storage must be a choice.
    ARCHIVE_AUDIT_LOGS: "false",
    AUDIT_LOGS_EXPORT_INTERVAL_SECONDS: "300",
    LOCAL_AUDIT_LOGS_BASE_PATH: "./audit-logs",

    // Audit log retention (ee/audit): about 1.5 years, matching EAS and the
    // 1-3 year industry norm. Purged rows are gone from Postgres; anything
    // longer lived belongs to the operator's own pipeline (database backups,
    // the audit stream once enabled).
    AUDIT_LOG_RETENTION_DAYS: "550",

    // Bundle diffing (bsdiff patches between updates): off by default. Patches
    // are served by this server, not the CDN, so a patch is only kept when it
    // beats the gzipped bundle by a wide margin.
    BUNDLE_DIFFING: "false",
    BUNDLE_DIFFING_CDN_REDIRECT: "false",
    BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: "64",
    BUNDLE_DIFFING_PATCH_MAX_RATIO: "0.3",
    BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: "32",

    // Source map uploads: off by default. The maps land in their own store,
    // which may be the updates one when it is not publicly readable: a map
    // embeds the app's source code.
    UPLOAD_SOURCEMAPS: "false",
    LOCAL_SOURCEMAPS_BASE_PATH: "./sourcemaps",

    // Client-controlled CDN bypass: opt-in because every asset client can use
    // the header once it is enabled.
    ENABLE_PREVENT_CDN_REDIRECTION_HEADER: "false",

    HIDE_IP_ADDRESS_IN_LOGS: "false",

    // Telemetry ingestion budgets, in batches per minute. The SDK sends a few
    // batches each time the app goes to the background, so the per-app default
    // leaves room for about 100K monthly active users.
    OBSERVE_INGEST_LIMIT_PER_IP: "120",
    OBSERVE_INGEST_LIMIT_PER_APP: "6000",

    // Default address to bind to
    BIND_TO_ADDRESS: "0.0.0.0",

    // Database connection defaults
    DB_URL: "",
    DB_MAX_CONNS: "25",
    DB_MIN_CONNS: "5",
    DB_MAX_CONN_LIFETIME: "30m",
    DB_MAX_CONN_IDLE_TIME: "5m",
  };
}

export function getEnv(config: ConfigEnvironment, key: string): string {
  const value = readEnv(config.env, key);
  if (value === "") {
    const defaultValue = readEnv(config.defaultEnvValues, key);
    if (defaultValue !== "") {
      return defaultValue;
    }
    return "";
  }
  return value;
}

export function createConfigEnvironment(env: Env): ConfigEnvironment {
  return { env, defaultEnvValues: defaultEnvValues(env) };
}

// TODO(port): use the shared PortError after the pilot (PORTING D-1)
class ConfigError extends Error {
  readonly code = "ConfigError";
  readonly causes: unknown[] = [];
  override name = "ConfigError";
}

const maxInt64 = (1n << 63n) - 1n;

function readEnvValue(env: Env, key: string): string | undefined {
  return Object.hasOwn(env, key) ? env[key] : undefined;
}

function readEnv(env: Env, key: string): string {
  return readEnvValue(env, key) ?? "";
}

function errorText(err: unknown): string {
  if (!(err instanceof ConfigError)) {
    throw err;
  }
  return err.message;
}

function orZero<T extends number | bigint>(parse: () => T, zero: T): T {
  try {
    return parse();
  } catch (err) {
    errorText(err);
    return zero;
  }
}

function parseBool(value: string): boolean {
  return ["1", "t", "T", "true", "TRUE", "True"].includes(value);
}

function parseInt64(value: string, fn: "Atoi" | "ParseInt"): bigint {
  const negative = value.startsWith("-");
  const digits = negative || value.startsWith("+") ? value.slice(1) : value;
  if (digits === "") {
    throw numError(fn, value, "invalid syntax");
  }
  let n = 0n;
  for (const digit of digits) {
    if (digit < "0" || digit > "9") {
      throw numError(fn, value, "invalid syntax");
    }
    n = n * 10n + BigInt(digit);
    if (n > (1n << 64n) - 1n) {
      throw numError(fn, value, "value out of range");
    }
  }
  if (n > maxInt64 + (negative ? 1n : 0n)) {
    throw numError(fn, value, "value out of range");
  }
  return negative ? -n : n;
}

function numError(fn: string, value: string, reason: string): ConfigError {
  return new ConfigError(`strconv.${fn}: parsing ${quote(value)}: ${reason}`);
}

function quote(value: string): string {
  const escapes = new Map([
    ['"', '\\"'], ["\\", "\\\\"], ["\x07", "\\a"], ["\b", "\\b"], ["\f", "\\f"],
    ["\n", "\\n"], ["\r", "\\r"], ["\t", "\\t"], ["\v", "\\v"],
  ]);
  let quoted = '"';
  for (const rune of value) {
    const escape = escapes.get(rune);
    if (escape !== undefined) {
      quoted += escape;
    } else if (rune === " " || /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(rune)) {
      quoted += rune;
    } else {
      const code = rune.codePointAt(0)!;
      if (code < 32 || code === 127) {
        quoted += "\\x" + code.toString(16).padStart(2, "0");
      } else if (code < 0x10000) {
        quoted += "\\u" + code.toString(16).padStart(4, "0");
      } else {
        quoted += "\\U" + code.toString(16).padStart(8, "0");
      }
    }
  }
  return quoted + '"';
}

function parseFloat64(value: string): number {
  if (/^nan$/i.test(value)) {
    return NaN;
  }
  if (/^[+-]?inf(?:inity)?$/i.test(value)) {
    return value.startsWith("-") ? -Infinity : Infinity;
  }
  const hex = /^([+-]?)0[xX](_?[0-9a-f](?:_?[0-9a-f])*(?:\.(?:[0-9a-f](?:_?[0-9a-f])*)?)?|\.[0-9a-f](?:_?[0-9a-f])*)[pP]([+-]?[0-9](?:_?[0-9])*)$/i.exec(value);
  const decimal = /^[+-]?(?:[0-9](?:_?[0-9])*(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/;
  if (hex === null && !decimal.test(value)) {
    throw numError("ParseFloat", value, "invalid syntax");
  }
  const ratio = hex === null ? Number(value.replaceAll("_", "")) : parseHexFloat(hex);
  if (!Number.isFinite(ratio)) {
    throw numError("ParseFloat", value, "value out of range");
  }
  return ratio;
}

function parseHexFloat(hex: RegExpExecArray): number {
  const [whole, fraction = ""] = hex[2].replaceAll("_", "").split(".");
  let mantissa = BigInt("0x" + whole + fraction);
  const sign = hex[1] === "-" ? -1 : 1;
  if (mantissa === 0n) {
    return sign * 0;
  }
  let exponent = Number(hex[3].replaceAll("_", "")) - 4 * fraction.length;
  const bits = mantissa.toString(2).length;
  if (exponent + bits > 1024) {
    return sign * Infinity;
  }
  if (exponent + bits < -1074) {
    return sign * 0;
  }
  // Round once, to the nearest float64, including at the subnormal boundary.
  const drop = Math.max(bits - 53, -1074 - exponent);
  if (drop > 0) {
    const shift = BigInt(drop);
    const rounded = mantissa >> shift;
    const remainder = mantissa - (rounded << shift);
    const half = 1n << (shift - 1n);
    mantissa = rounded + (remainder > half || (remainder === half && rounded % 2n !== 0n) ? 1n : 0n);
    exponent += drop;
  }
  return sign * Number(mantissa) * 2 ** exponent;
}

function formatFloat64(value: number): string {
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  if (Object.is(value, -0)) return "-0";
  const [mantissa, exponent] = value.toExponential().split("e");
  const exp = Number(exponent);
  if (exp < -4 || exp >= 6) {
    return mantissa + "e" + exponent[0] + exponent.slice(1).padStart(2, "0");
  }
  return String(value);
}

function parseIp(value: string): string | null {
  if (value.includes(":")) {
    if (!/^[0-9a-f:.]+$/i.test(value)) return null;
    try {
      const host = new URL("http://[" + value + "]/").hostname.slice(1, -1);
      const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(host);
      if (mapped !== null) {
        const high = Number("0x" + mapped[1]);
        const low = Number("0x" + mapped[2]);
        return [Math.floor(high / 256), high % 256, Math.floor(low / 256), low % 256].join(".");
      }
      return host;
    } catch {
      return null;
    }
  }
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)
    ? value
    : null;
}

function parseUrl(value: string): { path: Path; rawQuery: string; forceQuery: boolean; fragment: string } | null {
  const hash = value.indexOf("#");
  const fragment = hash < 0 ? "" : value.slice(hash + 1);
  let rest = hash < 0 ? value : value.slice(0, hash);
  if (/[\x00-\x1f\x7f]/.test(rest) || /%(?![0-9a-f]{2})/i.test(fragment)) {
    return null;
  }
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(rest)?.[0];
  rest = rest.slice(scheme?.length ?? 0);
  const query = rest.indexOf("?");
  const rawQuery = query < 0 ? "" : rest.slice(query + 1);
  const forceQuery = query >= 0 && rawQuery === "";
  rest = query < 0 ? rest : rest.slice(0, query);
  if (!rest.startsWith("/")) {
    if (scheme !== undefined) return { path: "", rawQuery, forceQuery, fragment };
    if (rest.split("/", 1)[0].includes(":")) return null;
  }
  if (rest.startsWith("//") && (scheme !== undefined || !rest.startsWith("///"))) {
    const slash = rest.indexOf("/", 2);
    const authority = slash < 0 ? rest.slice(2) : rest.slice(2, slash);
    if (!validAuthority(authority)) return null;
    rest = slash < 0 ? "" : rest.slice(slash);
  }
  if (/%(?![0-9a-f]{2})/i.test(rest)) return null;
  const bytes = new TextEncoder().encode(rest);
  let length = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 37) {
      bytes[length++] = Number("0x" + String.fromCodePoint(bytes[index + 1], bytes[index + 2]));
      index += 2;
    } else {
      bytes[length++] = bytes[index];
    }
  }
  const pathBytes = bytes.subarray(0, length);
  let path: Path;
  try {
    path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pathBytes);
  } catch {
    path = pathBytes;
  }
  return { path, rawQuery, forceQuery, fragment };
}

function pathBytes(path: Path): Uint8Array {
  return typeof path === "string" ? new TextEncoder().encode(path) : path;
}

function joinPathBytes(prefix: Uint8Array, path: Uint8Array): Uint8Array {
  const combined = new Uint8Array(prefix.length + path.length);
  combined.set(prefix);
  combined.set(path, prefix.length);
  return combined;
}

function validAuthority(authority: string): boolean {
  const at = authority.lastIndexOf("@");
  const userInfo = authority.slice(0, at < 0 ? 0 : at);
  if (!/^(?:[a-z0-9._~!$&'()*+,;=:@-]|%[0-9a-f]{2})*$/i.test(userInfo)) return false;
  const host = authority.slice(at + 1);
  const port = host.startsWith("[") ? host.lastIndexOf("]") + 1 : host.lastIndexOf(":");
  if (host.startsWith("[") && port === 0) return false;
  if (port >= 0 && !/^(?::[0-9]*)?$/.test(host.slice(port))) return false;
  const zone = host.startsWith("[") ? host.indexOf("%25") : -1;
  const hostname = zone < 0 ? host : host.slice(0, zone);
  if (!/^(?:[a-z0-9._~!$&'()*+,;=:\[\]<>"-]|[^\x00-\x7f]|%(?:25|[89a-f][0-9a-f]))*$/i.test(hostname)) {
    return false;
  }
  return zone < 0 || /^(?:[a-z0-9._~!$&'()*+,;=:\[\]<>"-]|[^\x00-\x7f]|%[0-9a-f]{2})*$/i.test(host.slice(zone));
}
