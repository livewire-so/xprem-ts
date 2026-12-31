// Port of internal/services/app_service.go.

import {
  AppConfig,
  AppDescriptor,
  KeysConfig,
  SigningKey,
  keysModeAwssm,
  keysModeDatabase,
  keysModeEnvironment,
  keysModeGcpsm,
  keysModeLocal,
  mainSigningKeyId,
  supportsAdditionalSigningKeys,
  validateKeys,
} from "../../config/apps.ts";
import { isDbMode } from "../../config/config.ts";
import {
  actionAppCreated,
  actionAppDeleted,
  actionAppGitUrlUpdated,
  actionAppRenamed,
  actionCertificateDownloaded,
  Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import {
  generateRSAKeyPair,
  generateSelfSignedCodeSigningCertificateFromPEM,
  parseRSAPrivateKeyPEM,
  parseRSAPublicKeyPEM,
} from "../crypto/crypto.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import { errorf } from "../gostd/fmt.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { maskKeyPath } from "../helpers/auth.ts";
import {
  errUnknownSigningKey,
  readFreshSecret,
  readPrivateKey,
  readPublicKey,
  sealKeyPair,
} from "../keyStore/signing_keys.ts";
import { fetchAppName } from "../providers/expo/expo.ts";
import { fetchFreshSecret as gcpFetchFreshSecret } from "../providers/gcp/secretmanager.ts";
import { InsertAppParameters } from "../repository/app_postgres.ts";
import {
  displayName as validationDisplayName,
  errorf as validationErrorf,
  gitUrl as validationGitUrl,
} from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import { wrapError } from "./branch_service.ts";
import {
  newUuidString,
  servicesClock,
  type ServiceContext,
} from "./request_context.ts";
import type { SigningKeyWriter } from "./signing_keys.ts";

export interface AppRepository extends SigningKeyWriter {
  insertApp(ctx: AbortSignal, app: InsertAppParameters): Promise<string>;
  deleteAppById(ctx: AbortSignal, id: string): Promise<void>;
  // Null is Go's nil slice (no apps); the service coalesces.
  getApps(ctx: AbortSignal): Promise<AppDescriptor[] | null>;
  updateAppNameById(ctx: AbortSignal, id: string, newName: string): Promise<void>;
  updateAppGitUrlById(ctx: AbortSignal, id: string, gitUrl: string): Promise<void>;
  getAppById(ctx: AbortSignal, id: string): Promise<AppConfig>;
}

export class AppService {
  appRepoInternal: AppRepository;
  onAuditEventInternal: RecordFunc | null = null;

  constructor(appRepo: AppRepository) {
    this.appRepoInternal = appRepo;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  async createApp(
    ctx: ServiceContext,
    displayName: string,
    keysConfig: KeysConfig,
  ): Promise<string> {
    return this.createAppWithUuid(ctx, newUuidString(), displayName, keysConfig);
  }

  // Insert rejects a colliding id.
  async createAppWithId(
    ctx: ServiceContext,
    appId: string,
    displayName: string,
    keysConfig: KeysConfig,
  ): Promise<string> {
    return this.createAppWithUuid(ctx, appId, displayName, keysConfig);
  }

  async createAppWithUuid(
    ctx: ServiceContext,
    appId: string,
    displayName: string,
    keysConfig: KeysConfig,
  ): Promise<string> {
    validationDisplayName("name", displayName);
    // Apps are only ever created through the control plane, which
    // offers database, aws-secrets-manager and gcp-secret-manager.
    // Neither legacy mode can carry usable key material for a new
    // app; reject both up front rather than let them fall through to
    // a 201 and a broken app. This deliberately lives here and not in
    // config.validateKeys: the infra-to-DB migration loads the legacy
    // flat-env app through that validator and must keep working.
    if (keysConfig.mode === keysModeLocal || keysConfig.mode === keysModeEnvironment) {
      throw validationErrorf(
        "keysConfig.mode",
        "%q is not supported when creating an app: it cannot be provisioned from the dashboard, use %q, %q or %q",
        keysConfig.mode,
        keysModeDatabase,
        keysModeAwssm,
        keysModeGcpsm,
      );
    }
    try {
      validateKeys(keysConfig, "keysConfig");
    } catch (err) {
      // Surface as a validation error so the handler answers 400.
      throw validationErrorf(
        "keysConfig",
        "%v",
        err instanceof Error ? err.message : String(err),
      );
    }
    const modeStr = keysConfig.mode;
    const params = new InsertAppParameters({
      id: appId,
      name: displayName,
      keysMode: modeStr,
    });
    switch (keysConfig.mode) {
      case keysModeDatabase: {
        let pubPem: string;
        let privPem: string;
        try {
          [pubPem, privPem] = await generateRSAKeyPair();
        } catch (err) {
          throw wrapError("failed to generate application signing keys", err);
        }
        // Sealed under this app id, which is also the id the row is
        // inserted with.
        let sealedKeys: KeysConfig;
        try {
          sealedKeys = await sealKeyPair(appId, mainSigningKeyId, pubPem, privPem);
        } catch (err) {
          throw wrapError("failed to seal the application signing keys", err);
        }
        params.sealedPublicKey = sealedKeys.sealedPublicKey;
        params.sealedPrivateKey = sealedKeys.sealedPrivateKey;
        break;
      }
      case keysModeAwssm:
        params.awsSecretIdPublic = keysConfig.publicSecretId;
        params.awsSecretIdPrivate = keysConfig.privateSecretId;
        break;
      case keysModeGcpsm: {
        // The keys can't be changed after creation, so both secrets
        // are read from Secret Manager now, fresh.
        const publicKey = await readFreshGcpSecret(keysConfig.publicSecretVersionName);
        if (publicKey === "") {
          throw validationErrorf(
            "keysConfig.publicSecretVersionName",
            "secret %q could not be read: check the name and that the server can access it",
            keysConfig.publicSecretVersionName,
          );
        }
        const privateKey = await readFreshGcpSecret(keysConfig.privateSecretVersionName);
        if (privateKey === "") {
          throw validationErrorf(
            "keysConfig.privateSecretVersionName",
            "secret %q could not be read: check the name and that the server can access it",
            keysConfig.privateSecretVersionName,
          );
        }
        await checkSecretKeyPair(keysConfig, publicKey, privateKey);
        params.gcpSecretVersionNamePublic = keysConfig.publicSecretVersionName;
        params.gcpSecretVersionNamePrivate = keysConfig.privateSecretVersionName;
        break;
      }
      default:
        throw errorf("invalid keys mode %q", keysConfig.mode);
    }

    let insertedAppId: string;
    try {
      insertedAppId = await this.appRepoInternal.insertApp(ctx.signal, params);
    } catch (err) {
      throw wrapError("failed to save app record to database", err);
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionAppCreated,
        targetType: "app",
        targetId: insertedAppId,
        targetDisplay: displayName,
        appId: insertedAppId,
        metadata: new Map([["keys_mode", modeStr]]),
      }),
    );
    return insertedAppId;
  }

  async deleteApp(ctx: ServiceContext, app: AppConfig): Promise<void> {
    await this.appRepoInternal.deleteAppById(ctx.signal, app.id);
    const displayName = app.name === "" ? app.id : app.name;
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionAppDeleted,
        targetType: "app",
        targetId: app.id,
        targetDisplay: displayName,
        appId: app.id,
      }),
    );
  }

  async getApps(ctx: ServiceContext): Promise<AppDescriptor[]> {
    return (await this.appRepoInternal.getApps(ctx.signal)) ?? [];
  }

  async getAppById(ctx: ServiceContext, appId: string): Promise<AppConfig> {
    const app = await this.appRepoInternal.getAppById(ctx.signal, appId);
    return this.presentApp(ctx, app);
  }

  // presentApp is the dashboard view of an app: secrets stripped, key
  // paths masked, display name resolved. Go takes the config by
  // value; the port clones to exactly that depth (nested Keys copied,
  // the additional-keys map shared until rebound) so redaction never
  // erases the stored credentials (PORTING.md section 1).
  async presentApp(ctx: ServiceContext, app: AppConfig): Promise<AppConfig> {
    const presented = new AppConfig({
      ...app,
      keys: new KeysConfig({ ...app.keys }),
    });
    presented.accessToken = "";
    presented.keys.sealedPrivateKey = "";
    presented.keys.sealedPublicKey = "";
    presented.keys.privateB64 = "";
    presented.keys.publicB64 = "";
    // In database mode an additional key is its sealed key pair, so
    // none goes out. In the secret manager modes it is only the names
    // of two secrets, which the dashboard shows.
    if (presented.keys.mode === keysModeDatabase) {
      presented.additionalSigningKeys = null;
    }
    if (presented.keys.mode === keysModeLocal) {
      presented.keys.privatePath = maskKeyPath(presented.keys.privatePath);
      presented.keys.publicPath = maskKeyPath(presented.keys.publicPath);
    }
    if (presented.name === "") {
      // The stateless flat env carries no display name, resolve it
      // from Expo for the dashboard. Best-effort and cached.
      presented.name = await fetchAppName(ctx.signal, presented.id);
    }
    return presented;
  }

  async updateAppName(
    ctx: ServiceContext,
    app: AppConfig,
    newName: string,
  ): Promise<void> {
    validationDisplayName("name", newName);
    await this.appRepoInternal.updateAppNameById(ctx.signal, app.id, newName);
    // An idempotent rename is not a change: no event.
    if (app.name === newName) {
      return;
    }
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionAppRenamed,
        targetType: "app",
        targetId: app.id,
        targetDisplay: newName,
        appId: app.id,
        metadata: new Map<string, unknown>([
          ["name", newName],
          ["previous_name", app.name],
        ]),
      }),
    );
  }

  async updateAppGitUrl(
    ctx: ServiceContext,
    app: AppConfig,
    gitUrl: string,
  ): Promise<void> {
    const normalized = validationGitUrl("gitUrl", gitUrl);
    if (app.gitUrl === normalized) {
      return;
    }
    await this.appRepoInternal.updateAppGitUrlById(ctx.signal, app.id, normalized);
    const displayName = app.name === "" ? app.id : app.name;
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionAppGitUrlUpdated,
        targetType: "app",
        targetId: app.id,
        targetDisplay: displayName,
        appId: app.id,
        metadata: new Map<string, unknown>([
          ["git_url", normalized],
          ["previous_git_url", app.gitUrl],
        ]),
      }),
    );
  }

  async retrieveAppCertificate(
    ctx: ServiceContext,
    appId: string,
    keyId: string,
  ): Promise<string> {
    const app = await this.appRepoInternal.getAppById(ctx.signal, appId);
    return this.certificateFor(ctx, app, keyId);
  }

  // certificateFor wraps the app's public key in a self-signed
  // code-signing certificate.
  async certificateFor(
    ctx: ServiceContext,
    app: AppConfig,
    keyId: string,
  ): Promise<string> {
    const resolvedKeyId = keyId === "" ? mainSigningKeyId : keyId;
    if (!supportsAdditionalSigningKeys(app.keys.mode)) {
      throw validationErrorf(
        "keys.mode",
        "certificate download requires database, aws-secrets-manager or gcp-secret-manager keys",
      );
    }
    // A stateless app has no creation date to start a certificate from.
    if (app.keys.mode === keysModeAwssm && !isDbMode()) {
      throw validationErrorf(
        "keys.mode",
        "certificate download requires the database control plane",
      );
    }
    if (!app.hasSigningKey(resolvedKeyId)) {
      throw errUnknownSigningKey;
    }
    const certificate = await certificateOf(app, resolvedKeyId);
    // The one read we audit: key material access, behind its own
    // permission.
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionCertificateDownloaded,
        targetType: "app",
        targetId: app.id,
        targetDisplay: app.name,
        appId: app.id,
        metadata: new Map([["key_id", resolvedKeyId]]),
      }),
    );
    return certificate;
  }
}

export function newAppService(appRepo: AppRepository): AppService {
  return new AppService(appRepo);
}

async function readFreshGcpSecret(name: string): Promise<string> {
  try {
    return await gcpFetchFreshSecret(name);
  } catch {
    return "";
  }
}

// checkSecretKeyPair refuses two readable secrets that are not one
// RSA key pair: swapped fields, a value that is not a PEM key, or two
// unrelated keys.
export async function checkSecretKeyPair(
  keysConfig: KeysConfig,
  publicKeyPem: string,
  privateKeyPem: string,
): Promise<void> {
  let publicKey;
  try {
    publicKey = await parseRSAPublicKeyPEM(publicKeyPem);
  } catch {
    throw validationErrorf(
      "keysConfig.publicSecretVersionName",
      "secret %q is not a PEM-encoded RSA public key",
      keysConfig.publicSecretVersionName,
    );
  }
  let privateKey;
  try {
    privateKey = await parseRSAPrivateKeyPEM(privateKeyPem);
  } catch {
    throw validationErrorf(
      "keysConfig.privateSecretVersionName",
      "secret %q is not a PEM-encoded RSA private key",
      keysConfig.privateSecretVersionName,
    );
  }
  if (!privateKey.publicKey.equal(publicKey)) {
    throw validationErrorf(
      "keysConfig",
      "the public key in secret %q does not match the private key in secret %q",
      keysConfig.publicSecretVersionName,
      keysConfig.privateSecretVersionName,
    );
  }
}

// certificateOf builds the certificate from the key pair on each
// call. Its dates come from the creation of the key, so each call
// gives the same certificate.
export async function certificateOf(
  app: AppConfig,
  keyId: string,
): Promise<string> {
  const [signingKey] = app.signingKey(keyId) as [SigningKey, boolean];
  // A certificate goes into a build: memory may hold a secret from
  // before it was corrected.
  const publicKeyPem = await readPublicKey(app, keyId, readFreshSecret);
  const privateKeyPem = await readPrivateKey(app, keyId, readFreshSecret);
  return signingCertificate(
    publicKeyPem,
    privateKeyPem,
    app.name,
    signingKey.createdAt,
  );
}

export async function signingCertificate(
  publicKey: string,
  privateKey: string,
  name: string,
  createdAtMs: bigint,
): Promise<string> {
  const hash = sha256(utf8Bytes(publicKey));
  let serial = 0n;
  for (const byte of hash.slice(0, 8)) {
    serial = (serial << 8n) | BigInt(byte);
  }
  // Go: time.UnixMilli(createdAt).UTC().Add(-time.Hour), as Unix ns.
  const notBeforeNs = (createdAtMs - 3_600_000n) * 1_000_000n;
  return generateSelfSignedCodeSigningCertificateFromPEM(
    publicKey,
    privateKey,
    name,
    serial,
    notBeforeNs,
  );
}

export function nowUnixMilli(): bigint {
  return servicesClock().nowWallNs() / 1_000_000n;
}
