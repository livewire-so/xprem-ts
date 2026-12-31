import assert from "node:assert/strict";
import test from "node:test";
import * as config from "../src/config/config.ts";

const { createConfigEnvironment, getEnv, loadConfig } = config;

class FatalExit extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

function fixture(env: config.Env = {}, dotEnv: config.Env | Error = {}) {
  const state = createConfigEnvironment(env);
  const logs: string[] = [];
  const validations: string[] = [];
  const deps: config.ConfigDependencies = {
    loadDotEnv(input) {
      assert.deepEqual(input, env);
      if (dotEnv instanceof Error) throw dotEnv;
      return dotEnv;
    },
    // The helper seam is supplied by the test. The sample's parsing and
    // query/fragment checks still run when the helper accepts the input.
    isValidUrl(value) {
      validations.push(value);
      return value !== "relative/path";
    },
    lookupFlag: (name) => name === "test.v",
    log: (message) => logs.push(message),
    fatal(message, exitCode) {
      throw new FatalExit(message, exitCode);
    },
  };
  return { state, deps, logs, validations };
}

function assertFatal(fn: () => void, message: string): void {
  assert.throws(fn, { name: "Error", message, exitCode: 1 });
}

const defaults: Record<string, string> = {
  LOCAL_BUCKET_BASE_PATH: "./updates",
  STORAGE_MODE: "local",
  BASE_URL: "http://localhost:3000",
  JWT_SECRET: "",
  AWS_REGION: "eu-west-3",
  AWS_BASE_ENDPOINT: "",
  ARCHIVE_AUDIT_LOGS: "false",
  AUDIT_LOGS_EXPORT_INTERVAL_SECONDS: "300",
  LOCAL_AUDIT_LOGS_BASE_PATH: "./audit-logs",
  AUDIT_LOG_RETENTION_DAYS: "550",
  BUNDLE_DIFFING: "false",
  BUNDLE_DIFFING_CDN_REDIRECT: "false",
  BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: "64",
  BUNDLE_DIFFING_PATCH_MAX_RATIO: "0.3",
  BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: "32",
  UPLOAD_SOURCEMAPS: "false",
  LOCAL_SOURCEMAPS_BASE_PATH: "./sourcemaps",
  ENABLE_PREVENT_CDN_REDIRECTION_HEADER: "false",
  HIDE_IP_ADDRESS_IN_LOGS: "false",
  OBSERVE_INGEST_LIMIT_PER_IP: "120",
  OBSERVE_INGEST_LIMIT_PER_APP: "6000",
  BIND_TO_ADDRESS: "0.0.0.0",
  DB_URL: "",
  DB_MAX_CONNS: "25",
  DB_MIN_CONNS: "5",
  DB_MAX_CONN_LIFETIME: "30m",
  DB_MAX_CONN_IDLE_TIME: "5m",
};

test("all Go env defaults, empty values, and nonempty overrides", () => {
  const state = createConfigEnvironment({});
  assert.deepEqual(config.defaultEnvValues({}), defaults);
  for (const [key, value] of Object.entries(defaults)) {
    assert.equal(getEnv(state, key), value, key);
    assert.equal(getEnv(createConfigEnvironment({ [key]: "" }), key), value, key);
    assert.equal(getEnv(createConfigEnvironment({ [key]: "operator setting" }), key), "operator setting", key);
  }
  for (const key of ["PORT", "CLICKHOUSE_URL", "DISABLE_TELEMETRY", "__proto__", "constructor"]) {
    assert.equal(getEnv(state, key), "", key);
  }
});

test("PORT is a string and database pool durations pass through unchanged", () => {
  for (const [port, value] of [[undefined, "3000"], ["", "3000"], ["65536", "65536"], ["http", "http"], ["+080", "+080"]]) {
    const state = createConfigEnvironment({ PORT: port });
    assert.equal(config.getPort(state), value);
    assert.equal(config.baseUrl(state), "http://localhost:" + value);
  }
  const numericPort = fixture({ PORT: "65536", JWT_SECRET: "fixture" });
  loadConfig(numericPort.state, numericPort.deps);
  const servicePort = fixture({ PORT: "http", JWT_SECRET: "fixture" });
  assertFatal(() => loadConfig(servicePort.state, servicePort.deps), "Invalid BASE_URL: http://localhost:http");
  for (const [value, want] of [["1h30m5ns", "1h30m5ns"], ["invalid", "invalid"], ["0", "0"], ["", "30m"]]) {
    const { state, deps } = fixture({ DB_MAX_CONN_LIFETIME: value, JWT_SECRET: "fixture" });
    loadConfig(state, deps);
    assert.equal(getEnv(state, "DB_MAX_CONN_LIFETIME"), want);
  }
});

test("dot-env fills only absent keys, with BASE_URL initialized before loading", () => {
  const { state, deps, logs } = fixture(
    { PORT: "", JWT_SECRET: "real", DB_URL: "", AWS_REGION: undefined },
    { PORT: "6789", JWT_SECRET: "file", DB_URL: "db-from-file", AWS_REGION: "file-region" },
  );
  loadConfig(state, deps);
  assert.equal(config.getPort(state), "3000");
  assert.equal(config.baseUrl(state), "http://localhost:3000");
  assert.equal(getEnv(state, "JWT_SECRET"), "real");
  assert.equal(config.getDbUrl(state), "");
  assert.equal(getEnv(state, "AWS_REGION"), "file-region");
  assert.deepEqual(logs, []);

  const fromFile = fixture({}, { PORT: "6789", JWT_SECRET: "file" });
  loadConfig(fromFile.state, fromFile.deps);
  assert.equal(config.getPort(fromFile.state), "6789");
  assert.equal(config.baseUrl(fromFile.state), "http://localhost:3000");
});

test("dot-env load failure logs before validation and preserves runtime values", () => {
  const { state, deps, logs } = fixture({ PORT: "8080", JWT_SECRET: "fixture" }, new Error("missing"));
  loadConfig(state, deps);
  assert.equal(config.baseUrl(state), "http://localhost:8080");
  assert.deepEqual(logs, ["No .env file found, continuing with runtime environment variables."]);
});

test("Go bool spellings, per-site equality, and DB mode guards", () => {
  const getters = [
    ["DISABLE_TELEMETRY", config.isServerTelemetryDisabled],
    ["DISABLE_DEVICE_TELEMETRY", config.isDeviceTelemetryDisabled],
    ["UPLOAD_SOURCEMAPS", config.isSourcemapUploadEnabled],
    ["BUNDLE_DIFFING", config.isBundleDiffingEnabled],
    ["BUNDLE_DIFFING_CDN_REDIRECT", config.isBundleDiffingCdnRedirect],
    ["ENABLE_PREVENT_CDN_REDIRECTION_HEADER", config.isPreventCdnRedirectionHeaderEnabled],
    ["HIDE_IP_ADDRESS_IN_LOGS", config.hideIpAddressInLogs],
  ] as const;
  for (const [key, read] of getters) {
    for (const value of ["1", "t", "T", "true", "TRUE", "True"]) {
      assert.equal(read(createConfigEnvironment({ DB_URL: "x", [key]: value })), true, key + "=" + value);
    }
    for (const value of ["0", "f", "F", "false", "FALSE", "False", "TrUe", " true", "yes", "", undefined]) {
      assert.equal(read(createConfigEnvironment({ DB_URL: "x", [key]: value })), false, key + "=" + value);
    }
  }
  assert.equal(config.serveFromSubPath(createConfigEnvironment({ SERVE_FROM_SUB_PATH: "true" })), true);
  for (const value of ["True", "TRUE", "1", "", "true\n"]) {
    assert.equal(config.serveFromSubPath(createConfigEnvironment({ SERVE_FROM_SUB_PATH: value })), false);
  }
  const withoutDb = createConfigEnvironment({ BUNDLE_DIFFING: "true", UPLOAD_SOURCEMAPS: "true" });
  assert.equal(config.isDbMode(withoutDb), false);
  assert.equal(config.isBundleDiffingEnabled(withoutDb), false);
  assert.equal(config.isSourcemapUploadEnabled(withoutDb), false);
  assert.equal(config.isDbMode(createConfigEnvironment({ DB_URL: " " })), true);
  assert.equal(config.getClickHouseUrl(createConfigEnvironment({ CLICKHOUSE_URL: "unchanged" })), "unchanged");
  assert.equal(config.isTestMode(fixture().deps), true);
  assert.equal(config.isTestMode({ lookupFlag: () => false }), false);
});

test("binding uses Go IP syntax and canonical text", () => {
  for (const [input, expected] of [
    [undefined, "0.0.0.0"], ["", "0.0.0.0"], ["127.0.0.1", "127.0.0.1"],
    ["2001:0DB8:0:0:0:0:0:1", "2001:db8::1"], ["::FFFF:192.0.2.1", "192.0.2.1"],
    ["0:0:0:0:0:ffff:0:0", "0.0.0.0"],
  ]) {
    const { state, deps } = fixture({ BIND_TO_ADDRESS: input });
    assert.equal(config.getBindAddress(state, deps), expected);
  }
  for (const input of ["localhost", "127.1", "127.00.0.1", "256.0.0.1", "[::1]", "::1%lo", "::ffff:192.0.02.1", " 127.0.0.1"]) {
    const { state, deps } = fixture({ BIND_TO_ADDRESS: input });
    assertFatal(() => config.getBindAddress(state, deps), "Invalid BIND_TO_ADDRESS set; must be a valid IP");
  }
});

test("storage modes and bucket validation order", () => {
  for (const env of [
    { STORAGE_MODE: "" }, { STORAGE_MODE: "local" }, { STORAGE_MODE: "s3", S3_BUCKET_NAME: "s3" },
    { STORAGE_MODE: "gcs", GCS_BUCKET_NAME: "gcs" },
    { STORAGE_MODE: "azure", AZURE_BLOB_CONTAINER_NAME: "c", AZURE_STORAGE_ACCOUNT_NAME: "a", AZURE_STORAGE_ACCOUNT_KEY: "k" },
  ]) {
    const { state, deps, logs } = fixture({ JWT_SECRET: "fixture", ...env });
    loadConfig(state, deps);
    assert.deepEqual(logs, []);
  }
  for (const value of ["S3", "filesystem", " local", "azure\n"]) {
    const { state, deps, logs, validations } = fixture({ STORAGE_MODE: value });
    assertFatal(() => loadConfig(state, deps), "Invalid STORAGE_MODE: " + value);
    assert.deepEqual(logs, []);
    assert.deepEqual(validations, []);
  }
  const invalid: [config.Env, string][] = [
    [{ STORAGE_MODE: "s3" }, "S3_BUCKET_NAME not set"],
    [{ STORAGE_MODE: "gcs" }, "GCS_BUCKET_NAME not set"],
    [{ STORAGE_MODE: "azure" }, "AZURE_BLOB_CONTAINER_NAME not set"],
    [{ STORAGE_MODE: "azure", AZURE_BLOB_CONTAINER_NAME: "c" }, "AZURE_STORAGE_ACCOUNT_NAME not set"],
    [{ STORAGE_MODE: "azure", AZURE_BLOB_CONTAINER_NAME: "c", AZURE_STORAGE_ACCOUNT_NAME: "a" }, "AZURE_STORAGE_ACCOUNT_KEY not set"],
  ];
  for (const [env, line] of invalid) {
    const { state, deps, logs, validations } = fixture(env);
    assertFatal(() => loadConfig(state, deps), "Invalid bucket parameters");
    assert.deepEqual(logs, [line]);
    assert.deepEqual(validations, []);
  }
  const s3 = fixture({ STORAGE_MODE: "s3", S3_BUCKET_NAME: "s3" });
  s3.state.defaultEnvValues.AWS_REGION = "";
  assertFatal(() => loadConfig(s3.state, s3.deps), "Invalid bucket parameters");
  assert.deepEqual(s3.logs, ["AWS_REGION not set"]);
});

test("base URL keeps raw text and uses Go path decoding without normalization", () => {
  const cases = [
    ["", "http://localhost:3000", ""],
    ["https://Host:443/a/../b%2Fc///", "https://Host:443/a/../b%2Fc", "/a/../b/c"],
    ["http://example.test:99999/a b", "http://example.test:99999/a b", "/a b"],
    ["https://example.test/a+b#","https://example.test/a+b#", "/a+b"],
    ["http://example.test/%C3%A9%2F", "http://example.test/%C3%A9%2F", "/é"],
  ];
  for (const [value, base, path] of cases) {
    const { state, deps } = fixture({ BASE_URL: value, JWT_SECRET: "fixture" });
    loadConfig(state, deps);
    assert.equal(config.baseUrl(state), base);
    assert.equal(config.publicPath(state), path);
    assert.equal(config.publicHref(state, "assets"), path + "/assets");
    assert.equal(config.publicHref(state, ""), path + "/");
    assert.equal(config.publicHref(state, "/ready"), path + "/ready");
  }
  const relative = createConfigEnvironment({ BASE_URL: "relative/path" });
  assert.equal(config.publicPath(relative), "/relative/path");
  const rawBytes = createConfigEnvironment({ BASE_URL: "https://example.test/%ff%2f" });
  assert.deepEqual(config.publicPath(rawBytes), Uint8Array.of(47, 255));
  assert.deepEqual(config.publicHref(rawBytes, "a"), Uint8Array.of(47, 255, 47, 97));
});

test("base URL failure precedes missing JWT and preserves the configured diagnostics", () => {
  for (const value of [
    "relative/path", "http://example.test/path?", "http://example.test/path?a=b",
    "http://example.test/path#fragment", "http://example.test/%zz",
    "http://example.test:abc/", "http://[::1/path", "http://example.test/\t",
    "http://example.test/#%zz",
  ]) {
    const { state, deps, validations } = fixture({ BASE_URL: value });
    assertFatal(() => loadConfig(state, deps), "Invalid BASE_URL: " + value);
    assert.deepEqual(validations, [value]);
  }
  assert.equal(config.publicPath(createConfigEnvironment({ BASE_URL: "http://example.test/%zz" })), "");
  const { state, deps } = fixture({ BUNDLE_DIFFING_PATCH_MAX_RATIO: "invalid" });
  assertFatal(() => loadConfig(state, deps), "JWT_SECRET not set");
});

test("numeric getters preserve 64-bit bounds, cache zero, and exact float syntax", () => {
  const { state, deps } = fixture({
    JWT_SECRET: "fixture",
    BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: "+8796093022207",
    BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: "0",
    BUNDLE_DIFFING_PATCH_MAX_RATIO: "0x_1.8p-1",
    OBSERVE_INGEST_LIMIT_PER_IP: "+9223372036854775807",
    OBSERVE_INGEST_LIMIT_PER_APP: "-0",
  });
  loadConfig(state, deps);
  assert.equal(config.bundleDiffingMaxBundleSize(state), 9223372036853727232n);
  assert.equal(config.bundleDiffingPatchCacheSize(state), 0n);
  assert.equal(config.bundleDiffingPatchMaxRatio(state), 0.75);
  assert.equal(config.observeIngestLimitPerIp(state), 9223372036854775807n);
  assert.equal(config.observeIngestLimitPerApp(state), 0n);
  for (const [value, number] of [["1", 1], ["5_0e-2", 0.5], [".25", 0.25], ["0x.8p0", 0.5], ["0x1.0000000000001p-1075", 5e-324]] as const) {
    const fixtureForRatio = fixture({ JWT_SECRET: "fixture", BUNDLE_DIFFING_PATCH_MAX_RATIO: value });
    loadConfig(fixtureForRatio.state, fixtureForRatio.deps);
    assert.equal(config.bundleDiffingPatchMaxRatio(fixtureForRatio.state), number);
  }
});

test("numeric parse failures use Go error text, while standalone getters fall back", () => {
  const invalid: [string, string, string][] = [
    ["BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", "0", "0 is not a usable number of megabytes"],
    ["BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", "8796093022208", "8796093022208 is not a usable number of megabytes"],
    ["BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", "-9223372036854775808", "-9223372036854775808 is not a usable number of megabytes"],
    ["BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", "0x10", 'strconv.ParseInt: parsing "0x10": invalid syntax'],
    ["BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB", "9223372036854775808", 'strconv.ParseInt: parsing "9223372036854775808": value out of range'],
    ["BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB", "00", "0 is not a usable number of megabytes"],
    ["BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB", " 32", 'strconv.ParseInt: parsing " 32": invalid syntax'],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "-0", "-0 is not in (0, 1]"],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "1_000_000", "1e+06 is not in (0, 1]"],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "-0.000001", "-1e-06 is not in (0, 1]"],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "NaN", "NaN is not in (0, 1]"],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "+Infinity", "+Inf is not in (0, 1]"],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "1e999", 'strconv.ParseFloat: parsing "1e999": value out of range'],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "0x_.8p0", 'strconv.ParseFloat: parsing "0x_.8p0": invalid syntax'],
    ["BUNDLE_DIFFING_PATCH_MAX_RATIO", "0x1.0", 'strconv.ParseFloat: parsing "0x1.0": invalid syntax'],
    ["OBSERVE_INGEST_LIMIT_PER_IP", "1_0", 'strconv.Atoi: parsing "1_0": invalid syntax'],
    ["OBSERVE_INGEST_LIMIT_PER_IP", "12\n", 'strconv.Atoi: parsing "12\\n": invalid syntax'],
    ["OBSERVE_INGEST_LIMIT_PER_IP", "-1", "-1 is negative"],
    ["OBSERVE_INGEST_LIMIT_PER_APP", "-9223372036854775809", 'strconv.Atoi: parsing "-9223372036854775809": value out of range'],
  ];
  for (const [key, value, message] of invalid) {
    const { state, deps } = fixture({ JWT_SECRET: "fixture", [key]: value });
    assertFatal(() => loadConfig(state, deps), "Invalid " + key + ": " + message);
  }

  for (const value of ["bogus", ""]) {
    const { state } = fixture({
      BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: value,
      BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: value,
      BUNDLE_DIFFING_PATCH_MAX_RATIO: value,
      OBSERVE_INGEST_LIMIT_PER_IP: value,
      OBSERVE_INGEST_LIMIT_PER_APP: value,
    });
    assert.equal(config.bundleDiffingMaxBundleSize(state), 67108864n);
    assert.equal(config.bundleDiffingPatchCacheSize(state), 33554432n);
    assert.equal(config.bundleDiffingPatchMaxRatio(state), 0.3);
    assert.equal(config.observeIngestLimitPerIp(state), 120n);
    assert.equal(config.observeIngestLimitPerApp(state), 6000n);
  }
});

test("startup fails at the first bad numeric setting", () => {
  const { state, deps, logs } = fixture({
    JWT_SECRET: "fixture",
    BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: "-1",
    BUNDLE_DIFFING_PATCH_MAX_RATIO: "2",
    BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: "invalid",
  });
  assertFatal(() => loadConfig(state, deps), "Invalid BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: -1 is not a usable number of megabytes");
  assert.deepEqual(logs, []);
});

test("master key validation distinguishes missing and conflicting keys", () => {
  for (const env of [{ AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID: "secret-id" }, { DB_KEYS_MASTER_KEY_B64: "key" }]) {
    const { state, deps, logs } = fixture(env);
    assert.equal(config.validateMasterKey(state, deps), undefined);
    assert.deepEqual(logs, []);
  }
  const missing = fixture();
  assert.throws(() => config.validateMasterKey(missing.state, missing.deps), {
    message: "Neither AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID nor DB_KEYS_MASTER_KEY_B64 is set: DB mode requires a master key to seal the per-app Expo signing keys stored in Postgres. Generate one with `openssl rand -base64 32`",
  });
  assert.deepEqual(missing.logs, []);
  const both = fixture({ AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID: "secret-id", DB_KEYS_MASTER_KEY_B64: "key" });
  const message = "Both AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID and DB_KEYS_MASTER_KEY_B64 are set; please set only one";
  assert.throws(() => config.validateMasterKey(both.state, both.deps), { message });
  assert.deepEqual(both.logs, [message]);
});
