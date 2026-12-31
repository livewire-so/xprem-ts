// Port of internal/services/signingkeytest/signingkeytest.go.
//
// The signing key tests that the secret manager modes share. Only a
// provider's own package can stand a fake manager in for
// gcp-secret-manager, so each provider package runs them.
//
// Test harness contract (the Go t.Setenv calls have no mirrored
// equivalent): the calling test must have initialized config with
// DB_URL set (isDbMode) before run(), and must restore provider deps
// and services deps afterwards. run() refuses to start otherwise
// instead of silently passing in stateless mode. Assertions throw
// SigningKeyTestFailure; the provider test just awaits run().

import {
  AppConfig,
  KeysConfig,
  SigningKey,
  keysModeGcpsm,
  mainSigningKeyId,
  secretManagerKeys,
  type KeysMode,
} from "../../../config/apps.ts";
import { isDbMode } from "../../../config/config.ts";
import {
  generateRSAKeyPair,
  parseRSAPrivateKeyPEM,
  parseRSAPublicKeyPEM,
  pemDecode,
} from "../../crypto/crypto.ts";
import { parseCertificate } from "../../crypto/x509.ts";
import { base64StdEncode } from "../../gostd/encoding_base64.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { utf8Bytes } from "../../gostd/strings.ts";
import { privateSigningKey, readSecret } from "../../keyStore/signing_keys.ts";
import { initAwsProvider } from "../../providers/aws/aws.ts";
import { errorsAs, errorsIs, PortError } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { AppService, newAppService, type AppRepository } from "../app_service.ts";
import {
  backgroundContext,
  initServicesDeps,
  newUuidString,
  servicesClock,
} from "../request_context.ts";
import {
  addSigningKey,
  errNoOtherWorkingSigningKey,
  retireSigningKey,
} from "../signing_keys.ts";

export class SigningKeyTestFailure extends PortError {
  constructor(message: string) {
    super(message, { code: "SigningKeyTestFailure" });
  }
}

function fail(format: string, ...args: unknown[]): never {
  throw new SigningKeyTestFailure(sprintf(format, ...args));
}

function assertTrue(condition: boolean, label: string): void {
  if (!condition) fail("assertion failed: %s", label);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    fail("%s: got %v, want %v", label, actual, expected);
  }
}

function assertContains(haystack: string, needle: string, label: string): void {
  if (!haystack.includes(needle)) {
    fail("%s: %q does not contain %q", label, haystack, needle);
  }
}

function assertNotContains(haystack: string, needle: string, label: string): void {
  if (haystack.includes(needle)) {
    fail("%s: %q must not contain %q", label, haystack, needle);
  }
}

async function expectError(
  label: string,
  run: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  return fail("%s: expected an error, got none", label);
}

async function expectNoError<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    return fail("%s: unexpected error: %v", label, err);
  }
}

// useAwsSecrets points the AWS provider at a fake Secrets Manager
// through its fetch seam. The returned function gives a secret its
// value, or removes it when empty. Names must be new to the process:
// the values read are memoized.
export function useAwsSecrets(): (name: string, value: string) => void {
  const values = new Map<string, string>();
  initAwsProvider({
    fetch: async (_input, init) => {
      let secretId = "";
      try {
        const bodyText =
          typeof init?.body === "string"
            ? init.body
            : new TextDecoder().decode(init?.body ?? new Uint8Array());
        const parsed: unknown = JSON.parse(bodyText === "" ? "{}" : bodyText);
        if (typeof parsed === "object" && parsed !== null && "SecretId" in parsed) {
          const value = (parsed as { SecretId: unknown }).SecretId;
          if (typeof value === "string") secretId = value;
        }
      } catch {
        // Go ignores the decode error and answers not-found.
      }
      const value = values.get(secretId) ?? "";
      if (value === "") {
        return new Response(
          JSON.stringify({ __type: "ResourceNotFoundException" }),
          {
            status: 400,
            headers: { "Content-Type": "application/x-amz-json-1.1" },
          },
        );
      }
      return new Response(
        JSON.stringify({ Name: secretId, SecretString: value }),
        { headers: { "Content-Type": "application/x-amz-json-1.1" } },
      );
    },
    resolveConfig: () => ({
      region: "eu-west-1",
      credentials: { accessKeyId: "test", secretAccessKey: "test", sessionToken: "" },
      secretsManagerEndpoint: "https://secretsmanager.invalid",
    }),
    logPrintf: () => {},
  });
  return (name: string, value: string) => {
    values.set(name, value);
  };
}

class FakeAppRepo implements AppRepository {
  app: AppConfig;
  keptKeyId = "";

  constructor(app: AppConfig) {
    this.app = app;
  }

  async addSigningKey(
    _ctx: AbortSignal,
    _appId: string,
    keyId: string,
    key: SigningKey,
  ): Promise<void> {
    if (this.app.additionalSigningKeys === null) {
      this.app.additionalSigningKeys = new Map();
    }
    this.app.additionalSigningKeys.set(keyId, key);
  }

  async retireSigningKey(
    _ctx: AbortSignal,
    _appId: string,
    _keyId: string,
    otherKeyId: string,
  ): Promise<void> {
    this.keptKeyId = otherKeyId;
  }

  async insertApp(): Promise<string> {
    return fail("insertApp is not part of the signing key scenarios");
  }

  async deleteAppById(): Promise<void> {
    fail("deleteAppById is not part of the signing key scenarios");
  }

  async getApps(): Promise<never> {
    return fail("getApps is not part of the signing key scenarios");
  }

  async updateAppNameById(): Promise<void> {
    fail("updateAppNameById is not part of the signing key scenarios");
  }

  async updateAppGitUrlById(): Promise<void> {
    fail("updateAppGitUrlById is not part of the signing key scenarios");
  }

  async getAppById(): Promise<AppConfig> {
    return this.app;
  }
}

// weakKeyPair is a pair that parses and matches, of a size Go only
// makes and signs with when asked to. WebCrypto refuses to generate
// below 1024 bits on some runtimes and signs with 512 on others, so
// the pair is a fixed test vector (generated for this file, never a
// real key): the scenario must keep proving the server refuses a
// key it cannot sign with, on every runtime.
const weakPublicKeyPem = `-----BEGIN PUBLIC KEY-----
MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAKz8pQ9JX9vxIo2tBxMuQvsHyr/GMnE/
qkMTL03tBm79xc9MG/lOTwBJ5IQ8gEB/BH/65dcGbvo63znKtilVbKsCAwEAAQ==
-----END PUBLIC KEY-----
`;
const weakPrivateKeyPem = `-----BEGIN RSA PRIVATE KEY-----
MIIBOgIBAAJBAKz8pQ9JX9vxIo2tBxMuQvsHyr/GMnE/qkMTL03tBm79xc9MG/lO
TwBJ5IQ8gEB/BH/65dcGbvo63znKtilVbKsCAwEAAQJAPMfMazGZx9rTDDqWeMvR
ZwiW2YkXIil/dm/gOB4nG4nlGutLrspdXfTD2W//tXNGdThxCJ7ZFA9DRl6H7Ddi
nuQIhANt1U/9xpc8XJ3YJaFezRU38yRul4R3npOh5hdjA/T6HAiEAycpqxPrEXoKv
s8tgOYXdrFLNOBkFuXRqPEiDw4d1Zb0CIBn6g50DiQtAxG0WpAFtuVCIEg5xznpJ
x521dQC5p8DVAiAx9RQD2lV9VHttVr9m3lZoEEPQTJmXNVQLwqQkZ0fQPQIhAMJs
STEOj+TOFoqD0xDmyToD7OSffu4GIZQPBpkdlLXf
-----END RSA PRIVATE KEY-----
`;

function weakKeyPair(): [string, string] {
  return [weakPublicKeyPem, weakPrivateKeyPem];
}

async function keyPair(): Promise<[string, string]> {
  return generateRSAKeyPair();
}

async function requireCertificateOf(
  service: AppService,
  app: AppConfig,
  keyId: string,
  privateKeyPem: string,
): Promise<string> {
  const certificate = await expectNoError(`certificate of ${keyId}`, () =>
    service.certificateFor(backgroundContext(), app, keyId),
  );
  const block = pemDecode(certificate);
  assertTrue(block !== null, `certificate of ${keyId} is PEM`);
  const parsed = parseCertificate((block as { bytes: Uint8Array }).bytes);
  const signer = await parseRSAPrivateKeyPEM(privateKeyPem);
  const certificatePublicKey = await parseRSAPublicKeyPEM(
    spkiPem(parsed.publicKeySpkiDer),
  );
  assertTrue(
    signer.publicKey.equal(certificatePublicKey),
    sprintf("the certificate of %s must verify its signatures", keyId),
  );
  return certificate;
}

function spkiPem(der: Uint8Array): string {
  return (
    "-----BEGIN PUBLIC KEY-----\n" +
    base64StdEncode(der).replace(/(.{64})/g, "$1\n") +
    "\n-----END PUBLIC KEY-----\n"
  );
}

// run adds signing keys to an app of a secret manager mode. name
// makes a secret name the mode accepts; a secret never set is
// refused by the manager.
export async function run(
  mode: KeysMode,
  name: (secret: string) => string,
  set: (name: string, value: string) => void,
): Promise<void> {
  if (!isDbMode()) {
    fail(
      "signingkeytest.run requires config initialized with DB_URL set (Go: t.Setenv DB_URL)",
    );
  }
  const logs: string[] = [];
  initServicesDeps({
    log: (line) => logs.push(line),
    print: (line) => logs.push(line),
  });

  const [mainPublic, mainPrivate] = await keyPair();
  const [publicKey, privateKey] = await keyPair();
  const [otherPublic] = await keyPair();
  const [weakPublic, weakPrivate] = weakKeyPair();
  const secrets = new Map<string, string>([
    ["main-public", mainPublic],
    ["main-private", mainPrivate],
    ["main-public-copy", mainPublic],
    ["main-private-copy", mainPrivate],
    ["public", publicKey],
    ["private", privateKey],
    ["other-public", otherPublic],
    ["text", "not a key"],
    ["weak-public", weakPublic],
    ["weak-private", weakPrivate],
  ]);
  for (const [secret, value] of secrets) {
    set(name(secret), value);
  }
  const app = new AppConfig({
    id: newUuidString(),
    name: "app",
    additionalSigningKeys: new Map(),
  });
  app.keys = new KeysConfig({
    mode,
    publicSecretId: name("main-public"),
    privateSecretId: name("main-private"),
  });
  if (mode === keysModeGcpsm) {
    app.keys = new KeysConfig({
      mode,
      publicSecretVersionName: name("main-public"),
      privateSecretVersionName: name("main-private"),
    });
  }
  const repo = new FakeAppRepo(app);
  const service = newAppService(repo);
  const ctx = backgroundContext();

  const refused: [string, string, string, string, string][] = [
    ["no name", "", name("private"), "publicSecret", "is required"],
    ["unreadable public secret", name("missing"), name("private"), "publicSecret", "could not be read"],
    ["unreadable private secret", name("public"), name("missing"), "privateSecret", "could not be read"],
    ["public secret is no key", name("text"), name("private"), "publicSecret", "not a PEM-encoded RSA public key"],
    ["private secret is no key", name("public"), name("public"), "privateSecret", "not a PEM-encoded RSA private key"],
    ["halves of two pairs", name("other-public"), name("private"), "publicSecret", "does not match"],
    ["a key Go refuses to sign with", name("weak-public"), name("weak-private"), "privateSecret", "cannot sign"],
    ["a key pasted as its name", name("public"), privateKey, "privateSecret", "must be"],
    ["a base64 key as its name", name("public"), base64StdEncode(utf8Bytes(privateKey)), "privateSecret", "must be"],
    ["the main key", name("main-public"), name("main-private"), "publicSecret", `already signing key "main"`],
    ["the main key in other secrets", name("main-public-copy"), name("main-private-copy"), "publicSecret", `already signing key "main"`],
  ];
  for (const [label, publicSecret, privateSecret, field, message] of refused) {
    const err = await expectError(label, () =>
      addSigningKey(service, ctx, repo.app, publicSecret, privateSecret),
    );
    const invalid = errorsAs(err, ValidationError);
    assertTrue(invalid !== null, `${label}: error is a validation error`);
    assertEqual((invalid as ValidationError).field, field, label);
    assertContains((invalid as ValidationError).messageText, message, label);
    assertNotContains((invalid as ValidationError).messageText, "-----BEGIN", label);
  }
  assertEqual(
    repo.app.additionalSigningKeys?.size ?? 0,
    0,
    "a refused key must not be stored",
  );

  const keyId = await expectNoError("add signing key", () =>
    addSigningKey(service, ctx, repo.app, name("public"), name("private")),
  );
  const stored = repo.app.additionalSigningKeys?.get(keyId);
  assertTrue(stored !== undefined, "added key is stored");
  const expectedKeys = secretManagerKeys(mode, name("public"), name("private"));
  assertEqual(
    JSON.stringify(stored?.keys),
    JSON.stringify(expectedKeys),
    "only the two names are stored",
  );

  let signingKey = await expectNoError("private signing key", () =>
    privateSigningKey(repo.app, keyId),
  );
  assertEqual(signingKey, privateKey, "private signing key");
  for (const [id, signer] of [
    [mainSigningKeyId, mainPrivate],
    [keyId, privateKey],
  ] as [string, string][]) {
    const certificate = await requireCertificateOf(service, repo.app, id, signer);
    const again = await expectNoError("certificate again", () =>
      service.certificateFor(ctx, repo.app, id),
    );
    assertEqual(again, certificate, "a key has one certificate");
  }
  const duplicateErr = await expectError("duplicate add", () =>
    addSigningKey(service, ctx, repo.app, name("public"), name("private")),
  );
  assertContains(
    duplicateErr instanceof Error ? duplicateErr.message : String(duplicateErr),
    "already signing key",
    "duplicate add",
  );

  // The value of the only other key is still in memory, its secret
  // is gone.
  set(name("private"), "");
  let retireErr = await expectError("retire with gone secret", () =>
    retireSigningKey(service, ctx, repo.app, mainSigningKeyId),
  );
  assertTrue(
    errorsIs(retireErr, errNoOtherWorkingSigningKey),
    "retire with gone secret is refused",
  );
  assertEqual(repo.keptKeyId, "", "kept key id stays empty");
  // Readable again, but its two halves do not match, then its
  // certificate has expired.
  set(name("private"), mainPrivate);
  retireErr = await expectError("retire with mismatched halves", () =>
    retireSigningKey(service, ctx, repo.app, mainSigningKeyId),
  );
  assertTrue(
    errorsIs(retireErr, errNoOtherWorkingSigningKey),
    "retire with mismatched halves is refused",
  );
  set(name("private"), privateKey);
  const valid = repo.app.additionalSigningKeys?.get(keyId) as SigningKey;
  const elevenYearsAgoMs =
    (servicesClock().nowWallNs() / 1_000_000n) - 11n * 365n * 24n * 3600n * 1000n;
  repo.app.additionalSigningKeys?.set(
    keyId,
    new SigningKey({ keys: valid.keys, createdAt: elevenYearsAgoMs }),
  );
  retireErr = await expectError("retire with expired certificate", () =>
    retireSigningKey(service, ctx, repo.app, mainSigningKeyId),
  );
  assertTrue(
    errorsIs(retireErr, errNoOtherWorkingSigningKey),
    "retire with expired certificate is refused",
  );
  repo.app.additionalSigningKeys?.set(keyId, valid);
  await expectNoError("retire main key", () =>
    retireSigningKey(service, ctx, repo.app, mainSigningKeyId),
  );
  assertEqual(repo.keptKeyId, keyId, "kept key id");

  // Refused here, then corrected in place and added through another
  // replica: this one still holds the refused pair in memory.
  set(name("fixed-public"), mainPublic);
  set(name("fixed-private"), mainPrivate);
  const fixedErr = await expectError("fixed pair still duplicate", () =>
    addSigningKey(service, ctx, repo.app, name("fixed-public"), name("fixed-private")),
  );
  assertContains(
    fixedErr instanceof Error ? fixedErr.message : String(fixedErr),
    "already signing key",
    "fixed pair still duplicate",
  );
  const [fixedPublic, fixedPrivate] = await keyPair();
  set(name("fixed-public"), fixedPublic);
  set(name("fixed-private"), fixedPrivate);
  repo.app.additionalSigningKeys?.set(
    "fixed",
    new SigningKey({
      keys: secretManagerKeys(mode, name("fixed-public"), name("fixed-private")),
    }),
  );
  await requireCertificateOf(service, repo.app, "fixed", fixedPrivate);

  // As on a replica that never read them.
  repo.app.keys.privateSecretId = name("gone");
  repo.app.keys.privateSecretVersionName = name("gone");
  repo.app.additionalSigningKeys?.set(
    "gone",
    new SigningKey({
      keys: secretManagerKeys(mode, name("gone-public"), name("gone-private")),
      createdAt: (servicesClock().nowWallNs() / 1_000_000n),
    }),
  );
  await expectError("gone private signing key", () =>
    privateSigningKey(repo.app, "gone"),
  );
  await expectError("gone certificate", () =>
    service.certificateFor(ctx, repo.app, "gone"),
  );
  await expectError("main certificate with gone secret", () =>
    service.certificateFor(ctx, repo.app, mainSigningKeyId),
  );
  await expectNoError("an unreadable key is not compared", () =>
    addSigningKey(service, ctx, repo.app, name("main-public-copy"), name("main-private-copy")),
  );
  set(name("gone"), mainPrivate);
  await expectNoError(
    "the failed read of the comparison must not be answered to a manifest request",
    () => readSecret(mode, name("gone")),
  );
  signingKey = await expectNoError("private signing key again", () =>
    privateSigningKey(repo.app, keyId),
  );
  assertEqual(signingKey, privateKey, "private signing key again");

  // Readable again: the key a retirement relies on signs at once.
  set(name("gone-public"), publicKey);
  set(name("gone-private"), privateKey);
  const goneKey = repo.app.additionalSigningKeys?.get("gone") as SigningKey;
  repo.app.additionalSigningKeys = new Map([["gone", goneKey]]);
  await expectNoError("retire relying on gone key", () =>
    retireSigningKey(service, ctx, repo.app, mainSigningKeyId),
  );
  await expectNoError("gone key signs", () => privateSigningKey(repo.app, "gone"));

  assertNotContains(logs.join("\n"), "-----BEGIN", "logs hold no key material");
}
