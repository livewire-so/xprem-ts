// Port of migrate_infra_to_db_test.go and seal_legacy_keys_test.go
// assertions. The keyStore seam is faked with the same observable
// contract Go's keyStore has ("" on unreadable, AAD = appId|half);
// sealing itself is the real crypto port, so the round trip and
// canonical-id binding are proven, not mocked.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AppConfig,
  KeysConfig,
  keysModeAwssm,
  keysModeDatabase,
  keysModeEnvironment,
  keysModeLocal,
} from "../../../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../../config/config.ts";
import {
  generateRSAKeyPair,
  signRSASHA256,
  unsealAESGCM,
} from "../../../crypto/crypto.ts";
import { stringFromUtf8, utf8Bytes } from "../../../gostd/strings.ts";
import { MigrateLegacyAppParams } from "../pgdb/queries.sql.ts";
import { toPgUUID, type Executor } from "../pgdb/runtime.ts";
import {
  initMigrateInfraToDbMigration,
  parseRfc3339ToTz,
  sealLegacyKeysIntoDB,
  upMigrateEnvJson,
  type MigrateInfraDeps,
} from "./20260613110419_migrate_infra_to_db.ts";
import { setEngine } from "./engine.ts";

const env = new Map<string, string>();
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: {
      printf: () => undefined,
      fatalf: () => {
        throw new Error("fatal");
      },
    },
  });
}

const masterKey = utf8Bytes("0123456789abcdef0123456789abcdef");

function fakeDeps(
  keys: { publicKey: string; privateKey: string },
  master: Uint8Array = masterKey,
): MigrateInfraDeps {
  const unused = async (): Promise<never> => {
    throw new Error("unused seam");
  };
  return {
    mainPublicKey: async () => keys.publicKey,
    mainPrivateKey: async () => keys.privateKey,
    readDbKeysMasterKey: async () => master,
    appKeyAad: (appId, publicKey) =>
      utf8Bytes(`${appId}|${publicKey ? "public" : "private"}`),
    getBranches: unused,
    getRuntimeVersionsWithUpdateStats: unused,
    getChannels: unused,
    getUpdatesByRunTimeVersionAndBranchName: unused,
    getUpdateType: unused,
    getUpdateCheckStatus: unused,
  };
}

const ctx = new AbortController().signal;
const nilTx = null as unknown as Executor;

test("TestUpMigrateEnvJSONNoOpsWithoutLegacyAppId", async () => {
  setupEnv({ EXPO_APP_ID: "" });
  setEngine(null);
  initMigrateInfraToDbMigration(null);
  await upMigrateEnvJson(ctx, nilTx);
});

test("TestUpMigrateEnvJSONNoOpsWithBlankLegacyAppId", async () => {
  setupEnv({ EXPO_APP_ID: "   " });
  setEngine(null);
  initMigrateInfraToDbMigration(null);
  await upMigrateEnvJson(ctx, nilTx);
});

test("upMigrateEnvJson reuses the goose transaction, no second checkout", async () => {
  setupEnv({
    EXPO_APP_ID: "11111111-1111-1111-1111-111111111111",
    EXPO_ACCESS_TOKEN: "token",
    KEYS_STORAGE_TYPE: "aws-secrets-manager",
    AWSSM_EXPO_PUBLIC_KEY_SECRET_ID: "pub-secret",
    AWSSM_EXPO_PRIVATE_KEY_SECRET_ID: "priv-secret",
  });
  // No injected engine: the import must run on the handed goose
  // transaction alone. A second pool checkout (the old engine
  // transaction) deadlocks a pool of one under the D-5 runner.
  setEngine(null);
  const deps = fakeDeps({ publicKey: "", privateKey: "" });
  deps.getBranches = async () => null;
  deps.getChannels = async () => null;
  initMigrateInfraToDbMigration(deps);
  const statements: string[] = [];
  const gooseTx: Executor = {
    query: async (text: string) => {
      statements.push(text);
      return { rows: [], rowCount: 1 };
    },
    transaction: async () => {
      throw new Error("second transaction checkout");
    },
  };
  await upMigrateEnvJson(ctx, gooseTx);
  assert.equal(statements.length, 1);
  assert.ok(statements[0].includes("MigrateLegacyApp"));
  initMigrateInfraToDbMigration(null);
});

test("TestSealLegacyKeysIntoDBPreservesLocalKeyPair", async () => {
  setupEnv();
  const [pub, priv] = await generateRSAKeyPair();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: pub, privateKey: priv }),
  );
  const app = new AppConfig({
    id: "11111111-1111-1111-1111-111111111111",
    keys: new KeysConfig({
      mode: keysModeLocal,
      publicPath: "/keys/public-key.pem",
      privatePath: "/keys/private-key.pem",
    }),
  });
  const params = new MigrateLegacyAppParams({
    pathPublicKey: "/keys/public-key.pem",
    pathPrivateKey: "/keys/private-key.pem",
  });
  await sealLegacyKeysIntoDB(app, params);
  assert.equal(params.keysMode, keysModeDatabase);
  assert.equal(params.pathPublicKey, null);
  assert.equal(params.pathPrivateKey, null);
  assert.ok(params.sealedPublicKey !== null);
  assert.ok(params.sealedPrivateKey !== null);
  const unsealedPub = await unsealAESGCM(
    params.sealedPublicKey as string,
    masterKey,
    utf8Bytes(`${app.id}|public`),
  );
  const unsealedPriv = await unsealAESGCM(
    params.sealedPrivateKey as string,
    masterKey,
    utf8Bytes(`${app.id}|private`),
  );
  assert.equal(stringFromUtf8(unsealedPub), pub);
  assert.equal(stringFromUtf8(unsealedPriv), priv);
  initMigrateInfraToDbMigration(null);
});

test("TestSealLegacyKeysIntoDBPreservesEnvironmentKeyPair", async () => {
  setupEnv();
  const [pub, priv] = await generateRSAKeyPair();
  // keyStore decodes the b64 env vars; the seam returns the PEM.
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: pub, privateKey: priv }),
  );
  const app = new AppConfig({
    id: "22222222-2222-2222-2222-222222222222",
    keys: new KeysConfig({
      mode: keysModeEnvironment,
      publicB64: "cHVi",
      privateB64: "cHJpdg==",
    }),
  });
  const params = new MigrateLegacyAppParams();
  await sealLegacyKeysIntoDB(app, params);
  assert.equal(params.keysMode, keysModeDatabase);
  const unsealedPriv = await unsealAESGCM(
    params.sealedPrivateKey as string,
    masterKey,
    utf8Bytes(`${app.id}|private`),
  );
  assert.equal(stringFromUtf8(unsealedPriv), priv);
  initMigrateInfraToDbMigration(null);
});

test("TestSealedLocalKeyStillSigns", async () => {
  setupEnv();
  const [pub, priv] = await generateRSAKeyPair();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: pub, privateKey: priv }),
  );
  const app = new AppConfig({
    id: "33333333-3333-3333-3333-333333333333",
    keys: new KeysConfig({
      mode: keysModeLocal,
      publicPath: "/keys/public-key.pem",
      privatePath: "/keys/private-key.pem",
    }),
  });
  const params = new MigrateLegacyAppParams();
  await sealLegacyKeysIntoDB(app, params);
  const unsealed = await unsealAESGCM(
    params.sealedPrivateKey as string,
    masterKey,
    utf8Bytes(`${app.id}|private`),
  );
  const signature = await signRSASHA256(
    utf8Bytes("some-manifest-body"),
    stringFromUtf8(unsealed),
  );
  assert.ok(signature.length > 0);
  initMigrateInfraToDbMigration(null);
});

test("TestSealLegacyKeysIntoDBLeavesAWSSecretsManagerAlone", async () => {
  setupEnv();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: "", privateKey: "" }),
  );
  const app = new AppConfig({
    id: "44444444-4444-4444-4444-444444444444",
    keys: new KeysConfig({
      mode: keysModeAwssm,
      publicSecretId: "expo-public-secret-id",
      privateSecretId: "expo-private-secret-id",
    }),
  });
  const params = new MigrateLegacyAppParams({
    awsSecretIdPublic: "expo-public-secret-id",
    awsSecretIdPrivate: "expo-private-secret-id",
  });
  await sealLegacyKeysIntoDB(app, params);
  assert.equal(params.sealedPublicKey, null);
  assert.equal(params.sealedPrivateKey, null);
  assert.equal(params.awsSecretIdPublic, "expo-public-secret-id");
  initMigrateInfraToDbMigration(null);
});

test("TestSealLegacyKeysIntoDBFailsWhenKeysAreUnreadable", async () => {
  setupEnv();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: "", privateKey: "" }),
  );
  const app = new AppConfig({
    id: "55555555-5555-5555-5555-555555555555",
    keys: new KeysConfig({
      mode: keysModeLocal,
      publicPath: "/nope/public.pem",
      privatePath: "/nope/private.pem",
    }),
  });
  const params = new MigrateLegacyAppParams();
  await assert.rejects(() => sealLegacyKeysIntoDB(app, params));
  assert.equal(params.sealedPrivateKey, null);
  initMigrateInfraToDbMigration(null);
});

test("TestSealLegacyKeysIntoDBNamesMissingKeyEnvVars", async () => {
  setupEnv();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: "pub", privateKey: "priv" }),
  );
  for (const keys of [
    new KeysConfig({ mode: keysModeLocal }),
    new KeysConfig({ mode: keysModeEnvironment, publicB64: "notempty" }),
  ]) {
    const app = new AppConfig({
      id: "77777777-7777-7777-7777-777777777777",
      keys,
    });
    const params = new MigrateLegacyAppParams();
    await assert.rejects(
      () => sealLegacyKeysIntoDB(app, params),
      /KEYS_STORAGE_TYPE/,
    );
    assert.equal(params.sealedPrivateKey, null);
  }
  initMigrateInfraToDbMigration(null);
});

test("TestSealLegacyKeysIntoDBFailsWithoutMasterKey", async () => {
  setupEnv();
  const [pub, priv] = await generateRSAKeyPair();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: pub, privateKey: priv }, new Uint8Array(0)),
  );
  const app = new AppConfig({
    id: "66666666-6666-6666-6666-666666666666",
    keys: new KeysConfig({
      mode: keysModeLocal,
      publicPath: "/keys/public-key.pem",
      privatePath: "/keys/private-key.pem",
    }),
  });
  const params = new MigrateLegacyAppParams();
  await assert.rejects(
    () => sealLegacyKeysIntoDB(app, params),
    /needs a 32-byte master key, got 0 bytes/,
  );
  initMigrateInfraToDbMigration(null);
});

test("TestCanonicalAppIdMatchesWhatTheRowReadsBack", () => {
  for (const raw of [
    "11111111-aaaa-4bbb-8ccc-111111111111",
    "11111111-AAAA-4BBB-8CCC-111111111111",
    "{11111111-aaaa-4bbb-8ccc-111111111111}",
    "urn:uuid:11111111-aaaa-4bbb-8ccc-111111111111",
  ]) {
    assert.equal(toPgUUID(raw), "11111111-aaaa-4bbb-8ccc-111111111111");
  }
});

test("TestSealLegacyKeysBindsToCanonicalAppId", async () => {
  setupEnv();
  const [pub, priv] = await generateRSAKeyPair();
  initMigrateInfraToDbMigration(
    fakeDeps({ publicKey: pub, privateKey: priv }),
  );
  const canonical = "77777777-aaaa-4bbb-8ccc-777777777777";
  const app = new AppConfig({
    id: canonical,
    keys: new KeysConfig({
      mode: keysModeLocal,
      publicPath: "/keys/public-key.pem",
      privatePath: "/keys/private-key.pem",
    }),
  });
  const params = new MigrateLegacyAppParams();
  await sealLegacyKeysIntoDB(app, params);
  const unsealed = await unsealAESGCM(
    params.sealedPrivateKey as string,
    masterKey,
    utf8Bytes(`${canonical}|private`),
  );
  assert.equal(stringFromUtf8(unsealed), priv);
  initMigrateInfraToDbMigration(null);
});

test("parseRfc3339ToTz: RFC3339, legacy millis, malformed fallback", () => {
  setupEnv();
  assert.equal(
    parseRfc3339ToTz("2026-01-02T03:04:05Z", "createdAt"),
    1767323045000000000n,
  );
  assert.equal(parseRfc3339ToTz("1767323045000", "createdAt"), 1767323045000000000n);
  const fallback = parseRfc3339ToTz("not-a-time", "createdAt");
  assert.ok(fallback !== null && fallback > 0n);
});
