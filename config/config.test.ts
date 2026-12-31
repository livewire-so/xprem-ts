// Port of config/config_test.go, plus golden cases for the env-capture
// order (PORTING.md section 14) and the local ParseIP/ParseFloat parsers
// (vectors produced with the Go original).
import assert from "node:assert/strict";
import { test } from "node:test";
import { sprintf } from "../internal/gostd/fmt.ts";
import {
  baseUrl,
  bundleDiffingMaxBundleSize,
  ConfigNotInitializedError,
  createDefaultLogger,
  FatalExitError,
  bundleDiffingPatchCacheSize,
  bundleDiffingPatchMaxRatio,
  defaultEnvValues,
  getBindAddress,
  getEnv,
  getenv,
  initConfigDefaults,
  isDeviceTelemetryDisabled,
  isPreventCdnRedirectionHeaderEnabled,
  isTestMode,
  loadConfig,
  observeIngestLimitPerApp,
  observeIngestLimitPerIp,
  parseLimit,
  parseMb,
  parseRatio,
  publicHref,
  publicPath,
  redactPeerAddresses,
  resetConfigForTest,
  setTestModeForTest,
  validateBaseUrl,
  validateBucketParams,
  validateMasterKey,
  validateStorageMode,
} from "./config.ts";

const env = new Map<string, string>();
const logLines: string[] = [];

function setup(values: Record<string, string> = {}): void {
  env.clear();
  logLines.length = 0;
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: {
      printf(format, ...args) {
        logLines.push([format, ...args.map(String)].join(" "));
      },
      fatalf(format, ...args) {
        throw new Error(sprintf(format, ...args));
      },
    },
  });
}

test("validateStorageMode", () => {
  setup();
  assert.equal(validateStorageMode("bag"), false);
  assert.equal(validateStorageMode("local"), true);
  assert.equal(validateStorageMode("s3"), true);
  assert.equal(validateStorageMode("gcs"), true);
  assert.equal(validateStorageMode("azure"), true);
  assert.equal(validateStorageMode(""), false);
});

test("validateBaseUrl", () => {
  setup();
  assert.equal(validateBaseUrl(""), false);
  assert.equal(validateBaseUrl("test.com"), false);
  assert.equal(validateBaseUrl("http://test.com"), true);
  assert.equal(validateBaseUrl("https://api.example.com/ota"), true);
  assert.equal(validateBaseUrl("https://api.example.com/path1/path2"), true);
  assert.equal(validateBaseUrl("https://api.example.com/ota?foo=bar"), false);
  assert.equal(validateBaseUrl("https://api.example.com/ota#section"), false);
  assert.equal(validateBaseUrl("https://api.example.com?"), false);
});

test("validateBucketParams s3/azure/local", () => {
  setup({ S3_BUCKET_NAME: "" });
  assert.equal(validateBucketParams("s3"), false);
  setup({ S3_BUCKET_NAME: "b", AWS_REGION: "" });
  // AWS_REGION has a default, so empty env still resolves eu-west-3.
  assert.equal(validateBucketParams("s3"), true);

  setup();
  assert.equal(validateBucketParams("azure"), false);
  env.set("AZURE_BLOB_CONTAINER_NAME", "container");
  env.set("AZURE_STORAGE_ACCOUNT_NAME", "account");
  assert.equal(validateBucketParams("azure"), false, "account key must be required");
  env.set("AZURE_STORAGE_ACCOUNT_KEY", "key");
  assert.equal(validateBucketParams("azure"), true);

  setup({ LOCAL_BUCKET_BASE_PATH: "" });
  assert.equal(validateBucketParams("local"), true);
  assert.equal(validateBucketParams("bag"), false);
});

test("publicPath/publicHref", () => {
  setup({ BASE_URL: "https://ota.example.com" });
  assert.equal(publicPath(), "");
  assert.equal(publicHref("/dashboard/"), "/dashboard/");

  setup({ BASE_URL: "https://ota.example.com/" });
  assert.equal(publicPath(), "");

  setup({ BASE_URL: "https://api.example.com/ota" });
  assert.equal(publicPath(), "/ota");
  assert.equal(publicHref("/dashboard/"), "/ota/dashboard/");
  assert.equal(publicHref("/manifest"), "/ota/manifest");

  setup({ BASE_URL: "https://api.example.com/path1/path2/" });
  assert.equal(publicPath(), "/path1/path2");
  assert.equal(publicHref("/dashboard"), "/path1/path2/dashboard");
  assert.equal(baseUrl(), "https://api.example.com/path1/path2");
});

test("loadConfig rejects invalid storage, accepts valid", () => {
  setup({ STORAGE_MODE: "bag", BASE_URL: "http://test.com", JWT_SECRET: "test" });
  assert.throws(() => loadConfig(() => true), /Invalid STORAGE_MODE: bag/);

  setup({ STORAGE_MODE: "local", BASE_URL: "http://test.com", JWT_SECRET: "test", LOCAL_BUCKET_BASE_PATH: "./updates" });
  loadConfig(() => true);

  setup({ STORAGE_MODE: "local", BASE_URL: "http://test.com" });
  assert.throws(() => loadConfig(() => true), /JWT_SECRET not set/);

  setup({ STORAGE_MODE: "local", BASE_URL: "not a url", JWT_SECRET: "test" });
  assert.throws(() => loadConfig(() => true), /Invalid BASE_URL: not a url/);
});

test("loadConfig logs when no .env file", () => {
  setup({ STORAGE_MODE: "local", BASE_URL: "http://test.com", JWT_SECRET: "test" });
  loadConfig(() => false);
  assert.deepEqual(logLines, [
    "No .env file found, continuing with runtime environment variables.",
  ]);
});

test("getEnv defaults fallback and unknown keys", () => {
  setup({ LOCAL_BUCKET_BASE_PATH: "" });
  assert.equal(getEnv("LOCAL_BUCKET_BASE_PATH"), defaultEnvValues?.get("LOCAL_BUCKET_BASE_PATH"));
  assert.equal(getEnv("LOCAL_BUCKET_BASE_PATH"), "./updates");
  assert.equal(getEnv("NOT_FOUND"), "");
  assert.equal(getEnv("AWS_BASE_ENDPOINT"), "");
  env.set("AWS_BASE_ENDPOINT", "https://test-account.r2.cloudflarestorage.com");
  assert.equal(getEnv("AWS_BASE_ENDPOINT"), "https://test-account.r2.cloudflarestorage.com");
});

test("defaults table is byte-identical to Go", () => {
  setup();
  assert.deepEqual(Object.fromEntries(defaultEnvValues as Map<string, string>), {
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
  });
});

test("BASE_URL default captures pre-dotenv PORT", () => {
  // Composition root: init defaults from the real environment first, then
  // dotenv fills in without overriding. A PORT that only exists in .env
  // must not move the captured default.
  setup({});
  env.set("PORT", "4000"); // dotenv load happens after capture
  env.set("JWT_SECRET", "test");
  loadConfig(() => true);
  assert.equal(getEnv("BASE_URL"), "http://localhost:3000");

  setup({ PORT: "4000", JWT_SECRET: "test" });
  loadConfig(() => true);
  assert.equal(getEnv("BASE_URL"), "http://localhost:4000");

  // .env-only BASE_URL still wins over the captured default.
  setup({ JWT_SECRET: "test" });
  env.set("BASE_URL", "https://ota.example.com");
  loadConfig(() => true);
  assert.equal(baseUrl(), "https://ota.example.com");
});

test("isTestMode explicit state", () => {
  setup();
  setTestModeForTest(true);
  assert.equal(isTestMode(), true);
  setTestModeForTest(false);
  assert.equal(isTestMode(), false);
});

test("device telemetry switch", () => {
  const cases: Record<string, boolean> = {
    "": false,
    false: false,
    "0": false,
    maybe: false,
    true: true,
    "1": true,
    TRUE: true,
  };
  for (const [value, expected] of Object.entries(cases)) {
    setup({ DISABLE_DEVICE_TELEMETRY: value });
    assert.equal(isDeviceTelemetryDisabled(), expected, `DISABLE_DEVICE_TELEMETRY=${value}`);
  }
});

test("prevent CDN redirection switch", () => {
  const cases: Record<string, boolean> = {
    "": false,
    false: false,
    maybe: false,
    true: true,
    "1": true,
    TRUE: true,
  };
  for (const [value, expected] of Object.entries(cases)) {
    setup({ ENABLE_PREVENT_CDN_REDIRECTION_HEADER: value });
    assert.equal(
      isPreventCdnRedirectionHeaderEnabled(),
      expected,
      `ENABLE_PREVENT_CDN_REDIRECTION_HEADER=${value}`,
    );
  }
});

test("getBindAddress canonical forms (Go net.ParseIP vectors)", () => {
  const cases: Record<string, string> = {
    "": "0.0.0.0",
    "127.0.0.1": "127.0.0.1",
    "::1": "::1",
    "::": "::",
    "::ffff:1.2.3.4": "1.2.3.4",
    "0:0:0:0:0:ffff:1.2.3.4": "1.2.3.4",
    "2001:0db8:0000:0000:0000:ff00:0042:8329": "2001:db8::ff00:42:8329",
    "1:0:0:2:0:0:0:3": "1:0:0:2::3",
    "0:0:1:0:0:0:0:1": "0:0:1::1",
    "ff01:0:0:0:0:0:0:101": "ff01::101",
    "1:2:3:4:5:6:7:8": "1:2:3:4:5:6:7:8",
    "1:2:3:4:5:6:7:0": "1:2:3:4:5:6:7:0",
  };
  for (const [value, expected] of Object.entries(cases)) {
    setup({ BIND_TO_ADDRESS: value });
    assert.equal(getBindAddress(), expected, `BIND_TO_ADDRESS=${value}`);
  }
});

test("getBindAddress invalid aborts", () => {
  for (const value of ["invalid", "01.2.3.4", "1.2.3", "fe80::1%eth0", "1::2::3", "256.1.1.1", "1.2.3.4 "]) {
    setup({ BIND_TO_ADDRESS: value });
    assert.throws(
      () => getBindAddress(),
      /Invalid BIND_TO_ADDRESS set; must be a valid IP/,
      value,
    );
  }
});

test("validateMasterKey", () => {
  setup();
  assert.throws(() => validateMasterKey(), /Neither AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID nor DB_KEYS_MASTER_KEY_B64 is set/);
  setup({ DB_KEYS_MASTER_KEY_B64: "x" });
  validateMasterKey();
  setup({ AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID: "x" });
  validateMasterKey();
  setup({ AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID: "x", DB_KEYS_MASTER_KEY_B64: "y" });
  assert.throws(() => validateMasterKey(), /Both AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID and DB_KEYS_MASTER_KEY_B64 are set; please set only one/);
  assert.equal(logLines.length, 1);
});

test("bundle diffing numeric config and fallbacks", () => {
  setup();
  assert.equal(bundleDiffingMaxBundleSize(), 64n << 20n);
  assert.equal(bundleDiffingPatchMaxRatio(), 0.3);
  assert.equal(bundleDiffingPatchCacheSize(), 32n << 20n);
  assert.equal(observeIngestLimitPerIp(), 120n);
  assert.equal(observeIngestLimitPerApp(), 6000n);

  setup({
    BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: "bogus",
    BUNDLE_DIFFING_PATCH_MAX_RATIO: "2",
    BUNDLE_DIFFING_PATCH_CACHE_SIZE_MB: "0",
    OBSERVE_INGEST_LIMIT_PER_IP: "-1",
  });
  assert.equal(bundleDiffingMaxBundleSize(), 64n << 20n);
  assert.equal(bundleDiffingPatchMaxRatio(), 0.3);
  assert.equal(bundleDiffingPatchCacheSize(), 0n);
  assert.equal(observeIngestLimitPerIp(), 120n);
});

test("parseMb/parseLimit golden", () => {
  assert.equal(parseMb("1"), 1048576n);
  assert.throws(() => parseMb("0"), /0 is not a usable number of megabytes/);
  assert.throws(() => parseMb("-3"), /-3 is not a usable number of megabytes/);
  assert.throws(() => parseMb("8796093022208"), /is not a usable number of megabytes/);
  assert.throws(() => parseMb("x"), /strconv\.ParseInt: parsing "x": invalid syntax/);
  assert.equal(parseLimit("0"), 0n);
  assert.throws(() => parseLimit("-1"), /-1 is negative/);
  assert.throws(() => parseLimit("1.5"), /invalid syntax/);
});

test("parseRatio Go ParseFloat syntax (Go vectors)", () => {
  assert.equal(parseRatio("0.3"), 0.3);
  assert.equal(parseRatio("1"), 1);
  assert.equal(parseRatio(".5"), 0.5);
  assert.equal(parseRatio("0x1p-2"), 0.25);
  assert.equal(parseRatio("0x1.8p-2"), 0.375);
  assert.equal(parseRatio("0x_1p-1"), 0.5);
  assert.equal(parseRatio("1_0e-1"), 1);
  assert.throws(() => parseRatio("0"), /0 is not in \(0, 1\]/);
  assert.throws(() => parseRatio("1.5"), /1\.5 is not in \(0, 1\]/);
  assert.throws(() => parseRatio("NaN"), /NaN is not in \(0, 1\]/);
  assert.throws(() => parseRatio("+NaN"), /invalid syntax/);
  assert.throws(() => parseRatio("inf"), /\+Inf is not in \(0, 1\]/);
  assert.throws(() => parseRatio("-infinity"), /-Inf is not in \(0, 1\]/);
  assert.throws(() => parseRatio(" 0.5"), /invalid syntax/);
  assert.throws(() => parseRatio("1__0"), /invalid syntax/);
  assert.throws(() => parseRatio("1e1000"), /value out of range/);
  assert.throws(() => parseRatio(""), /invalid syntax/);
});

test("loadConfig numeric validation order and messages", () => {
  setup({
    STORAGE_MODE: "local",
    BASE_URL: "http://test.com",
    JWT_SECRET: "test",
    BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: "0",
  });
  assert.throws(
    () => loadConfig(() => true),
    /Invalid BUNDLE_DIFFING_MAX_BUNDLE_SIZE_MB: 0 is not a usable number of megabytes/,
  );
  setup({
    STORAGE_MODE: "local",
    BASE_URL: "http://test.com",
    JWT_SECRET: "test",
    OBSERVE_INGEST_LIMIT_PER_APP: "-2",
  });
  assert.throws(
    () => loadConfig(() => true),
    /Invalid OBSERVE_INGEST_LIMIT_PER_APP: -2 is negative/,
  );
});

test("env reads fail closed before init; no module-initializer defaults", () => {
  resetConfigForTest();
  assert.equal(defaultEnvValues, null);
  assert.throws(() => getEnv("CACHE_MODE"), ConfigNotInitializedError);
  assert.throws(() => getenv("PORT"), ConfigNotInitializedError);
  // The numeric fallback must not swallow the init guard into a default.
  assert.throws(() => bundleDiffingMaxBundleSize(), ConfigNotInitializedError);
  assert.throws(() => loadConfig(() => true), ConfigNotInitializedError);
  setup();
  assert.equal(getEnv("STORAGE_MODE"), "local");
});

test("init order guards: double init, init after dotenv, double loadConfig", () => {
  setup({ JWT_SECRET: "test" });
  assert.throws(() => initConfigDefaults(() => ""), /called twice/);
  loadConfig(() => true);
  assert.throws(() => loadConfig(() => true), /loadConfig called twice/);
  assert.throws(() => initConfigDefaults(() => ""), /after loadConfig/);

  // init attempted from inside the dotenv loader also fails.
  setup({ JWT_SECRET: "test" });
  assert.throws(
    () =>
      loadConfig(() => {
        initConfigDefaults(() => "");
        return true;
      }),
    /after loadConfig/,
  );
});

test("default logger: stderr shape, prefix, redaction, fatal exit", () => {
  const lines: string[] = [];
  const exits: number[] = [];
  const clock = {
    nowWallNs: () => BigInt(new Date(2026, 11, 31, 23, 59, 58).getTime()) * 1_000_000n,
    nowMonotonicNs: () => 0n,
    now: () => ({ wallNs: 0n, monotonicNs: 0n }),
  };
  resetConfigForTest();
  initConfigDefaults((key) => (key === "HIDE_IP_ADDRESS_IN_LOGS" ? "true" : ""), {
    writeLogLine: (line) => lines.push(line),
    exit: (code) => exits.push(code),
    clock,
  });
  const logger = createDefaultLogger({
    writeLogLine: (line) => lines.push(line),
    exit: (code) => exits.push(code),
    clock,
  });
  logger.printf("peer 203.0.113.7:51234 version 1.2.3.4 done");
  assert.deepEqual(lines, ["2026/12/31 23:59:58 peer REDACTED version 1.2.3.4 done\n"]);
  assert.equal(redactPeerAddresses("[2001:db8::1]:443 and 10.0.0.1:80"), "REDACTED and REDACTED");

  // fatalf writes the line, calls the injected exit(1), and still throws
  // FatalExitError if exit returns.
  assert.throws(
    () => logger.fatalf("Invalid STORAGE_MODE: %s", "bag"),
    (err: unknown) => err instanceof FatalExitError && err.exitCode === 1,
  );
  assert.deepEqual(exits, [1]);
  assert.equal(lines.at(-1), "2026/12/31 23:59:58 Invalid STORAGE_MODE: bag\n");

  // Without redaction enabled the address stays; without an injected
  // exit, fatalf throws FatalExitError for the entry point to exit(1).
  setup({ HIDE_IP_ADDRESS_IN_LOGS: "false" });
  const plain: string[] = [];
  const plainLogger = createDefaultLogger({ writeLogLine: (line) => plain.push(line), clock });
  plainLogger.printf("peer 203.0.113.7:51234");
  assert.match(plain[0], /203\.0\.113\.7:51234/);
  assert.throws(() => plainLogger.fatalf("boom"), FatalExitError);
});

test("testMode cannot flip after loadConfig", () => {
  setup({ JWT_SECRET: "test" });
  setTestModeForTest(true);
  assert.equal(isTestMode(), true);
  setTestModeForTest(false);
  loadConfig(() => true);
  assert.throws(() => setTestModeForTest(true), /cannot flip test mode after loadConfig/);
  setTestModeForTest(false); // same value is a no-op, not a flip
  assert.equal(isTestMode(), false);

  // Composition-root injection at init is the production path.
  resetConfigForTest();
  initConfigDefaults(() => "", { testMode: true });
  assert.equal(isTestMode(), true);
});

test("loadConfig fatal goes through the injected exit path", () => {
  const lines: string[] = [];
  const exits: number[] = [];
  resetConfigForTest();
  initConfigDefaults((key) => (key === "STORAGE_MODE" ? "bag" : ""), {
    writeLogLine: (line) => lines.push(line),
    exit: (code) => exits.push(code),
  });
  assert.throws(() => loadConfig(() => true), FatalExitError);
  assert.deepEqual(exits, [1]);
  assert.match(lines.at(-1) ?? "", /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} Invalid STORAGE_MODE: bag\n$/);
});
