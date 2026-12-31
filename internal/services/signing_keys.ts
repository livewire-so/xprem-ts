// Port of internal/services/signing_keys.go.

import {
  AppConfig,
  SigningKey,
  keysModeAwssm,
  keysModeDatabase,
  keysModeGcpsm,
  mainSigningKeyId,
  maxSigningKeys,
  secretManagerKeys,
  supportsAdditionalSigningKeys,
  validateGcpSecretVersionName,
  type KeysMode,
} from "../../config/apps.ts";
import { isDbMode } from "../../config/config.ts";
import {
  actionSigningKeyAdded,
  actionSigningKeyGenerated,
  actionSigningKeyRetired,
  Event,
  type Action,
} from "../auditlog/auditlog.ts";
import {
  generateRSAKeyPair,
  parseRSAPrivateKeyPEM,
  parseRSAPublicKeyPEM,
  pemDecode,
} from "../crypto/crypto.ts";
import { parseCertificate } from "../crypto/x509.ts";
import { stringCompare, trimSpace } from "../gostd/strings.ts";
import {
  errUnknownSigningKey,
  readFreshSecret,
  readPrivateKey,
  readSecretWithoutRecordingFailure,
  sealKeyPair,
} from "../keyStore/signing_keys.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import { PortError } from "../types/errors.ts";
import {
  errorf as validationErrorf,
} from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import {
  AppService,
  certificateOf,
  nowUnixMilli,
  signingCertificate,
} from "./app_service.ts";
import { forgetAppConfig } from "./protocol_cache.ts";
import {
  newUuidString,
  servicesClock,
  type ServiceContext,
} from "./request_context.ts";

export interface SigningKeyWriter {
  addSigningKey(
    ctx: AbortSignal,
    appId: string,
    keyId: string,
    pair: SigningKey,
  ): Promise<void>;
  // retireSigningKey refuses when otherKeyId is not an active key.
  retireSigningKey(
    ctx: AbortSignal,
    appId: string,
    keyId: string,
    otherKeyId: string,
  ): Promise<void>;
}

export function signingKeyIds(app: AppConfig): string[] {
  const ids = [...(app.additionalSigningKeys?.keys() ?? [])].sort(stringCompare);
  if (app.hasSigningKey(mainSigningKeyId)) {
    return [mainSigningKeyId, ...ids];
  }
  return ids;
}

// The AppService signing-key methods live in this file in Go; the
// port keeps them as functions taking the service (class methods
// cannot be declared across modules), with the same names.
export async function generateSigningKey(
  service: AppService,
  ctx: ServiceContext,
  app: AppConfig,
): Promise<string> {
  const keyId = newUuidString();
  const [publicKeyPem, privateKeyPem] = await generateRSAKeyPair();
  const sealedKeys = await sealKeyPair(app.id, keyId, publicKeyPem, privateKeyPem);
  const signingKey = new SigningKey({
    keys: sealedKeys,
    createdAt: nowUnixMilli(),
  });
  await service.appRepoInternal.addSigningKey(ctx.signal, app.id, keyId, signingKey);
  await signingKeyChanged(service, ctx, app, keyId, actionSigningKeyGenerated);
  return keyId;
}

export async function addSigningKey(
  service: AppService,
  ctx: ServiceContext,
  app: AppConfig,
  publicSecret: string,
  privateSecret: string,
): Promise<string> {
  if (signingKeyIds(app).length >= maxSigningKeys) {
    throw validationErrorf(
      "signingKeys",
      "an app can have at most %d signing keys: retire one first",
      maxSigningKeys,
    );
  }
  switch (app.keys.mode) {
    case keysModeDatabase:
      if (publicSecret !== "" || privateSecret !== "") {
        throw validationErrorf(
          "keys.mode",
          "a database app generates its signing keys: send no secret name",
        );
      }
      return generateSigningKey(service, ctx, app);
    case keysModeAwssm:
    case keysModeGcpsm:
      if (!isDbMode()) {
        throw errNotSupportedInStatelessMode;
      }
      break;
    default:
      throw validationErrorf(
        "keys.mode",
        "a %s app signs with the one key of its configuration: only database, aws-secrets-manager and gcp-secret-manager apps can add a signing key",
        app.keys.mode,
      );
  }
  const key = new SigningKey({
    keys: secretManagerKeys(
      app.keys.mode,
      trimSpace(publicSecret),
      trimSpace(privateSecret),
    ),
    createdAt: nowUnixMilli(),
  });
  await checkSecretSigningKey(app, key);
  const id = newUuidString();
  await service.appRepoInternal.addSigningKey(ctx.signal, app.id, id, key);
  await signingKeyChanged(service, ctx, app, id, actionSigningKeyAdded);
  return id;
}

export async function checkSecretSigningKey(
  app: AppConfig,
  key: SigningKey,
): Promise<void> {
  const publicSecretName = key.keys.publicKeySource();
  const privateSecretName = key.keys.privateKeySource();
  const publicKeyPem = await readNewKeySecret(app.keys.mode, "publicSecret", publicSecretName);
  const privateKeyPem = await readNewKeySecret(app.keys.mode, "privateSecret", privateSecretName);
  let publicKey;
  try {
    publicKey = await parseRSAPublicKeyPEM(publicKeyPem);
  } catch {
    throw validationErrorf(
      "publicSecret",
      "secret %q is not a PEM-encoded RSA public key",
      publicSecretName,
    );
  }
  let privateKey;
  try {
    privateKey = await parseRSAPrivateKeyPEM(privateKeyPem);
  } catch (err) {
    // Go parses a sub-1024-bit pair and refuses it at signing time;
    // WebCrypto refuses the import itself. Same refusal, Go's
    // message: a key that small cannot sign.
    if (publicKey.modulus < 1n << 1023n) {
      throw validationErrorf(
        "privateSecret",
        "the key in secret %q cannot sign: %v",
        privateSecretName,
        err instanceof Error ? err.message : String(err),
      );
    }
    throw validationErrorf(
      "privateSecret",
      "secret %q is not a PEM-encoded RSA private key",
      privateSecretName,
    );
  }
  if (!privateKey.publicKey.equal(publicKey)) {
    throw validationErrorf(
      "publicSecret",
      "the public key in secret %q does not match the private key in secret %q",
      publicSecretName,
      privateSecretName,
    );
  }
  // A pair can parse and match, and still be one Go refuses to sign
  // with.
  try {
    await signingCertificate(publicKeyPem, privateKeyPem, app.name, key.createdAt);
  } catch (err) {
    throw validationErrorf(
      "privateSecret",
      "the key in secret %q cannot sign: %v",
      privateSecretName,
      err instanceof Error ? err.message : String(err),
    );
  }
  for (const existingKeyId of signingKeyIds(app)) {
    // Compared by the private key, the one that signs. A key whose
    // private key cannot be read signs nothing, and is not compared.
    let existingPrivateKeyPem: string;
    try {
      existingPrivateKeyPem = await readPrivateKey(
        app,
        existingKeyId,
        readSecretWithoutRecordingFailure,
      );
    } catch {
      continue;
    }
    let existingPrivateKey;
    try {
      existingPrivateKey = await parseRSAPrivateKeyPEM(existingPrivateKeyPem);
    } catch {
      continue;
    }
    if (existingPrivateKey.publicKey.equal(publicKey)) {
      throw validationErrorf(
        "publicSecret",
        "this key pair is already signing key %q of the app",
        existingKeyId,
      );
    }
  }
}

// What Secrets Manager accepts in a name or an ARN. Anything else is
// neither sent to the manager nor echoed: it may be a key pasted in
// place of its name. The length is what tells a base64 key: the
// longest ARN stays under 600.
export const awsSecretIdPattern = /^[A-Za-z0-9/_+=.@:-]{1,600}$/;

export async function readNewKeySecret(
  mode: KeysMode,
  field: string,
  name: string,
): Promise<string> {
  if (name === "") {
    throw validationErrorf(
      field,
      "the name of the secret that holds this half of the key is required",
    );
  }
  if (mode === keysModeGcpsm) {
    try {
      validateGcpSecretVersionName(name, field);
    } catch {
      throw validationErrorf(
        field,
        "must be a version resource name (projects/{project}/secrets/{secret}/versions/{version})",
      );
    }
  }
  if (mode === keysModeAwssm && !awsSecretIdPattern.test(name)) {
    throw validationErrorf(field, "must be the name or the ARN of a secret");
  }
  try {
    return await readFreshSecret(mode, name);
  } catch {
    throw validationErrorf(
      field,
      "secret %q could not be read: check the name and that the server can access it",
      name,
    );
  }
}

export const errNoOtherWorkingSigningKey = new PortError(
  "this key was not retired: no other signing key of the app can be read and can sign right now",
  { code: "ErrNoOtherWorkingSigningKey" },
);

export async function hasUsableCertificate(
  app: AppConfig,
  keyId: string,
): Promise<boolean> {
  let certificatePem: string;
  try {
    certificatePem = await certificateOf(app, keyId);
  } catch {
    return false;
  }
  const block = pemDecode(certificatePem);
  if (block === null) {
    return false;
  }
  try {
    const certificate = parseCertificate(block.bytes);
    return servicesClock().nowWallNs() < certificate.notAfterNs;
  } catch {
    return false;
  }
}

export async function retireSigningKey(
  service: AppService,
  ctx: ServiceContext,
  app: AppConfig,
  keyId: string,
): Promise<void> {
  if (!supportsAdditionalSigningKeys(app.keys.mode)) {
    throw validationErrorf(
      "keys.mode",
      "a %s app signs with the one key of its configuration: it has no signing key to retire",
      app.keys.mode,
    );
  }
  if (!app.hasSigningKey(keyId)) {
    throw errUnknownSigningKey;
  }
  const others = signingKeyIds(app).filter((id) => id !== keyId);
  let otherKeyId = "";
  if (others.length > 0) {
    let working = -1;
    for (let i = 0; i < others.length; i++) {
      if (await hasUsableCertificate(app, others[i])) {
        working = i;
        break;
      }
    }
    if (working < 0) {
      throw errNoOtherWorkingSigningKey;
    }
    otherKeyId = others[working];
  }
  await service.appRepoInternal.retireSigningKey(ctx.signal, app.id, keyId, otherKeyId);
  await signingKeyChanged(service, ctx, app, keyId, actionSigningKeyRetired);
}

export async function signingKeyChanged(
  service: AppService,
  ctx: ServiceContext,
  app: AppConfig,
  keyId: string,
  action: Action,
): Promise<void> {
  await forgetAppConfig(app.id);
  recordManagementEvent(
    ctx,
    service.onAuditEventInternal,
    new Event({
      action,
      targetType: "app",
      targetId: app.id,
      targetDisplay: app.name,
      appId: app.id,
      metadata: new Map([["key_id", keyId]]),
    }),
  );
}

