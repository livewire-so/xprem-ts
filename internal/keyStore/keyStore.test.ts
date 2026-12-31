// Port of internal/keyStore/keyStore_test.go, adapted to the async
// seams: local key files through initKeyStoreDeps, the master key
// through env config.

import assert from "node:assert/strict";
import test from "node:test";

import {
  AppConfig,
  KeysConfig,
  SigningKey,
  keysModeDatabase,
  keysModeEnvironment,
  keysModeLocal,
} from "../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { sealAESGCM } from "../crypto/crypto.ts";
import { base64StdEncode } from "../gostd/encoding_base64.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { errorsIs } from "../types/errors.ts";
import {
  appKeyAad,
  decodeB64,
  getPrivateCloudfrontKey,
  hasPrivateCloudfrontKey,
  initKeyStoreDeps,
  mainPrivateKey,
  mainPublicKey,
  readDbKeysMasterKey,
  resetKeyStoreDepsForTest,
} from "./keyStore.ts";
import {
  errUnknownSigningKey,
  privateSigningKey,
  readPublicKey,
  readableSecret,
  sealKeyPair,
  sealedKeyAad,
} from "./signing_keys.ts";

const dec = new TextDecoder();
const masterKey = new Uint8Array(32).fill(7);
const masterKeyB64 = base64StdEncode(masterKey);

let env: Map<string, string>;
let files: Map<string, string>;

function setup(overrides: Record<string, string> = {}): void {
  resetConfigForTest();
  resetKeyStoreDepsForTest();
  env = new Map(Object.entries(overrides));
  files = new Map();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: { printf: () => {}, fatalf: (format) => { throw new Error(format); } },
  });
  initKeyStoreDeps({
    readFile: async (path) => {
      const content = files.get(path);
      if (content === undefined) {
        throw new Error(`open ${path}: no such file or directory`);
      }
      return utf8Bytes(content);
    },
    print: () => {},
  });
}

function teardown(): void {
  resetKeyStoreDepsForTest();
  resetConfigForTest();
}

function appWithKeys(id: string, keys: KeysConfig): AppConfig {
  return new AppConfig({ id, keys });
}

test("environment keys are isolated per app and empty when unconfigured", async () => {
  setup();
  try {
    const app = appWithKeys(
      "app-1",
      new KeysConfig({
        mode: keysModeEnvironment,
        publicB64: base64StdEncode(utf8Bytes("public-pem")),
        privateB64: base64StdEncode(utf8Bytes("private-pem")),
      }),
    );
    assert.equal(await mainPublicKey(app), "public-pem");
    assert.equal(await mainPrivateKey(app), "private-pem");
    assert.equal(await privateSigningKey(app, "main"), "private-pem");

    const bare = appWithKeys("app-2", new KeysConfig({ mode: keysModeEnvironment }));
    assert.equal(await mainPublicKey(bare), "");
    assert.equal(await mainPrivateKey(bare), "");
    await assert.rejects(
      () => privateSigningKey(bare, "main"),
      /could not load the app signing key/,
    );
    await assert.rejects(
      () => privateSigningKey(app, "retired-key"),
      (err: unknown) => errorsIs(err, errUnknownSigningKey),
    );
  } finally {
    teardown();
  }
});

test("local keys read through the fs seam and fail closed without it", async () => {
  setup();
  try {
    files.set("/keys/public.pem", "local-public");
    files.set("/keys/private.pem", "local-private");
    const app = appWithKeys(
      "app-1",
      new KeysConfig({
        mode: keysModeLocal,
        publicPath: "/keys/public.pem",
        privatePath: "/keys/private.pem",
      }),
    );
    assert.equal(await mainPublicKey(app), "local-public");
    assert.equal(await mainPrivateKey(app), "local-private");

    resetKeyStoreDepsForTest();
    assert.equal(await mainPublicKey(app), "");
    await assert.rejects(
      () => privateSigningKey(app, "main"),
      /could not load the app signing key/,
    );
  } finally {
    teardown();
  }
});

test("database keys round-trip only for their app, key id, and half", async () => {
  setup({ DB_KEYS_MASTER_KEY_B64: masterKeyB64 });
  try {
    assert.deepEqual(await readDbKeysMasterKey(), masterKey);
    const sealed = await sealKeyPair("app-1", "main", "db-public", "db-private");
    assert.equal(sealed.mode, keysModeDatabase);
    const app = appWithKeys("app-1", sealed);
    assert.equal(await mainPublicKey(app), "db-public");
    assert.equal(await mainPrivateKey(app), "db-private");

    // The same blob under another app id does not open.
    const otherApp = appWithKeys("app-2", sealed);
    assert.equal(await mainPublicKey(otherApp), "");
    assert.equal(await mainPrivateKey(otherApp), "");

    // Swapped halves do not open.
    const swapped = appWithKeys(
      "app-1",
      new KeysConfig({
        mode: keysModeDatabase,
        sealedPublicKey: sealed.sealedPrivateKey,
        sealedPrivateKey: sealed.sealedPublicKey,
      }),
    );
    assert.equal(await mainPublicKey(swapped), "");
    assert.equal(await mainPrivateKey(swapped), "");

    // An additional key is bound to its key id.
    const additional = await sealKeyPair("app-1", "key-2", "add-public", "add-private");
    const withAdditional = new AppConfig({
      id: "app-1",
      keys: sealed,
      additionalSigningKeys: new Map([
        ["key-2", new SigningKey({ keys: additional })],
      ]),
    });
    assert.equal(
      await readPublicKey(withAdditional, "key-2", async () => ""),
      "add-public",
    );
    const wrongId = new AppConfig({
      id: "app-1",
      keys: sealed,
      additionalSigningKeys: new Map([
        ["key-3", new SigningKey({ keys: additional })],
      ]),
    });
    await assert.rejects(() => readPublicKey(wrongId, "key-3", async () => ""));
  } finally {
    teardown();
  }
});

test("sealed AAD layout: main key has no key-id segment, additional keys do", async () => {
  setup({ DB_KEYS_MASTER_KEY_B64: masterKeyB64 });
  try {
    assert.equal(dec.decode(appKeyAad("app-1", true)), "app-1|public");
    assert.equal(dec.decode(appKeyAad("app-1", false)), "app-1|private");
    assert.equal(dec.decode(sealedKeyAad("app-1", "main", true)), "app-1|public");
    assert.equal(
      dec.decode(sealedKeyAad("app-1", "key-2", false)),
      "app-1|key-2|private",
    );

    // A blob sealed by hand with the main-key AAD opens as the main key.
    const handSealed = await sealAESGCM(
      utf8Bytes("hand-public"),
      masterKey,
      utf8Bytes("app-1|public"),
    );
    const handSealedPrivate = await sealAESGCM(
      utf8Bytes("hand-private"),
      masterKey,
      utf8Bytes("app-1|private"),
    );
    const app = appWithKeys(
      "app-1",
      new KeysConfig({
        mode: keysModeDatabase,
        sealedPublicKey: handSealed,
        sealedPrivateKey: handSealedPrivate,
      }),
    );
    assert.equal(await mainPublicKey(app), "hand-public");

    // Missing master key fails closed.
    env.set("DB_KEYS_MASTER_KEY_B64", "");
    assert.deepEqual(await readDbKeysMasterKey(), new Uint8Array(0));
    assert.equal(await mainPublicKey(app), "");
    await assert.rejects(() => sealKeyPair("app-1", "main", "a", "b"));
  } finally {
    teardown();
  }
});

test("cloudfront key source follows KEYS_STORAGE_TYPE without fallback", async () => {
  setup({
    KEYS_STORAGE_TYPE: "environment",
    PRIVATE_CLOUDFRONT_KEY_B64: base64StdEncode(utf8Bytes("cf-env-key")),
    PRIVATE_CLOUDFRONT_KEY_PATH: "/keys/cf.pem",
  });
  try {
    files.set("/keys/cf.pem", "cf-file-key");
    assert.equal(await getPrivateCloudfrontKey(), "cf-env-key");
    assert.equal(await hasPrivateCloudfrontKey(), true);

    env.set("KEYS_STORAGE_TYPE", "local");
    assert.equal(await getPrivateCloudfrontKey(), "cf-file-key");

    // The selected source is empty: no fallback to the other source.
    env.set("PRIVATE_CLOUDFRONT_KEY_PATH", "");
    assert.equal(await getPrivateCloudfrontKey(), "");
    assert.equal(await hasPrivateCloudfrontKey(), false);

    // Unset mode tries b64 before path.
    env.set("KEYS_STORAGE_TYPE", "");
    env.set("PRIVATE_CLOUDFRONT_KEY_PATH", "/keys/cf.pem");
    assert.equal(await getPrivateCloudfrontKey(), "cf-env-key");

    // A secret id counts as present without reading it.
    env.set("KEYS_STORAGE_TYPE", "aws-secrets-manager");
    env.set("AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID", "cf-secret");
    assert.equal(await hasPrivateCloudfrontKey(), true);
  } finally {
    teardown();
  }
});

test("decodeB64 and readableSecret fail closed without leaking values", () => {
  setup();
  try {
    assert.equal(decodeB64(""), "");
    assert.equal(decodeB64("!!!not-base64!!!"), "");
    assert.equal(decodeB64(base64StdEncode(utf8Bytes("pem"))), "pem");
    assert.equal(readableSecret("name", "value", null), "value");
    assert.throws(
      () => readableSecret("name", "", null),
      /secret "name" could not be read/,
    );
    assert.throws(
      () => readableSecret("name", "value", new Error("down")),
      /secret "name" could not be read/,
    );
  } finally {
    teardown();
  }
});
