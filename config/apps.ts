// Port of config/apps.go.
// TODO(port): marshal/decode pairs for the structs below are generated
// from the Go struct tags, never hand-written; the generator does not
// exist in this base yet, so AppConfig/KeysConfig/SigningKey/AppDescriptor
// have no marshal.ts beside this file (D-21)

import { base64StdDecode } from "../internal/gostd/encoding_base64.ts";
import { sprintf } from "../internal/gostd/fmt.ts";
import { parseBool } from "../internal/gostd/strconv.ts";
import { byteLength, stringCompare, stringFromUtf8, trimSpace } from "../internal/gostd/strings.ts";
import { isControl, isDigit, isLetter, isSpace } from "../internal/gostd/unicode.ts";
import { PortError } from "../internal/types/errors.ts";
import { getEnv, getenv } from "./config.ts";

// maxAppIdLen caps the app id length. Long enough for UUIDs (36), ULIDs (26),
// Expo project ids (36), and reasonable slug prefixes; short enough that a
// hostile or typo'd value can't DoS our path-building or map-keying paths.
export const maxAppIdLen = 64;

// reservedAppIds are names that collide with top-level HTTP routes. Gorilla
// mux resolves static routes before pattern routes, so a config with an app
// id of "dashboard" would never receive traffic on /{APP_ID}/…, routes would
// route to the dashboard static handler instead. Rejecting these at boot
// surfaces the misconfiguration before it becomes a silent outage.
export const reservedAppIds: ReadonlySet<string> = new Set([
  "api",
  "assets",
  "auth",
  "dashboard",
  "hc",
  "manifest",
  "metrics",
]);

// KeysMode identifies how an app's signing key pair is stored.
export type KeysMode = string;

export const keysModeLocal: KeysMode = "local";
export const keysModeAwssm: KeysMode = "aws-secrets-manager";
export const keysModeEnvironment: KeysMode = "environment";
export const keysModeDatabase: KeysMode = "database";
export const keysModeGcpsm: KeysMode = "gcp-secret-manager";

// gcpSecretVersionName matches a full Secret Manager version resource name,
// with a version number or "latest". The client puts it in the request path
// unescaped, so only the characters Google allows in each segment pass.
export const gcpSecretVersionName =
  /^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]+\/versions\/([0-9]+|latest)(?![\s\S])/;

// KeysConfig is a tagged union: exactly one set of fields must be populated,
// matched by Mode. Validated at LoadConfig time, downstream code assumes a
// valid config and does not re-check invariants.
export class KeysConfig {
  mode: KeysMode = "";

  // mode=local
  publicPath = "";
  privatePath = "";

  // mode=aws-secrets-manager
  publicSecretId = "";
  privateSecretId = "";

  // mode=environment
  publicB64 = "";
  privateB64 = "";

  // mode=database
  sealedPublicKey = "";
  sealedPrivateKey = "";

  // mode=gcp-secret-manager: version resource names,
  // projects/{project}/secrets/{secret}/versions/{version}
  publicSecretVersionName = "";
  privateSecretVersionName = "";

  constructor(init?: Partial<KeysConfig>) {
    Object.assign(this, init);
  }

  // publicKeySource returns what the mode stores for the public key: a file
  // path (local), a secret name (aws-secrets-manager, gcp-secret-manager),
  // the key in base64 (environment) or the sealed key (database).
  publicKeySource(): string {
    switch (this.mode) {
      case keysModeLocal:
        return this.publicPath;
      case keysModeAwssm:
        return this.publicSecretId;
      case keysModeEnvironment:
        return this.publicB64;
      case keysModeDatabase:
        return this.sealedPublicKey;
      case keysModeGcpsm:
        return this.publicSecretVersionName;
    }
    return "";
  }

  // privateKeySource is publicKeySource for the private key.
  privateKeySource(): string {
    switch (this.mode) {
      case keysModeLocal:
        return this.privatePath;
      case keysModeAwssm:
        return this.privateSecretId;
      case keysModeEnvironment:
        return this.privateB64;
      case keysModeDatabase:
        return this.sealedPrivateKey;
      case keysModeGcpsm:
        return this.privateSecretVersionName;
    }
    return "";
  }
}

export const mainSigningKeyId = "main";

// maxSigningKeys counts the main key.
export const maxSigningKeys = 20;

// secretManagerKeys returns the KeysConfig of a key held in two secrets of
// AWS Secrets Manager or Google Secret Manager.
export function secretManagerKeys(
  mode: KeysMode,
  publicSecretName: string,
  privateSecretName: string,
): KeysConfig {
  if (mode === keysModeGcpsm) {
    return new KeysConfig({
      mode,
      publicSecretVersionName: publicSecretName,
      privateSecretVersionName: privateSecretName,
    });
  }
  return new KeysConfig({
    mode,
    publicSecretId: publicSecretName,
    privateSecretId: privateSecretName,
  });
}

// A signing key of an app, and the date its certificate starts from. The main
// key is the Keys of the app, the others are stored in the same form.
export class SigningKey {
  keys: KeysConfig = new KeysConfig();
  createdAt: bigint = 0n;

  constructor(init?: Partial<SigningKey>) {
    Object.assign(this, init);
  }
}

export type SigningKeys = Map<string, SigningKey>;

// AppConfig is the resolved configuration for one app. In stateless mode it
// is built from the flat env vars; in control-plane mode it is hydrated from
// a database row. Each app has its own identity (id, accessToken) and signing
// key pair. Name is optional and used purely as a display label in the
// dashboard, it does not participate in request routing, which always goes
// by Id.
export class AppConfig {
  id = "";
  name = "";
  gitUrl = "";
  accessToken = "";
  keys: KeysConfig = new KeysConfig();
  // null is Go's nil map, distinct from an empty map for JSON omitempty.
  additionalSigningKeys: SigningKeys | null = null;
  // Go time.Duration abused as a Unix-nanos timestamp (json "createTime").
  createdAt: bigint = 0n;

  constructor(init?: Partial<AppConfig>) {
    Object.assign(this, init);
  }

  // signingKey returns the signing key of the app that has this ID. exists
  // is false for an ID the app does not have, and for a main key that was
  // retired. Go returns the SigningKey struct by value, so the caller gets
  // a copy: mutating the returned key (or its KeysConfig) must not rewrite
  // the registry's key material.
  signingKey(id: string): [SigningKey, boolean] {
    if (id !== mainSigningKeyId) {
      const key = this.additionalSigningKeys?.get(id);
      return key === undefined ? [new SigningKey(), false] : [copySigningKey(key), true];
    }
    const mainKey = new SigningKey({ keys: copyKeysConfig(this.keys), createdAt: this.createdAt });
    return [mainKey, !this.mainKeyIsRetired()];
  }

  // Retiring the main key erases it from the app. Only the modes that can
  // hold several keys can retire it.
  mainKeyIsRetired(): boolean {
    return supportsAdditionalSigningKeys(this.keys.mode) && this.keys.privateKeySource() === "";
  }

  hasSigningKey(id: string): boolean {
    return this.signingKey(id)[1];
  }
}

// copyKeysConfig/copySigningKey are the struct-value copies Go makes on
// return. Spread carries every own field, so a field added to the class
// is copied without updating these.
function copyKeysConfig(keys: KeysConfig): KeysConfig {
  return new KeysConfig({ ...keys });
}

function copySigningKey(key: SigningKey): SigningKey {
  return new SigningKey({ keys: copyKeysConfig(key.keys), createdAt: key.createdAt });
}

export function supportsAdditionalSigningKeys(mode: KeysMode): boolean {
  return mode === keysModeDatabase || mode === keysModeAwssm || mode === keysModeGcpsm;
}

// AppDescriptor is the public-safe view of an AppConfig (no token, no keys)
// intended for dashboard listings and anything else that needs to enumerate
// apps without touching secrets.
export class AppDescriptor {
  id = "";
  name = "";

  constructor(init?: Partial<AppDescriptor>) {
    Object.assign(this, init);
  }
}

let appsById: Map<string, AppConfig> | null = null;

// loadAppsFromFlatEnv resolves the single-app stateless config from the flat
// env vars (EXPO_APP_ID, EXPO_ACCESS_TOKEN, KEYS_STORAGE_TYPE and its mode-
// specific siblings), validates it, and caches the result in memory. This
// mirrors the v1 env layout unchanged, so a v1 install upgrades to v2 with
// zero config changes. Multi-app deployments are served by the control plane
// (DB mode), which loads apps from the database and never calls this.
//
// Must be called once from wire.go (stateless branch) before any handler
// resolves an app. Throws on any structural or semantic issue; callers are
// expected to log.Fatal on error.
export function loadAppsFromFlatEnv(): void {
  const [apps, source] = readAppsFromFlatEnv();
  if (apps.length === 0) {
    throw new PortError(sprintf("%s: must declare at least one app", source));
  }
  const index = new Map<string, AppConfig>();
  for (let i = 0; i < apps.length; i++) {
    const app = apps[i];
    try {
      validateApp(app, i);
    } catch (err) {
      throw new PortError(
        sprintf("%s: %v", source, err instanceof Error ? err.message : err),
        { causes: [err] },
      );
    }
    if (index.has(app.id)) {
      throw new PortError(sprintf("%s: duplicate app id %q", source, app.id));
    }
    index.set(app.id, app);
  }
  appsById = index;
}

// readAppsFromFlatEnv returns the parsed (but not yet validated) single-app
// config plus a human-readable source tag used for error messages. It reads
// the legacy v1 variable names verbatim to preserve upgrade-in-place.
// Returned as a slice so callers (loadAppsFromFlatEnv, the infra→DB
// migration) share one iteration shape whether the config carries one app
// (stateless) or many (control plane).
export function readAppsFromFlatEnv(): [AppConfig[], string] {
  const appId = trimSpace(getenv("EXPO_APP_ID"));
  if (appId !== "") {
    return [[parseFlatEnvApp(appId)], "flat env (EXPO_APP_ID)"];
  }
  throw new PortError(
    "no app config found: set EXPO_APP_ID + EXPO_ACCESS_TOKEN + key vars (multi-app deployments are managed by the control plane / DB mode)",
  );
}

// legacyFallbackAppId names the app that manifest and asset requests arriving
// without an expo-app-id header belong to, or "" when no such app exists.
//
// v1 clients predate the header. It is baked into Expo.plist /
// AndroidManifest.xml at build time, so an already-installed v1 binary can
// never start sending it without a store release, and an OTA server that
// requires a store release to keep serving OTA updates has defeated its own
// purpose. EXPO_APP_ID is the Expo project id v1 already identified the
// deploy by, and the infra→DB migration carries it over verbatim as the apps
// row key, so it names the legacy app whether the deploy stayed stateless or
// grew into a control plane. A control plane created fresh leaves it unset
// and gets "" back, which keeps the header mandatory exactly where no legacy
// client can exist.
//
// Adding more apps later does not make this ambiguous: their clients are v2
// and send the header, so a header-less request still belongs to the legacy
// app.
export function legacyFallbackAppId(): string {
  if (parseBoolOrFalse(getEnv("SKIP_LEGACY_APP_ID_FALLBACK"))) {
    return "";
  }
  return trimSpace(getEnv("EXPO_APP_ID"));
}

function parseBoolOrFalse(value: string): boolean {
  try {
    return parseBool(value);
  } catch {
    return false;
  }
}

// parseFlatEnvApp reads the v1 single-app env vars and returns an AppConfig.
// Validation is deferred to validateApp so the error path is uniform with
// the JSON case.
export function parseFlatEnvApp(appId: string): AppConfig {
  const app = new AppConfig({
    id: appId,
    accessToken: getenv("EXPO_ACCESS_TOKEN"),
  });
  switch (getenv("KEYS_STORAGE_TYPE")) {
    case "local":
    case "":
      // "local" is the default when unset, matching v1 DefaultEnvValues.
      app.keys = new KeysConfig({
        mode: keysModeLocal,
        publicPath: getenv("PUBLIC_LOCAL_EXPO_KEY_PATH"),
        privatePath: getenv("PRIVATE_LOCAL_EXPO_KEY_PATH"),
      });
      break;
    case "aws-secrets-manager":
      app.keys = new KeysConfig({
        mode: keysModeAwssm,
        publicSecretId: getenv("AWSSM_EXPO_PUBLIC_KEY_SECRET_ID"),
        privateSecretId: getenv("AWSSM_EXPO_PRIVATE_KEY_SECRET_ID"),
      });
      break;
    case "environment":
      app.keys = new KeysConfig({
        mode: keysModeEnvironment,
        publicB64: getenv("PUBLIC_EXPO_KEY_B64"),
        privateB64: getenv("PRIVATE_EXPO_KEY_B64"),
      });
      break;
    default:
      // Leave Mode empty; validateApp will surface a clear error naming the
      // invalid KEYS_STORAGE_TYPE in the boot log.
      break;
  }
  return app;
}

export function validateApp(app: AppConfig, index: number): void {
  const prefix = sprintf("apps[%d]", index);
  validateAppId(app.id, prefix + ".id");
  if (app.accessToken === "") {
    throw new PortError(sprintf("%s.accessToken is required", prefix));
  }
  validateKeys(app.keys, prefix + ".keys");
}

// validateAppId centralizes every rule an app id must satisfy before it can
// be used as a path segment, map key, or route parameter. Kept together so
// the constraints stay in sync with isValidAppID / validateSegment.
export function validateAppId(id: string, fieldPath: string): void {
  if (id === "") {
    throw new PortError(sprintf("%s is required", fieldPath));
  }
  if (byteLength(id) > maxAppIdLen) {
    throw new PortError(sprintf("%s %q exceeds max length %d", fieldPath, id, maxAppIdLen));
  }
  // Reserved filesystem names, match validateSegment / isValidAppID so every
  // id-validation path agrees. "." and ".." would resolve to the bucket root
  // (or its parent) when interpolated into {appId}/{branch}/… on the local
  // backend.
  if (id === "." || id === "..") {
    throw new PortError(sprintf("%s %q is reserved", fieldPath, id));
  }
  if (reservedAppIds.has(id.toLowerCase())) {
    throw new PortError(sprintf("%s %q collides with a top-level route name", fieldPath, id));
  }
  for (const ch of id) {
    const r = ch.codePointAt(0) as number;
    if (r === 0x2f || r === 0x5c) {
      throw new PortError(sprintf("%s %q must not contain path separators", fieldPath, id));
    }
    if (isSpace(r)) {
      throw new PortError(sprintf("%s %q must not contain whitespace", fieldPath, id));
    }
    if (isControl(r)) {
      throw new PortError(sprintf("%s %q must not contain control characters", fieldPath, id));
    }
    // Only ASCII alphanumerics plus `-` / `_` / `.` are safe across
    // filesystems, URL paths and S3/GCS key rules. Unicode lookalikes
    // (e.g. U+2215 ∕, fullwidth slash U+FF0F ／) would bypass the separator
    // check above while still tripping up downstream consumers.
    if (r > 0x7f) {
      throw new PortError(sprintf("%s %q must be ASCII", fieldPath, id));
    }
    if (!isLetter(r) && !isDigit(r) && r !== 0x2d && r !== 0x5f && r !== 0x2e) {
      throw new PortError(sprintf("%s %q contains invalid character %q", fieldPath, id, r));
    }
  }
}

export function validateKeys(k: KeysConfig, prefix: string): void {
  // No config.isDbMode() check here since to avoid circular dependency
  const isDbMode = getenv("DB_URL") !== "";
  const allowedModes = [keysModeLocal, keysModeAwssm, keysModeEnvironment];
  // gcp-secret-manager is DB mode only, like database: an app gets it when
  // created through the API, and stateless mode has no env vars for it.
  if (isDbMode) {
    allowedModes.push(keysModeDatabase, keysModeGcpsm);
  }

  if (k.mode === "") {
    throw new PortError(sprintf("%s.mode is required (%s)", prefix, allowedModes.join("|")));
  }

  const hasLocal = k.publicPath !== "" || k.privatePath !== "";
  const hasAwssm = k.publicSecretId !== "" || k.privateSecretId !== "";
  const hasEnv = k.publicB64 !== "" || k.privateB64 !== "";
  const hasGcpsm = k.publicSecretVersionName !== "" || k.privateSecretVersionName !== "";

  switch (k.mode) {
    case keysModeLocal:
      if (k.publicPath === "" || k.privatePath === "") {
        throw new PortError(sprintf("%s: mode=local requires publicPath and privatePath", prefix));
      }
      if (hasAwssm || hasEnv || hasGcpsm) {
        throw new PortError(sprintf("%s: mode=local must not set aws-sm, gcp-sm or b64 fields", prefix));
      }
      break;
    case keysModeAwssm:
      if (k.publicSecretId === "" || k.privateSecretId === "") {
        throw new PortError(
          sprintf("%s: mode=aws-secrets-manager requires publicSecretId and privateSecretId", prefix),
        );
      }
      if (hasLocal || hasEnv || hasGcpsm) {
        throw new PortError(
          sprintf("%s: mode=aws-secrets-manager must not set local, gcp-sm or b64 fields", prefix),
        );
      }
      break;
    case keysModeEnvironment:
      if (k.publicB64 === "" || k.privateB64 === "") {
        throw new PortError(sprintf("%s: mode=environment requires publicB64 and privateB64", prefix));
      }
      if (hasLocal || hasAwssm || hasGcpsm) {
        throw new PortError(
          sprintf("%s: mode=environment must not set local, aws-sm or gcp-sm fields", prefix),
        );
      }
      validatePemKeyB64(k.publicB64, prefix + ".publicB64");
      validatePemKeyB64(k.privateB64, prefix + ".privateB64");
      break;
    case keysModeDatabase:
      if (!isDbMode) {
        throw new PortError(sprintf("%s: mode=database is not allowed when DB_URL is not set", prefix));
      }
      if (hasLocal || hasAwssm || hasGcpsm) {
        throw new PortError(sprintf("%s: mode=database must not set local, aws-sm or gcp-sm fields", prefix));
      }
      break;
    case keysModeGcpsm:
      if (!isDbMode) {
        throw new PortError(
          sprintf("%s: mode=gcp-secret-manager is not allowed when DB_URL is not set", prefix),
        );
      }
      if (k.publicSecretVersionName === "" || k.privateSecretVersionName === "") {
        throw new PortError(
          sprintf(
            "%s: mode=gcp-secret-manager requires publicSecretVersionName and privateSecretVersionName",
            prefix,
          ),
        );
      }
      if (hasLocal || hasAwssm || hasEnv) {
        throw new PortError(
          sprintf("%s: mode=gcp-secret-manager must not set local, aws-sm or b64 fields", prefix),
        );
      }
      validateGcpSecretVersionName(k.publicSecretVersionName, prefix + ".publicSecretVersionName");
      validateGcpSecretVersionName(k.privateSecretVersionName, prefix + ".privateSecretVersionName");
      break;
    default:
      throw new PortError(
        sprintf("%s.mode=%q is invalid (expected %s)", prefix, k.mode, allowedModes.join("|")),
      );
  }
}

// validateGcpSecretVersionName fails fast on a bare secret name or a typo,
// which would otherwise only surface at the first manifest signature.
export function validateGcpSecretVersionName(name: string, fieldPath: string): void {
  if (!gcpSecretVersionName.test(name)) {
    throw new PortError(
      sprintf(
        "%s %q must be a version resource name (projects/{project}/secrets/{secret}/versions/{version})",
        fieldPath,
        name,
      ),
    );
  }
}

// validatePemKeyB64 fails fast when a mode=environment key is structurally
// broken: not base64, or base64 that decodes to something that is clearly
// not a PEM-encoded key. Catches two common operator mistakes (double-
// encoded input, pasting raw PEM into a b64 field) at boot instead of at
// first manifest sign, where the symptom is an opaque 500.
export function validatePemKeyB64(b64: string, fieldPath: string): void {
  let decoded: Uint8Array;
  try {
    decoded = base64StdDecode(b64);
  } catch (err) {
    throw new PortError(
      sprintf("%s: invalid base64: %v", fieldPath, err instanceof Error ? err.message : err),
      { causes: [err] },
    );
  }
  if (!stringFromUtf8(decoded).includes("-----BEGIN ")) {
    throw new PortError(
      sprintf("%s: decoded value is not a PEM key (missing BEGIN marker)", fieldPath),
    );
  }
}

// listAppIds returns the configured app ids bytewise-sorted by id. Go
// ranges the map in unspecified order; D-16 fixes the port's order to
// bytewise-sorted (inside Go's documented unspecified order, recorded as
// a divergence from any single Go run) so the /api/apps JSON array is
// deterministic. Meant for read-only introspection (e.g. the dashboard
// /api/settings endpoint); never expose tokens or keys from the same path.
export function listAppIds(): string[] {
  return appsById === null ? [] : [...appsById.keys()].sort(stringCompare);
}

// listApps returns a public-safe descriptor for each configured app. Same
// contract as listAppIds (bytewise-sorted by id per D-16,
// snapshot-at-call-time) but includes the optional display name so
// clients like the dashboard can show a human-readable label instead of
// the raw UUID.
export function listApps(): AppDescriptor[] {
  if (appsById === null) return [];
  return [...appsById.values()]
    .sort((a, b) => stringCompare(a.id, b.id))
    .map((app) => new AppDescriptor({ id: app.id, name: app.name }));
}

// getAppConfig returns the resolved configuration for the given app id.
// Throws when the id is unknown so callers can return a clear 404 instead of
// silently serving a different app's content.
export function getAppConfig(appId: string): AppConfig {
  const app = appsById?.get(appId);
  if (app === undefined) {
    throw new PortError(sprintf("unknown app id %q", appId));
  }
  return app;
}

// resetAppsForTest clears the loaded apps cache. Intended for tests that
// need to reinitialize the config between runs. Unexported-equivalent naming
// keeps it out of "normal" autocompletion.
export function resetAppsForTest(): void {
  appsById = null;
}

// setAppsForTest replaces the in-memory registry with the given apps. Test-
// only: lets tests exercise the multi-app resolution paths (dashboard tenant
// isolation, per-app routing) directly, without going through the flat-env
// loader, which is single-app. Production multi-app lives in the control
// plane (DB mode); this shortcut just seeds the same registry the bucket
// store reads.
export function setAppsForTest(apps: AppConfig[]): void {
  const index = new Map<string, AppConfig>();
  for (const app of apps) {
    index.set(app.id, app);
  }
  appsById = index;
}
