// Stage-3 pilot divergences: local types and UpdateDeps replace untranslated
// packages. Storage supplies whole files and the cache holds decoded values.
// Cancellation stops new blob work but cannot interrupt in-flight storage calls.
// RawJson uses strings (invalid UTF-8 becomes U+FFFD) emitted verbatim per
// the judge. The optional clock defaults to wall time. Local MIME and net/url
// substitutes cover common assets and endpoint URLs.
import { createHash, getBase64URLEncoding } from "../crypto/crypto.ts";

// Pilot-local substitutes for internal/types, bucket, cache, config and version.
export type Platform = string;
export type RawJson = string | null;

export interface Update {
  appId: string;
  branch: string;
  runtimeVersion: string;
  updateId: string;
  createdAt?: bigint | number;
  updateUuid?: string;
}

export interface Asset {
  path: string;
  ext: string;
}

export interface PlatformMetadata {
  bundle: string;
  assets: Asset[] | null;
}

export interface MetadataObject {
  version: number | bigint;
  bundler: string;
  fileMetadata: { android: PlatformMetadata; ios: PlatformMetadata };
}

export interface UpdateMetadata {
  metadataJSON: MetadataObject;
  createdAt: string;
  id: string;
  fingerprint: string;
}

export interface ShapedAsset {
  hash: string;
  key: string;
  fileExtension: string;
  contentType: string;
}

export interface ConfigFile {
  path: string;
  hash: string;
}

export interface UpdateAssetMapping {
  launchAsset: ShapedAsset;
  assets: ShapedAsset[] | null;
  configFiles?: ConfigFile[] | null;
}

export interface ManifestAsset extends ShapedAsset {
  url: string;
}

export interface ExtraManifestData {
  expoClient: RawJson;
  branch: string;
  branchSurfingRefused?: string;
}

export interface UpdateManifest {
  id: string;
  createdAt: string;
  runtimeVersion: string;
  metadata: RawJson;
  assets: ManifestAsset[] | null;
  launchAsset: ManifestAsset;
  extra: ExtraManifestData;
}

export interface RollbackDirective {
  type: string;
  parameters: { commitTime: string };
}

export interface NoUpdateAvailableDirective {
  type: string;
}

export interface UpdateStoredMetadata {
  platform: Platform;
  commitHash: string;
  updateUUID: string;
  message?: string;
}

export interface StoredFile {
  bytes: Uint8Array;
  createdAt: Date;
}

export interface UpdateDeps {
  getFile(update: Update, path: string): Promise<StoredFile | null>;
  blobExists(appId: string, hash: string): Promise<boolean>;
  blobPromote(update: Update, hash: string): Promise<void>;
  cacheGet(key: string): unknown;
  cacheSet(key: string, value: unknown, ttlSeconds: number): void;
  baseUrl: string;
  version?: string;
  assetContentType?: (ext: string, isLaunch: boolean) => string;
  log?: (msg: string) => void;
}

// Pilot-local PortError and bucket sentinels. Preserve both branches of %w wraps.
class PortError extends Error {
  readonly code: string;
  readonly causes: unknown[];
  readonly sentinel?: Error;

  constructor(message: string, code = "Error", causes: unknown[] = [], sentinel?: Error) {
    super(message, { cause: causes[0] });
    this.name = "PortError";
    this.code = code;
    this.causes = causes;
    if (sentinel) this.sentinel = sentinel;
  }
}

export const errUploadMissing = new PortError("upload not found", "ErrUploadMissing");
export const errBlobHashMismatch = new PortError("uploaded blob does not match its hash", "ErrBlobHashMismatch");

export function isSentinel(e: unknown, sentinel: Error): boolean {
  if (e === sentinel) return true;
  if (!e || typeof e !== "object") return false;
  if ("sentinel" in e && e.sentinel === sentinel) return true;
  if ("causes" in e && Array.isArray(e.causes)) {
    return e.causes.some((cause: unknown) => isSentinel(cause, sentinel));
  }
  return "cause" in e && isSentinel(e.cause, sentinel);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function wrap(sentinel: Error, detail: string, cause?: unknown): PortError {
  const causes = cause === undefined ? [sentinel] : [sentinel, cause];
  return new PortError(sentinel.message + detail, "Error", causes, sentinel);
}

export const errUpdateMetadataMissing = new PortError("metadata.json missing from storage", "ErrUpdateMetadataMissing");

export async function getUpdateCheckStatus(update: Update, deps: UpdateDeps): Promise<Date | null> {
  try {
    const file = await deps.getFile(update, ".check");
    return file === null ? null : new Date(file.createdAt.getTime());
  } catch {
    return null;
  }
}

// Published updates are immutable. The TTL only reclaims storage.
export const immutableCacheTTLSeconds = 7 * 24 * 3600;

type VersionDeps = Pick<UpdateDeps, "version">;

export function computeLastUpdateCacheKey(
  appId: string, branch: string, runtimeVersion: string, platform: Platform, generation: string, deps?: VersionDeps,
): string {
  return cache2.key("lastUpdate", deps?.version ?? "development", appId, branch, runtimeVersion, platform, generation);
}

export function computeMetadataCacheKey(
  appId: string, branch: string, runtimeVersion: string, updateId: string, deps?: VersionDeps,
): string {
  return cache2.key("metadata", deps?.version ?? "development", appId, branch, runtimeVersion, updateId);
}

export function computeManifestResponseCacheKey(
  appId: string, branch: string, runtimeVersion: string, updateId: string, platform: Platform, deps?: VersionDeps,
): string {
  return cache2.key("manifest-response", deps?.version ?? "development", appId, branch, runtimeVersion, updateId, platform);
}

export function computeManifestAssetCacheKey(
  appId: string, update: Update, assetPath: string, deps?: VersionDeps,
): string {
  return cache2.key("asset", deps?.version ?? "development", appId, update.branch, update.runtimeVersion, update.updateId, assetPath);
}

// Invalid content fails the publish. Transient read failures must leave the
// folder intact so a re-publish can retry.
export const errInvalidExpoConfig = new PortError("invalid expoConfig.json", "ErrInvalidExpoConfig");
export const errExpoConfigUnreadable = new PortError("expoConfig.json could not be read", "ErrExpoConfigUnreadable");

// Keep the folder on a storage failure so the CLI can retry.
export const errBlobVerificationUnavailable = new PortError(
  "blob verification is temporarily unavailable", "ErrBlobVerificationUnavailable",
);

// Check that every announced file reached storage and promote verified blobs.
// Older updates without a mapping have their assets in the update folder.
export async function verifyUploadedUpdate(
  update: Update, mapping: UpdateAssetMapping | null, deps: UpdateDeps,
): Promise<void> {
  const metadata = await getMetadata(update, deps);
  const { ios, android } = metadata.metadataJSON.fileMetadata;
  if (ios.bundle === "" && android.bundle === "") {
    throw new PortError("missing bundle path in metadata");
  }
  // A malformed config would otherwise fail every device poll after publish.
  await getExpoConfig(update, deps);
  if (mapping === null) return verifyFolderUploaded(update, metadata, deps);
  return verifyBlobsUploaded(update, mapping, deps);
}

async function verifyFolderUploaded(update: Update, metadata: UpdateMetadata, deps: UpdateDeps): Promise<void> {
  const files: string[] = [];
  const { ios, android } = metadata.metadataJSON.fileMetadata;
  for (const platformMetadata of [ios, android]) {
    if (platformMetadata.bundle === "") continue;
    files.push(platformMetadata.bundle);
    for (const asset of platformMetadata.assets ?? []) files.push(asset.path);
  }
  for (const file of files) {
    let f: StoredFile | null;
    try {
      f = await deps.getFile(update, file);
    } catch (err) {
      throw new PortError(`checking file ${file}: ${errorText(err)}`, "Error", [err]);
    }
    if (f === null) throw new PortError(`missing file: ${file} in update`);
  }
}

const blobVerifyConcurrency = 16;

async function verifyBlobsUploaded(update: Update, mapping: UpdateAssetMapping, deps: UpdateDeps): Promise<void> {
  const g = new BlobVerifyGroup(blobVerifyConcurrency);
  const seen = new Set<string>();
  for (const asset of [mapping.launchAsset, ...(mapping.assets ?? [])]) {
    const { hash } = asset;
    if (seen.has(hash)) continue;
    seen.add(hash);
    if (g.signal.aborted) break;
    await g.go(async () => {
      let exists: boolean;
      try {
        exists = await deps.blobExists(update.appId, hash);
      } catch (err) {
        throw wrap(errBlobVerificationUnavailable, `: checking blob ${hash}: ${errorText(err)}`, err);
      }
      if (exists || g.signal.aborted) return;
      try {
        await deps.blobPromote(update, hash);
      } catch (err) {
        if (isSentinel(err, errUploadMissing)) {
          throw new PortError(`missing blob ${hash} in update`);
        }
        if (isSentinel(err, errBlobHashMismatch)) {
          throw new PortError(`storing blob ${hash}: ${errorText(err)}`, "Error", [err], errBlobHashMismatch);
        }
        throw wrap(errBlobVerificationUnavailable, `: storing blob ${hash}: ${errorText(err)}`, err);
      }
    });
  }
  await g.wait();
}

// Both mappings are per-platform. Two paths may carry identical content.
export function areUpdatesIdentical(
  stored: UpdateAssetMapping | null, incoming: UpdateAssetMapping | null,
): boolean {
  if (stored === null || incoming === null) return false;
  if (stored.launchAsset.hash === "" || stored.launchAsset.hash !== incoming.launchAsset.hash) return false;
  if ((stored.assets?.length ?? 0) !== (incoming.assets?.length ?? 0)) return false;
  const storedHashes = new Map<string, number>();
  for (const asset of stored.assets ?? []) {
    storedHashes.set(asset.hash, (storedHashes.get(asset.hash) ?? 0) + 1);
  }
  for (const asset of incoming.assets ?? []) {
    const count = storedHashes.get(asset.hash) ?? 0;
    if (count === 0) return false;
    storedHashes.set(asset.hash, count - 1);
  }
  return sameConfigFiles(stored.configFiles ?? [], incoming.configFiles ?? []);
}

function sameConfigFiles(stored: ConfigFile[], incoming: ConfigFile[]): boolean {
  if (stored.length !== incoming.length) return false;
  const storedByPath = new Map<string, string>();
  for (const file of stored) storedByPath.set(file.path, file.hash);
  for (const file of incoming) {
    if (storedByPath.get(file.path) !== file.hash) return false;
  }
  return true;
}

export async function getExpoConfig(update: Update, deps: UpdateDeps): Promise<RawJson> {
  let resp: StoredFile | null;
  try {
    resp = await deps.getFile(update, "expoConfig.json");
  } catch (err) {
    throw wrap(errExpoConfigUnreadable, `: ${errorText(err)}`, err);
  }
  if (resp === null) return "{}";
  try {
    const decoder = new JsonDecoder(resp.bytes);
    const expoConfig = decoder.raw();
    // A publish writes a single document. Reject a second value or trailing junk.
    if (decoder.more()) {
      decoder.raw();
      throw wrap(errInvalidExpoConfig, ": trailing content after the JSON document");
    }
    return expoConfig;
  } catch (err) {
    if (isSentinel(err, errInvalidExpoConfig)) throw err;
    throw classifyExpoConfigError(err);
  }
}

function classifyExpoConfigError(err: unknown): PortError {
  const sentinel = err instanceof JsonSyntaxError ? errInvalidExpoConfig : errExpoConfigUnreadable;
  return wrap(sentinel, `: ${errorText(err)}`, err);
}

export async function getMetadata(update: Update, deps: UpdateDeps): Promise<UpdateMetadata> {
  const metadataCacheKey = computeMetadataCacheKey(update.appId, update.branch, update.runtimeVersion, update.updateId, deps);
  const cached = deps.cacheGet(metadataCacheKey);
  if (isUpdateMetadata(cached)) return structuredClone(cached);
  const file = await deps.getFile(update, "metadata.json");
  if (file === null) {
    throw wrap(errUpdateMetadataMissing, ` for update ${update.appId}/${update.branch}/${update.runtimeVersion}/${update.updateId}`);
  }
  const createdAt = file.createdAt.toISOString();
  let metadataJSON: MetadataObject;
  try {
    metadataJSON = decodeMetadataObject(new JsonDecoder(file.bytes).decode());
  } catch (err) {
    deps.log?.(`error decoding metadata json: ${errorText(err)}`);
    throw err;
  }

  const stringifiedMetadata = encodeMetadataObject(metadataJSON);
  const hashInput = `${stringifiedMetadata}::${update.updateId}::${update.branch}::${update.runtimeVersion}`;
  const id = await createHash(hashBytes(hashInput), "sha256", "hex");
  const fingerPrintHash = `${stringifiedMetadata}::${update.branch}::${update.runtimeVersion}`;
  const fingerprint = await createHash(hashBytes(fingerPrintHash), "sha256", "hex");
  const metadata = { metadataJSON, createdAt, id, fingerprint };
  deps.cacheSet(metadataCacheKey, structuredClone(metadata), immutableCacheTTLSeconds);
  return metadata;
}

export function buildFinalManifestAssetUrlURL(
  baseURL: string, assetFilePath: string, runtimeVersion: string, platform: Platform, branch: string, updateId: string,
): string {
  // Pin the asset to the exact update the manifest came from for rollout clients.
  return assetUrl(baseURL, { asset: assetFilePath, runtimeVersion, platform, branch, updateId });
}

// Content-addressed assets have no path. "bundle" identifies the launch asset.
export function buildBlobAssetURL(baseURL: string, hash: string, fileExtension: string, platform: Platform): string {
  return assetUrl(baseURL, { h: hash, ext: fileExtension.replace(/^\./, ""), platform });
}

export function getAssetEndpoint(deps: Pick<UpdateDeps, "baseUrl">): string {
  return deps.baseUrl + "/assets";
}

async function shapeManifestAsset(
  update: Update, asset: Asset, isLaunchAsset: boolean, platform: Platform, deps: UpdateDeps,
): Promise<ManifestAsset> {
  const cacheKey = computeManifestAssetCacheKey(update.appId, update, asset.path, deps);
  const cached = deps.cacheGet(cacheKey);
  if (isManifestAsset(cached)) return structuredClone(cached);
  const assetFilePath = asset.path;
  const assetFile = await deps.getFile(update, asset.path);
  if (assetFile === null) throw new PortError(`asset file not found: ${asset.path}`);

  const byteAsset = assetFile.bytes;
  const assetHash = await createHash(byteAsset, "sha256", "base64");
  const urlEncodedHash = getBase64URLEncoding(assetHash);
  const key = await createHash(byteAsset, "md5", "hex");
  const keyExtensionSuffix = "." + (isLaunchAsset ? "bundle" : asset.ext);
  const contentType = (deps.assetContentType ?? assetContentType)(asset.ext, isLaunchAsset);
  const finalUrl = buildFinalManifestAssetUrlURL(
    getAssetEndpoint(deps), assetFilePath, update.runtimeVersion, platform, update.branch, update.updateId,
  );
  const manifestAsset = { hash: urlEncodedHash, key, fileExtension: keyExtensionSuffix, contentType, url: finalUrl };
  deps.cacheSet(cacheKey, structuredClone(manifestAsset), immutableCacheTTLSeconds);
  return manifestAsset;
}

function computeManifestMetadata(update: Update): RawJson {
  return `{"branch":${goJsonString(update.branch)}}`;
}

type ManifestAssets = [ManifestAsset[], ManifestAsset];

async function manifestAssets(
  metadata: UpdateMetadata, update: Update, mapping: UpdateAssetMapping | null, platform: Platform, deps: UpdateDeps,
): Promise<ManifestAssets> {
  if (mapping !== null) return manifestAssetsFromMapping(mapping, platform, deps);
  return manifestAssetsFromFolder(metadata, update, platform, deps);
}

// The publish stored every field except the URL. No asset reads are needed.
function manifestAssetsFromMapping(mapping: UpdateAssetMapping, platform: Platform, deps: UpdateDeps): ManifestAssets {
  function toManifestAsset(shaped: ShapedAsset): ManifestAsset {
    const assetURL = buildBlobAssetURL(getAssetEndpoint(deps), shaped.hash, shaped.fileExtension, platform);
    return {
      hash: shaped.hash,
      key: shaped.key,
      fileExtension: shaped.fileExtension,
      contentType: shaped.contentType,
      url: assetURL,
    };
  }
  const launchAsset = toManifestAsset(mapping.launchAsset);
  const assets = (mapping.assets ?? []).map(toManifestAsset);
  return [assets, launchAsset];
}

// Updates published before the mapping existed require reading and hashing every file.
async function manifestAssetsFromFolder(
  metadata: UpdateMetadata, update: Update, platform: Platform, deps: UpdateDeps,
): Promise<ManifestAssets> {
  const platformSpecificMetadata = platform === "ios" || platform === "android"
    ? metadata.metadataJSON.fileMetadata[platform] : undefined;
  if (!platformSpecificMetadata || platformSpecificMetadata.bundle === "") {
    throw new PortError(`platform ${platform} not supported by update ${update.appId}/${update.branch}/${update.runtimeVersion}/${update.updateId}`);
  }
  const input = platformSpecificMetadata.assets ?? [];
  const assets = new Array<ManifestAsset>(input.length);
  const errs: unknown[] = [];
  // WaitGroup join. Collect failures in completion order, assets in input order.
  await Promise.all(input.map(async (asset, index) => {
    try {
      assets[index] = await shapeManifestAsset(update, asset, false, platform, deps);
    } catch (err) {
      errs.push(err);
    }
  }));
  if (errs.length > 0) throw errs[0];
  const launchAsset = await shapeManifestAsset(
    update, { path: platformSpecificMetadata.bundle, ext: "" }, true, platform, deps,
  );
  return [assets, launchAsset];
}

// The caller owns the manifest-response cache.
export async function composeUpdateManifest(
  metadata: UpdateMetadata, update: Update, storedMetadata: UpdateStoredMetadata,
  mapping: UpdateAssetMapping | null, platform: Platform, deps: UpdateDeps,
): Promise<UpdateManifest> {
  const expoConfig = await getExpoConfig(update, deps);
  const [assets, launchAsset] = await manifestAssets(metadata, update, mapping, platform, deps);
  return {
    id: storedMetadata.updateUUID,
    createdAt: metadata.createdAt,
    runtimeVersion: update.runtimeVersion,
    metadata: computeManifestMetadata(update),
    assets,
    launchAsset,
    extra: { expoClient: expoConfig, branch: update.branch },
  };
}

export function createRollbackDirective(_update: Update, commitTime: string): RollbackDirective {
  return { type: "rollBackToEmbedded", parameters: { commitTime } };
}

export function createNoUpdateAvailableDirective(): NoUpdateAvailableDirective {
  return { type: "noUpdateAvailable" };
}

export async function retrieveUpdateStoredMetadata(update: Update, deps: UpdateDeps): Promise<UpdateStoredMetadata | null> {
  const file = await deps.getFile(update, "update-metadata.json");
  if (file === null) return null;
  const metadata: UpdateStoredMetadata = { platform: "", commitHash: "", updateUUID: "" };
  const value = new JsonDecoder(file.bytes).decode();
  for (const [key, field] of fields(value, "UpdateStoredMetadata")) {
    if (field === null) continue;
    switch (key) {
      case "platform": metadata.platform = stringField(field, "UpdateStoredMetadata.platform", "types.Platform"); break;
      case "commithash": metadata.commitHash = stringField(field, "UpdateStoredMetadata.commitHash"); break;
      case "updateuuid": metadata.updateUUID = stringField(field, "UpdateStoredMetadata.updateUUID"); break;
      case "message": metadata.message = stringField(field, "UpdateStoredMetadata.message"); break;
    }
  }
  return metadata;
}

// Parallel platform publishes can reach the database in the same millisecond.
// Append a platform digit to keep their IDs distinct even without network delays.
export function generateUpdateTimestamp(platform: Platform, nowMs: bigint | number = new Date().getTime()): bigint {
  const milli = BigInt(nowMs);
  let platformModifier: bigint;
  switch (platform) {
    case "ios": platformModifier = 1n; break;
    case "android": platformModifier = 2n; break;
    default: platformModifier = 9n;
  }
  return BigInt.asIntN(64, BigInt.asIntN(64, milli * 10n) + platformModifier);
}

export function convertUpdateTimestampToString(updateId: bigint): string {
  return updateId.toString(10);
}

// Pilot-local encoding/json helpers. RawJson already contains its own framing.
export function goJsonString(s: string): string {
  return JSON.stringify(wellFormed(s)).replace(/[<>&\u2028\u2029]/g, (c) =>
    "\\u" + c.codePointAt(0)!.toString(16).padStart(4, "0"));
}

function encodeManifestAsset(asset: ManifestAsset): string {
  return `{"hash":${goJsonString(asset.hash)},"key":${goJsonString(asset.key)}`
    + `,"fileExtension":${goJsonString(asset.fileExtension)},"contentType":${goJsonString(asset.contentType)}`
    + `,"url":${goJsonString(asset.url)}}`;
}

export function encodeUpdateManifest(m: UpdateManifest): string {
  const assets = m.assets === null ? "null" : `[${m.assets.map(encodeManifestAsset).join(",")}]`;
  const refused = m.extra.branchSurfingRefused;
  return `{"id":${goJsonString(m.id)},"createdAt":${goJsonString(m.createdAt)}`
    + `,"runtimeVersion":${goJsonString(m.runtimeVersion)},"metadata":${m.metadata ?? "null"}`
    + `,"assets":${assets},"launchAsset":${encodeManifestAsset(m.launchAsset)}`
    + `,"extra":{"expoClient":${m.extra.expoClient ?? "null"},"branch":${goJsonString(m.extra.branch)}`
    + (refused ? `,"branchSurfingRefused":${goJsonString(refused)}` : "") + "}}";
}

export function encodeRollbackDirective(d: RollbackDirective): string {
  return `{"type":${goJsonString(d.type)},"parameters":{"commitTime":${goJsonString(d.parameters.commitTime)}}}`;
}

export function encodeNoUpdateAvailableDirective(d: NoUpdateAvailableDirective): string {
  return `{"type":${goJsonString(d.type)}}`;
}

function encodeMetadataObject(m: MetadataObject): string {
  function encodePlatform(p: PlatformMetadata): string {
    const assets = p.assets === null ? "null" : "[" + p.assets.map(a =>
      `{"path":${goJsonString(a.path)},"ext":${goJsonString(a.ext)}}`).join(",") + "]";
    return `{"bundle":${goJsonString(p.bundle)},"assets":${assets}}`;
  }
  return `{"version":${m.version},"bundler":${goJsonString(m.bundler)},"fileMetadata":{`
    + `"android":${encodePlatform(m.fileMetadata.android)},"ios":${encodePlatform(m.fileMetadata.ios)}}}`;
}

function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function hashBytes(s: string): Uint8Array {
  if (wellFormed(s) !== s) throw new PortError("invalid UTF-8");
  return new TextEncoder().encode(s);
}

// Decoder.Decode consumes one value. Preserve ordered members (including
// duplicates) for struct decoding and the original source span for RawJson.
type JsonValue = null | boolean | string | { number: string } | JsonValue[] | JsonObject;
interface JsonObject { members: [string, JsonValue][] }

class JsonSyntaxError extends PortError {
  constructor(message: string) {
    super(message, "SyntaxError");
    this.name = "JsonSyntaxError";
  }
}

// Go consumes one byte per invalid rune. TextDecoder normally combines a
// truncated multibyte prefix into a single replacement character.
function decodeUtf8(bytes: Uint8Array): string {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  try {
    return decoder.decode(bytes);
  } catch {
    let result = "";
    for (let i = 0; i < bytes.length;) {
      const b = bytes[i]!;
      if (b < 0x80) {
        result += String.fromCodePoint(b);
        i++;
        continue;
      }
      const width = b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
      try {
        result += decoder.decode(bytes.subarray(i, i + width));
        i += width;
      } catch {
        result += "\uFFFD";
        i++;
      }
    }
    return result;
  }
}

class JsonDecoder {
  private readonly source: string;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.source = decodeUtf8(bytes);
  }

  more(): boolean {
    while (/[ \t\r\n]/.test(this.source[this.pos] ?? "")) this.pos++;
    return this.pos < this.source.length;
  }

  raw(): string {
    this.more();
    const start = this.pos;
    this.decode(false);
    return this.source.slice(start, this.pos);
  }

  decode(collect = true): JsonValue {
    if (!this.more()) throw new JsonSyntaxError("EOF");
    const stack: (JsonObject | JsonValue[])[] = [];
    let root: JsonValue = null;
    let next = true;
    do {
      const parent = stack[stack.length - 1];
      this.more();
      let key = "";
      if (parent) {
        const array = Array.isArray(parent);
        if (this.take(array ? "]" : "}")) {
          stack.pop();
          next = false;
          continue;
        }
        if (!next) {
          if (!this.take(",")) this.invalid(array ? "after array element" : "after object key:value pair");
          this.more();
        }
        if (!array) {
          if (this.source[this.pos] !== '"') this.invalid("looking for beginning of object key string");
          key = this.string(collect);
          this.more();
          if (!this.take(":")) this.invalid("after object key");
          this.more();
        }
      }

      let value: JsonValue;
      const ch = this.source[this.pos];
      next = ch === "{" || ch === "[";
      if (next) {
        if (stack.length === 10000) this.invalid("exceeded max depth");
        value = ch === "{" ? { members: [] } : [];
        stack.push(value);
        this.pos++;
      } else if (ch === '"') {
        value = this.string(collect);
      } else if (ch === "t" || ch === "f" || ch === "n") {
        const literal = ch === "t" ? "true" : ch === "f" ? "false" : "null";
        for (const c of literal) {
          if (!this.take(c)) this.invalid(`in literal ${literal} (expecting '${c}')`);
        }
        value = literal === "null" ? null : literal === "true";
      } else if (ch === "-" || /[0-9]/.test(ch ?? "")) {
        value = { number: this.number() };
      } else {
        this.invalid("looking for beginning of value");
      }
      if (collect) {
        if (!parent) root = value;
        else if (Array.isArray(parent)) parent.push(value);
        else parent.members.push([key, value]);
      }
    } while (stack.length > 0);
    return root;
  }

  private take(c: string): boolean {
    if (this.source[this.pos] !== c) return false;
    this.pos++;
    return true;
  }

  private string(collect: boolean): string {
    const start = this.pos++;
    while (!this.take('"')) {
      if (this.take("\\")) {
        if (this.take("u")) {
          for (let i = 0; i < 4; i++) {
            if (!/[0-9a-fA-F]/.test(this.source[this.pos] ?? "")) this.invalid("in \\u hexadecimal character escape");
            this.pos++;
          }
          continue;
        }
        if (!/["\\/bfnrt]/.test(this.source[this.pos] ?? "")) this.invalid("in string escape code");
      } else if (this.pos >= this.source.length || this.source[this.pos]! < " ") {
        this.invalid("in string literal");
      }
      this.pos++;
    }
    return collect ? wellFormed(JSON.parse(this.source.slice(start, this.pos)) as string) : "";
  }

  private number(): string {
    const start = this.pos;
    this.take("-");
    if (!this.take("0")) this.digits("in numeric literal");
    if (this.take(".")) this.digits("after decimal point in numeric literal");
    if (this.take("e") || this.take("E")) {
      if (!this.take("+")) this.take("-");
      this.digits("in exponent of numeric literal");
    }
    return this.source.slice(start, this.pos);
  }

  private digits(context: string): void {
    const start = this.pos;
    while (/[0-9]/.test(this.source[this.pos] ?? "")) this.pos++;
    if (start === this.pos) this.invalid(context);
  }

  private invalid(context: string): never {
    if (this.pos === this.source.length) throw new JsonSyntaxError("unexpected EOF");
    const byte = new TextEncoder().encode(this.source.slice(this.pos, this.pos + 2))[0]!;
    const c = String.fromCodePoint(byte);
    const quoted = c === "'" ? "\\'" : c === '"' ? '"' : byte < 32 && !"\b\f\n\r\t".includes(c)
      ? "\\x" + byte.toString(16).padStart(2, "0") : JSON.stringify(c).slice(1, -1);
    throw new JsonSyntaxError(`invalid character '${quoted}' ${context}`);
  }
}

function unmarshalError(v: JsonValue, field: string, type: string): never {
  const kind = typeof v === "string" ? "string" : typeof v === "boolean" ? "bool"
    : Array.isArray(v) ? "array" : v && "number" in v ? "number" : "object";
  const target = field ? `struct field ${field}` : "value";
  throw new PortError(`json: cannot unmarshal ${kind} into Go ${target} of type ${type}`, "UnmarshalTypeError");
}

function fields(v: JsonValue, type: string, field = ""): [string, JsonValue][] {
  if (v === null) return [];
  if (typeof v !== "object" || !("members" in v)) unmarshalError(v, field, "types." + type);
  // The only non-ASCII simple folds to letters in these tags are ſ and K.
  return v.members.map(([key, value]) => [key.replace(/ſ/g, "s").toLowerCase(), value]);
}

function stringField(v: JsonValue, field: string, type = "string"): string {
  if (typeof v !== "string") unmarshalError(v, field, type);
  return v;
}

function decodeMetadataObject(value: JsonValue): MetadataObject {
  const m: MetadataObject = {
    version: 0, bundler: "",
    fileMetadata: { android: { bundle: "", assets: null }, ios: { bundle: "", assets: null } },
  };
  // Duplicate slices refill the same backing array, even across a shorter refill.
  const backing = new Map<PlatformMetadata, Asset[]>();
  for (const [key, field] of fields(value, "MetadataObject")) {
    if (field === null) continue;
    if (key === "version") {
      if (typeof field !== "object" || !("number" in field)) unmarshalError(field, "MetadataObject.version", "int");
      const raw = field.number;
      const n = /^-?[0-9]{1,19}$/.test(raw) ? BigInt(raw) : null;
      if (n === null || BigInt.asIntN(64, n) !== n) {
        throw new PortError(`json: cannot unmarshal number ${raw} into Go struct field MetadataObject.version of type int`, "UnmarshalTypeError");
      }
      m.version = Number.isSafeInteger(Number(n)) ? Number(n) : n;
    } else if (key === "bundler") {
      m.bundler = stringField(field, "MetadataObject.bundler");
    } else if (key === "filemetadata") {
      for (const [platform, data] of fields(field, "FileMetadata", "MetadataObject.fileMetadata")) {
        if (platform !== "android" && platform !== "ios") continue;
        const p = m.fileMetadata[platform];
        const path = `fileMetadata.${platform}`;
        for (const [name, item] of fields(data, "PlatformMetadata", "FileMetadata." + path)) {
          if (name === "bundle" && item !== null) {
            p.bundle = stringField(item, `PlatformMetadata.${path}.bundle`);
          } else if (name === "assets") {
            if (item === null || (Array.isArray(item) && item.length === 0)) {
              backing.delete(p);
              p.assets = item === null ? null : [];
              continue;
            }
            if (!Array.isArray(item)) unmarshalError(item, `PlatformMetadata.${path}.assets`, "[]types.Asset");
            const assets = backing.get(p) ?? [];
            backing.set(p, assets);
            for (const [i, entry] of item.entries()) {
              const asset = assets[i] ??= { path: "", ext: "" };
              for (const [k, v] of fields(entry, "Asset", `PlatformMetadata.${path}.assets`)) {
                if ((k === "path" || k === "ext") && v !== null) {
                  asset[k] = stringField(v, `Asset.${path}.assets.${k}`);
                }
              }
            }
            p.assets = assets.slice(0, item.length);
          }
        }
      }
    }
  }
  return m;
}

// Pilot-local errgroup.WithContext with one producer and SetLimit backpressure.
class BlobVerifyGroup {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly limit: number;
  private readonly active = new Set<Promise<void>>();
  private wake?: () => void;

  constructor(limit: number) {
    this.limit = limit;
  }

  async go(task: () => Promise<void>): Promise<void> {
    if (this.active.size === this.limit) {
      await new Promise<void>(resolve => { this.wake = resolve; });
    }
    if (this.signal.aborted) return;
    const running = task().catch((err: unknown) => {
      if (!this.signal.aborted) this.controller.abort(err);
    }).finally(() => {
      this.active.delete(running);
      this.wake?.();
      delete this.wake;
    });
    this.active.add(running);
  }

  async wait(): Promise<void> {
    await Promise.all(this.active);
    this.signal.throwIfAborted();
    this.controller.abort();
  }
}

// Pilot-local cache.Key and decoded cache entry checks.
const cache2 = {
  key(...segments: string[]): string {
    return segments.map(s => s.replaceAll("%", "%25").replaceAll(":", "%3A")).join(":");
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUpdateMetadata(value: unknown): value is UpdateMetadata {
  if (!isRecord(value) || !isRecord(value.metadataJSON)) return false;
  const { version, bundler, fileMetadata } = value.metadataJSON;
  return typeof value.id === "string" && typeof value.fingerprint === "string" && typeof value.createdAt === "string"
    && (typeof version === "bigint" || Number.isSafeInteger(version)) && typeof bundler === "string"
    && isRecord(fileMetadata) && [fileMetadata.android, fileMetadata.ios].every(p =>
      isRecord(p) && typeof p.bundle === "string" && (p.assets === null || (Array.isArray(p.assets) &&
        p.assets.every((a: unknown) => isRecord(a) && typeof a.path === "string" && typeof a.ext === "string"))));
}

function isManifestAsset(value: unknown): value is ManifestAsset {
  return isRecord(value) && ["hash", "key", "fileExtension", "contentType", "url"].every(k => typeof value[k] === "string");
}

// Pilot-local fallback for AssetContentType when the caller supplies no MIME table.
function assetContentType(ext: string, isLaunchAsset: boolean): string {
  if (isLaunchAsset) return "application/javascript";
  const types: Record<string, string> = {
    ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
    gif: "image/gif", avif: "image/avif", svg: "image/svg+xml", ico: "image/vnd.microsoft.icon",
    json: "application/json", js: "text/javascript; charset=utf-8", txt: "text/plain; charset=utf-8",
    html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", pdf: "application/pdf",
    mp3: "audio/mpeg", wav: "audio/x-wav", mp4: "video/mp4", webm: "video/webm",
  };
  const key = ext.replace(/^\./, "").toLowerCase();
  return Object.hasOwn(types, key) ? types[key]! : "application/octet-stream";
}

// Pilot-local net/url subset. Values.Encode sorts these fixed ASCII query keys.
function queryEscape(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.codePointAt(0)!.toString(16).toUpperCase())
    .replaceAll("%20", "+");
}

function assetUrl(baseURL: string, values: Record<string, string>): string {
  const hash = baseURL.indexOf("#");
  const raw = hash < 0 ? baseURL : baseURL.slice(0, hash);
  const fragment = hash < 0 ? "" : baseURL.slice(hash + 1);
  function invalid(message: string, input = raw): never {
    const cause = new PortError(`parse ${JSON.stringify(input)}: ${message}`);
    throw new PortError(`invalid base URL: ${cause.message}`, "Error", [cause]);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) invalid("net/url: invalid control character in URL");
  const base = raw.split("?", 1)[0]!;
  if (base.startsWith(":")) invalid("missing protocol scheme");
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(base)?.[0] ?? "";
  let rest = base.slice(scheme.length);
  let prefix = scheme.toLowerCase();
  if (!scheme && rest.split("/", 1)[0]!.includes(":")) invalid("first path segment in URL cannot contain colon");

  function escaped(part: string, isFragment: boolean): string {
    const bad = /%(?![0-9a-fA-F]{2})/.exec(part);
    if (bad) {
      const escape = part.slice(bad.index, bad.index + 3);
      invalid(`invalid URL escape ${JSON.stringify(escape)}`, isFragment ? baseURL : raw);
    }
    const valid = isFragment ? /^[A-Za-z0-9._~!$&'()*+,;=:@%/?[\]-]*$/ : /^[A-Za-z0-9._~!$&'()*+,;=:@%/[\]-]*$/;
    if (valid.test(part)) return part;
    const safe = isFragment ? /[A-Za-z0-9._~!$&()*+,;=:@/?-]/ : /[A-Za-z0-9._~$&+,;=:@/-]/;
    // An invalid RawPath is re-escaped from the decoded path bytes.
    return encodeURIComponent(part).replace(/%25([a-fA-F0-9]{2})|%([a-fA-F0-9]{2})|./g,
      (token, encoded?: string, literal?: string) => {
        const hex = encoded ?? literal;
        const c = hex ? String.fromCodePoint(Number("0x" + hex)) : token;
        if (safe.test(c)) return c;
        return "%" + (hex ?? c.codePointAt(0)!.toString(16)).toUpperCase().padStart(2, "0");
      });
  }

  if (rest.startsWith("//") && (scheme || !rest.startsWith("///"))) {
    const authority = rest.slice(2).split("/", 1)[0]!;
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    if (host.startsWith("[") && !host.includes("]")) invalid("missing ']' in host");
    const port = host.startsWith("[") ? host.slice(host.lastIndexOf("]") + 1) : host.match(/:[^:]*$/)?.[0] ?? "";
    if (port && !/^:[0-9]*$/.test(port)) invalid(`invalid port ${JSON.stringify(port)} after host`);
    const bad = /[ "<>\\^`{|}]/.exec(host);
    if (bad) invalid(`invalid character ${JSON.stringify(bad[0])} in host name`);
    const percent = /%(?!25|[89A-Fa-f][0-9a-fA-F])/.exec(host);
    if (percent) invalid(`invalid URL escape ${JSON.stringify(host.slice(percent.index, percent.index + 3))}`);
    prefix += "//" + authority.replace(/[^\x00-\x7F]/gu, c => encodeURIComponent(c));
    rest = rest.slice(authority.length + 2);
  } else if (scheme && rest && !rest.startsWith("/")) {
    prefix += rest;
    rest = "";
  }
  const query = Object.keys(values).sort().map(k => k + "=" + queryEscape(values[k]!)).join("&");
  return prefix + escaped(rest, false) + "?" + query + (fragment ? "#" + escaped(fragment, true) : "");
}
