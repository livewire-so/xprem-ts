// Port of config/apps_test.go. Env arrives through the injected lookup
// instead of os.Setenv; the cases and assertions are the Go ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AppConfig,
  getAppConfig,
  keysModeAwssm,
  keysModeDatabase,
  keysModeEnvironment,
  keysModeGcpsm,
  keysModeLocal,
  KeysConfig,
  legacyFallbackAppId,
  listAppIds,
  listApps,
  loadAppsFromFlatEnv,
  maxAppIdLen,
  resetAppsForTest,
  secretManagerKeys,
  setAppsForTest,
  SigningKey,
  validateApp,
  validateKeys,
} from "./apps.ts";
import { initConfigDefaults, resetConfigForTest } from "./config.ts";

// stubPemB64 is the base64 encoding of a tiny PEM-shaped byte string used
// throughout the tests to satisfy validatePemKeyB64. Real key content is
// not required, the validator only checks for the BEGIN marker.
const stubPemB64 = "LS0tLS1CRUdJTiBURVNUIEtFWS0tLS0tCnRlc3RkYXRhCi0tLS0tRU5EIFRFU1QgS0VZLS0tLS0K";

const env = new Map<string, string>();

function resetAppsEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetAppsForTest();
}

function localApp(id: string, name = ""): AppConfig {
  return new AppConfig({
    id,
    name,
    accessToken: "t",
    keys: new KeysConfig({ mode: keysModeLocal, publicPath: "/p", privatePath: "/q" }),
  });
}

test("validateApp accepts each mode", () => {
  resetAppsEnv();
  const cases: Record<string, AppConfig> = {
    local: new AppConfig({
      id: "app-1",
      accessToken: "token",
      keys: new KeysConfig({ mode: keysModeLocal, publicPath: "/keys/pub.pem", privatePath: "/keys/priv.pem" }),
    }),
    "aws-secrets-manager": new AppConfig({
      id: "app-1",
      accessToken: "token",
      keys: new KeysConfig({ mode: keysModeAwssm, publicSecretId: "/eoota/pub", privateSecretId: "/eoota/priv" }),
    }),
    environment: new AppConfig({
      id: "app-1",
      accessToken: "token",
      keys: new KeysConfig({ mode: keysModeEnvironment, publicB64: stubPemB64, privateB64: stubPemB64 }),
    }),
  };
  for (const [name, app] of Object.entries(cases)) {
    validateApp(app, 0);
    assert.ok(true, name);
  }
});

test("validateApp rejects bad id", () => {
  resetAppsEnv();
  const cases: Record<string, string> = {
    empty: "",
    slash: "foo/bar",
    backslash: "foo\\bar",
    space: "foo bar",
    tab: "foo\tbar",
    newline: "foo\nbar",
    "carriage-return": "foo\rbar",
    "null-byte": "foo\x00bar",
    "control-char": "foo\x01bar",
    dot: ".",
    dotdot: "..",
    "unicode-letter": "app-é",
    "unicode-cjk": "app中",
    "unicode-slash": "app∕bar",
    "fullwidth-slash": "app／bar",
    colon: "app:1",
    plus: "app+1",
    at: "app@1",
    emoji: "app🚀",
  };
  for (const [name, badId] of Object.entries(cases)) {
    const app = localApp(badId);
    app.accessToken = "token";
    assert.throws(() => validateApp(app, 0), /apps\[0\]\.id/, name);
  }
});

test("validateApp rejects reserved ids, case-insensitively", () => {
  resetAppsEnv();
  for (const id of ["api", "assets", "auth", "dashboard", "hc", "manifest", "metrics", "API", "Dashboard"]) {
    assert.throws(() => validateApp(localApp(id), 0), /collides with a top-level route/, id);
  }
});

test("validateApp id length bounds", () => {
  resetAppsEnv();
  assert.throws(() => validateApp(localApp("a".repeat(maxAppIdLen + 1)), 0), /exceeds max length/);
  validateApp(localApp("a".repeat(maxAppIdLen)), 0);
});

test("validateApp rejects missing access token", () => {
  resetAppsEnv();
  const app = localApp("app-1");
  app.accessToken = "";
  assert.throws(() => validateApp(app, 2), /apps\[2\]\.accessToken/);
});

test("validateKeys rejects missing mode fields", () => {
  resetAppsEnv();
  const cases: Record<string, KeysConfig> = {
    "local missing public": new KeysConfig({ mode: keysModeLocal, privatePath: "/q" }),
    "local missing private": new KeysConfig({ mode: keysModeLocal, publicPath: "/p" }),
    "aws-sm missing public": new KeysConfig({ mode: keysModeAwssm, privateSecretId: "/q" }),
    "aws-sm missing private": new KeysConfig({ mode: keysModeAwssm, publicSecretId: "/p" }),
    "environment missing public": new KeysConfig({ mode: keysModeEnvironment, privateB64: "xx" }),
    "environment missing private": new KeysConfig({ mode: keysModeEnvironment, publicB64: "xx" }),
  };
  for (const [name, k] of Object.entries(cases)) {
    assert.throws(() => validateKeys(k, "apps[0].keys"), /requires/, name);
  }
});

test("validateKeys rejects cross-mode fields", () => {
  resetAppsEnv();
  const cases: Record<string, KeysConfig> = {
    "local with aws-sm field": new KeysConfig({ mode: keysModeLocal, publicPath: "/p", privatePath: "/q", publicSecretId: "leaked" }),
    "local with b64 field": new KeysConfig({ mode: keysModeLocal, publicPath: "/p", privatePath: "/q", publicB64: "leaked" }),
    "aws-sm with local field": new KeysConfig({ mode: keysModeAwssm, publicSecretId: "/p", privateSecretId: "/q", publicPath: "leaked" }),
    "aws-sm with b64 field": new KeysConfig({ mode: keysModeAwssm, publicSecretId: "/p", privateSecretId: "/q", privateB64: "leaked" }),
    "environment with local field": new KeysConfig({ mode: keysModeEnvironment, publicB64: "xx", privateB64: "yy", publicPath: "leaked" }),
    "environment with aws-sm field": new KeysConfig({ mode: keysModeEnvironment, publicB64: "xx", privateB64: "yy", privateSecretId: "leaked" }),
  };
  for (const [name, k] of Object.entries(cases)) {
    assert.throws(() => validateKeys(k, "apps[0].keys"), /must not set/, name);
  }
});

test("validateKeys GCP SM mode", () => {
  const pub = "projects/p/secrets/xprem-public/versions/1";
  const priv = "projects/p/secrets/xprem-private/versions/latest";

  resetAppsEnv({ DB_URL: "postgres://fake" });
  validateKeys(new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: pub, privateSecretVersionName: priv }), "keysConfig");

  resetAppsEnv({ DB_URL: "" });
  assert.throws(
    () => validateKeys(new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: pub, privateSecretVersionName: priv }), "keysConfig"),
    /not allowed when DB_URL is not set/,
  );

  resetAppsEnv({ DB_URL: "postgres://fake" });
  const cases: Record<string, [KeysConfig, RegExp]> = {
    "missing public": [new KeysConfig({ mode: keysModeGcpsm, privateSecretVersionName: priv }), /requires/],
    "missing private": [new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: pub }), /requires/],
    "with aws-sm field": [
      new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: pub, privateSecretVersionName: priv, publicSecretId: "leaked" }),
      /must not set/,
    ],
    "bare secret name": [
      new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: "projects/p/secrets/xprem-public", privateSecretVersionName: priv }),
      /keysConfig\.publicSecretVersionName/,
    ],
    "secret id instead of resource name": [
      new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: pub, privateSecretVersionName: "xprem-private" }),
      /keysConfig\.privateSecretVersionName/,
    ],
    "characters outside a resource name": [
      new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: "projects/p/secrets/../versions/1?alt=json", privateSecretVersionName: priv }),
      /keysConfig\.publicSecretVersionName/,
    ],
    "database with gcp-sm field": [
      new KeysConfig({ mode: keysModeDatabase, privateSecretVersionName: priv }),
      /must not set/,
    ],
    "aws-sm with gcp-sm field": [
      new KeysConfig({ mode: keysModeAwssm, publicSecretId: "/p", privateSecretId: "/q", publicSecretVersionName: pub }),
      /must not set/,
    ],
    "trailing newline": [
      new KeysConfig({ mode: keysModeGcpsm, publicSecretVersionName: pub + "\n", privateSecretVersionName: priv }),
      /keysConfig\.publicSecretVersionName/,
    ],
  };
  for (const [name, [keys, message]] of Object.entries(cases)) {
    assert.throws(() => validateKeys(keys, "keysConfig"), message, name);
  }
});

test("validateKeys environment rejects invalid base64 and non-PEM", () => {
  resetAppsEnv();
  assert.throws(
    () => validateKeys(new KeysConfig({ mode: keysModeEnvironment, publicB64: "not-base64!!", privateB64: stubPemB64 }), "apps[0].keys"),
    /invalid base64.*publicB64|publicB64.*invalid base64/,
  );
  assert.throws(
    () => validateKeys(new KeysConfig({ mode: keysModeEnvironment, publicB64: stubPemB64, privateB64: "aGVsbG8td29ybGQ=" }), "apps[0].keys"),
    /privateB64: decoded value is not a PEM key/,
  );
});

test("validateKeys rejects missing or unknown mode", () => {
  resetAppsEnv();
  assert.throws(() => validateKeys(new KeysConfig(), "apps[0].keys"), /required/);
  assert.throws(() => validateKeys(new KeysConfig({ mode: "env-b64" }), "apps[0].keys"), /invalid.*environment/);
});

test("loadAppsFromFlatEnv local mode, default and explicit", () => {
  for (const storageType of ["local", undefined]) {
    resetAppsEnv({
      EXPO_APP_ID: "solo",
      EXPO_ACCESS_TOKEN: "tok",
      ...(storageType ? { KEYS_STORAGE_TYPE: storageType } : {}),
      PUBLIC_LOCAL_EXPO_KEY_PATH: "/k/pub.pem",
      PRIVATE_LOCAL_EXPO_KEY_PATH: "/k/priv.pem",
    });
    loadAppsFromFlatEnv();
    const a = getAppConfig("solo");
    assert.equal(a.keys.mode, keysModeLocal);
    assert.equal(a.keys.publicPath, "/k/pub.pem");
    assert.equal(a.keys.privatePath, "/k/priv.pem");
    assert.equal(a.accessToken, "tok");
  }
});

test("loadAppsFromFlatEnv aws-sm and environment modes", () => {
  resetAppsEnv({
    EXPO_APP_ID: "solo",
    EXPO_ACCESS_TOKEN: "tok",
    KEYS_STORAGE_TYPE: "aws-secrets-manager",
    AWSSM_EXPO_PUBLIC_KEY_SECRET_ID: "/eoota/pub",
    AWSSM_EXPO_PRIVATE_KEY_SECRET_ID: "/eoota/priv",
  });
  loadAppsFromFlatEnv();
  let a = getAppConfig("solo");
  assert.equal(a.keys.mode, keysModeAwssm);
  assert.equal(a.keys.publicSecretId, "/eoota/pub");
  assert.equal(a.keys.privateSecretId, "/eoota/priv");

  resetAppsEnv({
    EXPO_APP_ID: "solo",
    EXPO_ACCESS_TOKEN: "tok",
    KEYS_STORAGE_TYPE: "environment",
    PUBLIC_EXPO_KEY_B64: stubPemB64,
    PRIVATE_EXPO_KEY_B64: stubPemB64,
  });
  loadAppsFromFlatEnv();
  a = getAppConfig("solo");
  assert.equal(a.keys.mode, keysModeEnvironment);
  assert.equal(a.keys.publicB64, stubPemB64);
});

test("loadAppsFromFlatEnv rejects unknown storage type and missing token", () => {
  resetAppsEnv({ EXPO_APP_ID: "solo", EXPO_ACCESS_TOKEN: "tok", KEYS_STORAGE_TYPE: "vault" });
  assert.throws(() => loadAppsFromFlatEnv(), /flat env \(EXPO_APP_ID\): apps\[0\]\.keys\.mode is required/);

  resetAppsEnv({ EXPO_APP_ID: "solo" });
  assert.throws(() => loadAppsFromFlatEnv(), /accessToken/);
});

test("loadAppsFromFlatEnv nothing set returns actionable error", () => {
  resetAppsEnv();
  assert.throws(() => loadAppsFromFlatEnv(), /EXPO_APP_ID.*control plane/);
});

test("getAppConfig unknown id, listAppIds", () => {
  resetAppsEnv();
  assert.deepEqual(listAppIds(), []);
  setAppsForTest([localApp("c"), localApp("a"), localApp("b")]);
  assert.deepEqual(listAppIds(), ["a", "b", "c"]);
  assert.throws(() => getAppConfig("unknown"), /unknown app id "unknown"/);
});

test("lookup under repeated concurrent reads", async () => {
  resetAppsEnv();
  const apps: AppConfig[] = [];
  for (let i = 0; i < 50; i++) apps.push(localApp(`app-${i}`));
  setAppsForTest(apps);
  const readers = Array.from({ length: 16 }, async () => {
    for (let i = 0; i < 500; i++) {
      getAppConfig(`app-${i % 50}`);
      listAppIds();
      await Promise.resolve();
    }
  });
  await Promise.all(readers);
});

test("optional name round-trips through getAppConfig and listApps", () => {
  resetAppsEnv();
  assert.deepEqual(listApps(), []);
  setAppsForTest([localApp("no-name"), localApp("with-name", "Production")]);
  assert.equal(getAppConfig("no-name").name, "");
  assert.equal(getAppConfig("with-name").name, "Production");

  setAppsForTest([localApp("a", "App A"), localApp("b")]);
  const byId = new Map(listApps().map((d) => [d.id, d]));
  assert.equal(byId.get("a")?.name, "App A");
  assert.equal(byId.get("b")?.name, "");
  assert.equal(byId.size, 2);
});

test("resetAppsForTest clears registry", () => {
  resetAppsEnv();
  setAppsForTest([localApp("x")]);
  assert.notDeepEqual(listAppIds(), []);
  resetAppsForTest();
  assert.deepEqual(listAppIds(), []);
  assert.throws(() => getAppConfig("x"));
});

test("legacyFallbackAppId", () => {
  const id = "d8471dfc-c3e9-4e14-afd9-21dc34cc498a";
  resetAppsEnv({ EXPO_APP_ID: id });
  assert.equal(legacyFallbackAppId(), id);

  resetAppsEnv();
  assert.equal(legacyFallbackAppId(), "");

  for (const v of ["true", "1", "True", "TRUE", "t"]) {
    resetAppsEnv({ EXPO_APP_ID: id, SKIP_LEGACY_APP_ID_FALLBACK: v });
    assert.equal(legacyFallbackAppId(), "", `skip=${v}`);
  }
  for (const v of ["false", "0", "", "yes", "nope"]) {
    resetAppsEnv({ EXPO_APP_ID: id, SKIP_LEGACY_APP_ID_FALLBACK: v });
    assert.equal(legacyFallbackAppId(), id, `skip=${v}`);
  }

  resetAppsEnv({ EXPO_APP_ID: `  ${id}\n` });
  assert.equal(legacyFallbackAppId(), id);
});

test("signingKey main/additional/retired semantics", () => {
  resetAppsEnv();
  const app = new AppConfig({
    id: "app-1",
    accessToken: "t",
    createdAt: 123n,
    keys: new KeysConfig({ mode: keysModeDatabase, sealedPublicKey: "pub", sealedPrivateKey: "priv" }),
    additionalSigningKeys: new Map([
      ["gone", new SigningKey({ keys: secretManagerKeys(keysModeAwssm, "gone-public", "gone-private"), createdAt: 7n })],
    ]),
  });
  const [main, mainExists] = app.signingKey("main");
  assert.equal(mainExists, true);
  assert.equal(main.createdAt, 123n);
  assert.equal(main.keys.sealedPrivateKey, "priv");
  assert.equal(app.hasSigningKey("gone"), true);
  assert.equal(app.signingKey("gone")[0].keys.publicSecretId, "gone-public");
  assert.equal(app.hasSigningKey("nope"), false);

  // Retiring the main key: database mode with no private source.
  app.keys = new KeysConfig({ mode: keysModeDatabase, sealedPublicKey: "pub" });
  assert.equal(app.hasSigningKey("main"), false);
  // Local mode cannot retire: empty private path still reports exists.
  app.keys = new KeysConfig({ mode: keysModeLocal, publicPath: "/p" });
  assert.equal(app.hasSigningKey("main"), true);

  const gcp = secretManagerKeys(keysModeGcpsm, "projects/p/secrets/a/versions/1", "projects/p/secrets/b/versions/1");
  assert.equal(gcp.publicSecretVersionName, "projects/p/secrets/a/versions/1");
  assert.equal(gcp.publicSecretId, "");
});

test("listApps/listAppIds bytewise-sorted by id (D-16)", () => {
  resetAppsEnv();
  // Bytewise, not locale: uppercase sorts before lowercase, digits first.
  setAppsForTest([localApp("b-app"), localApp("A-app"), localApp("a-app"), localApp("1-app")]);
  assert.deepEqual(listAppIds(), ["1-app", "A-app", "a-app", "b-app"]);
  assert.deepEqual(
    listApps().map((d) => d.id),
    ["1-app", "A-app", "a-app", "b-app"],
  );
});

test("signingKey returns a copy, not registry key material", () => {
  resetAppsEnv();
  const app = new AppConfig({
    id: "app-1",
    accessToken: "t",
    createdAt: 5n,
    keys: new KeysConfig({ mode: keysModeLocal, publicPath: "/pub", privatePath: "/priv" }),
    additionalSigningKeys: new Map([
      ["extra", new SigningKey({ keys: new KeysConfig({ mode: keysModeLocal, publicPath: "/p2", privatePath: "/q2" }), createdAt: 9n })],
    ]),
  });
  const [main] = app.signingKey("main");
  main.keys.privatePath = "/attacker";
  main.createdAt = 0n;
  assert.equal(app.keys.privatePath, "/priv");
  assert.equal(app.signingKey("main")[0].keys.privatePath, "/priv");
  assert.equal(app.signingKey("main")[0].createdAt, 5n);

  const [extra] = app.signingKey("extra");
  extra.keys.privatePath = "/attacker";
  assert.equal(app.signingKey("extra")[0].keys.privatePath, "/q2");
});
