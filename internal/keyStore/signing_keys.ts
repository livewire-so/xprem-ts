// Port of internal/keyStore/signing_keys.go.

import {
  KeysConfig,
  keysModeAwssm,
  keysModeDatabase,
  keysModeEnvironment,
  keysModeGcpsm,
  keysModeLocal,
  mainSigningKeyId,
  type AppConfig,
  type KeysMode,
} from "../../config/apps.ts";
import { configLogger } from "../../config/config.ts";
import { sealAESGCM, unsealAESGCM } from "../crypto/crypto.ts";
import { errorf } from "../gostd/fmt.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import {
  fetchFreshSecret as awsFetchFreshSecret,
  readSecret as awsReadSecret,
  readSecretWithoutRecordingFailure as awsReadSecretWithoutRecordingFailure,
} from "../providers/aws/aws.ts";
import {
  fetchFreshSecret as gcpFetchFreshSecret,
  fetchSecret as gcpFetchSecret,
  readSecretWithoutRecordingFailure as gcpReadSecretWithoutRecordingFailure,
} from "../providers/gcp/secretmanager.ts";
import { PortError } from "../types/errors.ts";
import {
  appKeyAad,
  assertAadSegment,
  decodeB64,
  readDbKeysMasterKey,
  readPemFile,
} from "./keyStore.ts";

export const errUnknownSigningKey = new PortError(
  "unknown or retired signing key",
  { code: "ErrUnknownSigningKey" },
);

// A SecretReader reads a secret of AWS Secrets Manager or Google Secret
// Manager by its name. It is ReadSecret, or ReadFreshSecret for a caller that
// must not act on a value read earlier.
export type SecretReader = (mode: KeysMode, secretName: string) => Promise<string>;

// PrivateSigningKey returns the PEM private key the app signs a manifest with.
// Secrets come from memory when they were read recently.
export async function privateSigningKey(
  app: AppConfig,
  keyId: string,
): Promise<string> {
  return readPrivateKey(app, keyId, readSecret);
}

// ReadPublicKey returns the PEM public key of one signing key of the app, the
// main one or an additional one, in every keys mode.
export async function readPublicKey(
  app: AppConfig,
  keyId: string,
  readSecretFn: SecretReader,
): Promise<string> {
  return readKey(app, keyId, true, readSecretFn);
}

// ReadPrivateKey is ReadPublicKey for the private key.
export async function readPrivateKey(
  app: AppConfig,
  keyId: string,
  readSecretFn: SecretReader,
): Promise<string> {
  return readKey(app, keyId, false, readSecretFn);
}

// Operator alarm for a configured signing key that cannot be loaded
// (stage-6 security review F-5 remainder). The read paths collapse a
// load failure to the empty key (mainPublicKey/mainPrivateKey) and
// the manifest path fails closed with a 500, but without this line a
// key that silently reads as "not configured" can downgrade an app
// to unsigned if the keyId is also lost, with no alarm. One warning
// per (app, key, half, mode) per process: a manifest poll must not
// turn a broken key source into a log flood, and the first line is
// the actionable one. Key material and secret names are never
// logged; the app/key/mode triple is enough to find the source.
const signingKeyLoadWarned = new Set<string>();

export function resetSigningKeyLoadWarningsForTest(): void {
  signingKeyLoadWarned.clear();
}

function warnSigningKeyLoadFailure(
  app: AppConfig,
  keyId: string,
  wantPublicKey: boolean,
  mode: KeysMode,
): void {
  const half = wantPublicKey ? "public" : "private";
  const tuple = [app.id, keyId, half, mode].join("|");
  if (signingKeyLoadWarned.has(tuple)) {
    return;
  }
  signingKeyLoadWarned.add(tuple);
  configLogger().printf(
    "⚠️  [SIGNING KEY] configured %s signing key for app %s (key %s, mode %s) could not be loaded; requests needing it fail closed (manifest 500, never unsigned). Check the key source.",
    half,
    app.id,
    keyId,
    mode,
  );
}

export async function readKey(
  app: AppConfig,
  keyId: string,
  wantPublicKey: boolean,
  readSecretFn: SecretReader,
): Promise<string> {
  const [signingKey, exists] = app.signingKey(keyId);
  if (!exists) {
    throw errUnknownSigningKey;
  }
  const source = wantPublicKey
    ? signingKey.keys.publicKeySource()
    : signingKey.keys.privateKeySource();
  let keyPem = "";
  try {
    switch (signingKey.keys.mode) {
      case keysModeLocal:
        keyPem = await readPemFile(source);
        break;
      case keysModeEnvironment:
        keyPem = decodeB64(source);
        break;
      case keysModeDatabase:
        keyPem = await unseal(source, sealedKeyAad(app.id, keyId, wantPublicKey));
        break;
      case keysModeAwssm:
      case keysModeGcpsm:
        keyPem = await readSecretFn(signingKey.keys.mode, source);
        break;
    }
  } catch (err) {
    // A configured source that throws (sealed blob that does not
    // open, secret manager refusal) is the F-5 alarm case; an empty
    // source is simply unconfigured and stays silent.
    if (source !== "") {
      warnSigningKeyLoadFailure(app, keyId, wantPublicKey, signingKey.keys.mode);
    }
    throw err;
  }
  if (keyPem === "") {
    if (source !== "") {
      warnSigningKeyLoadFailure(app, keyId, wantPublicKey, signingKey.keys.mode);
    }
    throw errorf("could not load the app signing key");
  }
  return keyPem;
}

// SealKeyPair encrypts a key pair with the master key, the way mode=database
// stores it.
export async function sealKeyPair(
  appId: string,
  keyId: string,
  publicKeyPem: string,
  privateKeyPem: string,
): Promise<KeysConfig> {
  const masterKey = await readDbKeysMasterKey();
  const sealedPublicKey = await sealAESGCM(
    utf8Bytes(publicKeyPem),
    masterKey,
    sealedKeyAad(appId, keyId, true),
  );
  const sealedPrivateKey = await sealAESGCM(
    utf8Bytes(privateKeyPem),
    masterKey,
    sealedKeyAad(appId, keyId, false),
  );
  return new KeysConfig({
    mode: keysModeDatabase,
    sealedPublicKey,
    sealedPrivateKey,
  });
}

export async function unseal(sealedKey: string, aad: Uint8Array): Promise<string> {
  const keyPem = await unsealAESGCM(sealedKey, await readDbKeysMasterKey(), aad);
  return stringFromUtf8(keyPem);
}

// sealedKeyAAD is AppKeyAAD for one key of the app: a sealed key only opens
// for the app and the key ID it was sealed for. The main key keeps the value
// it had when an app had a single key. The other IDs are server-issued UUIDs.
export function sealedKeyAad(
  appId: string,
  keyId: string,
  isPublicKey: boolean,
): Uint8Array {
  // Each segment is validated on its own before joining: a "|"
  // inside appId or keyId would forge another (app, key) pair's
  // AAD. The joined bytes for valid inputs are Go's exactly --
  // appKeyAad cannot be reused for the joined form because it now
  // (correctly) refuses the separator it is handed.
  assertAadSegment("app id", appId);
  if (keyId === mainSigningKeyId) {
    return appKeyAad(appId, isPublicKey);
  }
  assertAadSegment("key id", keyId);
  const half = isPublicKey ? "public" : "private";
  return utf8Bytes(appId + "|" + keyId + "|" + half);
}

// ReadSecret returns the value of a secret of the mode's manager, from memory
// when it was read recently.
export async function readSecret(mode: KeysMode, name: string): Promise<string> {
  let value = "";
  let err: unknown = null;
  try {
    switch (mode) {
      case keysModeAwssm:
        value = await awsReadSecret(name);
        break;
      case keysModeGcpsm:
        value = await gcpFetchSecret(name);
        break;
    }
  } catch (caught) {
    err = caught;
  }
  return readableSecret(name, value, err);
}

// ReadSecretWithoutRecordingFailure is ReadSecret for a check that signs
// nothing: were its failure recorded, manifest requests would be answered with it.
export async function readSecretWithoutRecordingFailure(
  mode: KeysMode,
  name: string,
): Promise<string> {
  let value = "";
  let err: unknown = null;
  try {
    switch (mode) {
      case keysModeAwssm:
        value = await awsReadSecretWithoutRecordingFailure(name);
        break;
      case keysModeGcpsm:
        value = await gcpReadSecretWithoutRecordingFailure(name);
        break;
    }
  } catch (caught) {
    err = caught;
  }
  return readableSecret(name, value, err);
}

// ReadFreshSecret is ReadSecret with a read from the manager, whatever memory
// holds.
export async function readFreshSecret(mode: KeysMode, name: string): Promise<string> {
  let value = "";
  let err: unknown = null;
  try {
    switch (mode) {
      case keysModeAwssm:
        value = await awsFetchFreshSecret(name);
        break;
      case keysModeGcpsm:
        value = await gcpFetchFreshSecret(name);
        break;
    }
  } catch (caught) {
    err = caught;
  }
  return readableSecret(name, value, err);
}

export function readableSecret(name: string, value: string, err: unknown): string {
  if (err !== null || value === "") {
    throw errorf("secret %q could not be read", name);
  }
  return value;
}
