// Idiomatic edition (pilot double translation) of internal/update/updates.go.
// Storage/cache/config are injected (UpdateDeps); JSON emission is an explicit
// Go-compatible encoder for the manifest shapes (field order, HTML escaping,
// omitempty, nil-vs-empty, RawMessage verbatim) because signed bytes depend on it.
import { createHash, getBase64URLEncoding } from "../crypto/crypto.ts";

export type Platform = string;
export type RawJson = string | null;

export interface Update { appId: string; branch: string; runtimeVersion: string; updateId: string; createdAt?: bigint; updateUuid?: string }
export interface Asset { path: string; ext: string }
export interface PlatformMetadata { bundle: string; assets: Asset[] | null }
export interface MetadataObject { version: number; bundler: string; fileMetadata: { android: PlatformMetadata; ios: PlatformMetadata } }
export interface UpdateMetadata { metadataJSON: MetadataObject; createdAt: string; id: string; fingerprint: string }
export interface ShapedAsset { hash: string; key: string; fileExtension: string; contentType: string }
export interface ConfigFile { path: string; hash: string }
export interface UpdateAssetMapping { launchAsset: ShapedAsset; assets: ShapedAsset[] | null; configFiles?: ConfigFile[] | null }
export interface ManifestAsset { hash: string; key: string; fileExtension: string; contentType: string; url: string }
export interface ExtraManifestData { expoClient: RawJson; branch: string; branchSurfingRefused?: string }
export interface UpdateManifest {
  id: string; createdAt: string; runtimeVersion: string; metadata: RawJson;
  assets: ManifestAsset[] | null; launchAsset: ManifestAsset; extra: ExtraManifestData;
}
export interface RollbackDirective { type: string; parameters: { commitTime: string } }
export interface NoUpdateAvailableDirective { type: string }
export interface UpdateStoredMetadata { platform: Platform; commitHash: string; updateUUID: string; message?: string }

export interface StoredFile { bytes: Uint8Array; createdAt: Date }
export interface UpdateDeps {
  getFile(update: Update, path: string): Promise<StoredFile | null>;
  blobExists(appId: string, hash: string): Promise<boolean>;
  blobPromote(update: Update, hash: string): Promise<void>;
  cacheGet(key: string): unknown;
  cacheSet(key: string, value: unknown, ttlSeconds: number): void;
  baseUrl: string;
  version?: string;
  assetContentType?: (ext: string, isLaunchAsset: boolean) => string;
  log?: (message: string) => void;
}

export const errUpdateMetadataMissing = new Error("metadata.json missing from storage");
export const errInvalidExpoConfig = new Error("invalid expoConfig.json");
export const errExpoConfigUnreadable = new Error("expoConfig.json could not be read");
export const errBlobVerificationUnavailable = new Error("blob verification is temporarily unavailable");
export const errUploadMissing = new Error("upload missing");
export const errBlobHashMismatch = new Error("blob hash mismatch");
export const immutableCacheTTLSeconds = 7 * 24 * 3600;

const sentinelWrap = (sentinel: Error, message: string, cause?: unknown): Error =>
  Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { sentinel });
export const isSentinel = (e: unknown, sentinel: Error): boolean =>
  e === sentinel || (typeof e === "object" && e !== null && (e as { sentinel?: Error }).sentinel === sentinel);

// --- Go encoding/json subset ---
export function goJsonString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"' || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "<") out += "\\u003c";
    else if (ch === ">") out += "\\u003e";
    else if (ch === "&") out += "\\u0026";
    else if (cp === 0x2028) out += "\\u2028";
    else if (cp === 0x2029) out += "\\u2029";
    else if (cp < 0x20) out += "\\u" + cp.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + '"';
}
const raw = (r: RawJson): string => (r === null ? "null" : r);
const assetJson = (a: ManifestAsset): string =>
  `{"hash":${goJsonString(a.hash)},"key":${goJsonString(a.key)},"fileExtension":${goJsonString(a.fileExtension)},"contentType":${goJsonString(a.contentType)},"url":${goJsonString(a.url)}}`;

export function encodeUpdateManifest(m: UpdateManifest): string {
  const assets = m.assets === null ? "null" : `[${m.assets.map(assetJson).join(",")}]`;
  const refused = m.extra.branchSurfingRefused
    ? `,"branchSurfingRefused":${goJsonString(m.extra.branchSurfingRefused)}` : "";
  return `{"id":${goJsonString(m.id)},"createdAt":${goJsonString(m.createdAt)},"runtimeVersion":${goJsonString(m.runtimeVersion)},"metadata":${raw(m.metadata)},"assets":${assets},"launchAsset":${assetJson(m.launchAsset)},"extra":{"expoClient":${raw(m.extra.expoClient)},"branch":${goJsonString(m.extra.branch)}${refused}}}`;
}
export const encodeRollbackDirective = (d: RollbackDirective): string =>
  `{"type":${goJsonString(d.type)},"parameters":{"commitTime":${goJsonString(d.parameters.commitTime)}}}`;
export const encodeNoUpdateAvailableDirective = (d: NoUpdateAvailableDirective): string =>
  `{"type":${goJsonString(d.type)}}`;

function encodeMetadataObject(m: MetadataObject): string {
  const pm = (p: PlatformMetadata): string => {
    const assets = p.assets === null ? "null"
      : `[${p.assets.map((a) => `{"path":${goJsonString(a.path)},"ext":${goJsonString(a.ext)}}`).join(",")}]`;
    return `{"bundle":${goJsonString(p.bundle)},"assets":${assets}}`;
  };
  return `{"version":${m.version},"bundler":${goJsonString(m.bundler)},"fileMetadata":{"android":${pm(m.fileMetadata.android)},"ios":${pm(m.fileMetadata.ios)}}}`;
}

// --- cache keys (cache.Key: %-escape % and :, join with :) ---
const cacheKey = (...segments: string[]): string =>
  segments.map((s) => s.replaceAll("%", "%25").replaceAll(":", "%3A")).join(":");
const versionOf = (deps?: UpdateDeps): string => deps?.version ?? "development";
export const computeLastUpdateCacheKey = (appId: string, branch: string, runtimeVersion: string, platform: Platform, generation: string, deps?: UpdateDeps): string =>
  cacheKey("lastUpdate", versionOf(deps), appId, branch, runtimeVersion, platform, generation);
export const computeMetadataCacheKey = (appId: string, branch: string, runtimeVersion: string, updateId: string, deps?: UpdateDeps): string =>
  cacheKey("metadata", versionOf(deps), appId, branch, runtimeVersion, updateId);
export const computeManifestResponseCacheKey = (appId: string, branch: string, runtimeVersion: string, updateId: string, platform: Platform, deps?: UpdateDeps): string =>
  cacheKey("manifest-response", versionOf(deps), appId, branch, runtimeVersion, updateId, platform);
export const computeManifestAssetCacheKey = (appId: string, update: Update, assetPath: string, deps?: UpdateDeps): string =>
  cacheKey("asset", versionOf(deps), appId, update.branch, update.runtimeVersion, update.updateId, assetPath);

export async function getUpdateCheckStatus(update: Update, deps: UpdateDeps): Promise<Date | null> {
  try {
    const file = await deps.getFile(update, ".check");
    return file ? new Date(file.createdAt.getTime()) : null;
  } catch {
    return null; // Go returns the zero time on any error
  }
}

export async function verifyUploadedUpdate(update: Update, mapping: UpdateAssetMapping | null, deps: UpdateDeps): Promise<void> {
  const metadata = await getMetadata(update, deps);
  if (metadata.metadataJSON.fileMetadata.ios.bundle === "" && metadata.metadataJSON.fileMetadata.android.bundle === "") {
    throw new Error("missing bundle path in metadata");
  }
  await getExpoConfig(update, deps); // fail fast on malformed expoConfig.json
  if (mapping === null) return verifyFolderUploaded(update, metadata, deps);
  return verifyBlobsUploaded(update, mapping, deps);
}

async function verifyFolderUploaded(update: Update, metadata: UpdateMetadata, deps: UpdateDeps): Promise<void> {
  const files: string[] = [];
  for (const pm of [metadata.metadataJSON.fileMetadata.ios, metadata.metadataJSON.fileMetadata.android]) {
    if (pm.bundle === "") continue;
    files.push(pm.bundle, ...(pm.assets ?? []).map((a) => a.path));
  }
  for (const file of files) {
    let f: StoredFile | null;
    try { f = await deps.getFile(update, file); }
    catch (e) { throw new Error(`checking file ${file}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
    if (f === null) throw new Error(`missing file: ${file} in update`);
  }
}

const blobVerifyConcurrency = 16;
async function verifyBlobsUploaded(update: Update, mapping: UpdateAssetMapping, deps: UpdateDeps): Promise<void> {
  const seen = new Set<string>();
  const queue: ShapedAsset[] = [];
  for (const asset of [mapping.launchAsset, ...(mapping.assets ?? [])]) {
    if (seen.has(asset.hash)) continue;
    seen.add(asset.hash);
    queue.push(asset);
  }
  let firstError: Error | null = null;
  const worker = async (): Promise<void> => {
    while (!firstError) {
      const asset = queue.shift();
      if (!asset) return;
      let phase = "checking";
      try {
        if (await deps.blobExists(update.appId, asset.hash)) continue;
        phase = "storing";
        await deps.blobPromote(update, asset.hash);
      } catch (e) {
        if (isSentinel(e, errUploadMissing)) {
          firstError ??= new Error(`missing blob ${asset.hash} in update`);
        } else if (isSentinel(e, errBlobHashMismatch)) {
          firstError ??= new Error(`storing blob ${asset.hash}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        } else {
          firstError ??= sentinelWrap(errBlobVerificationUnavailable,
            `${errBlobVerificationUnavailable.message}: ${phase} blob ${asset.hash}: ${e instanceof Error ? e.message : String(e)}`, e);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(blobVerifyConcurrency, queue.length) }, worker));
  if (firstError) throw firstError;
}

export function areUpdatesIdentical(stored: UpdateAssetMapping | null, incoming: UpdateAssetMapping | null): boolean {
  if (!stored || !incoming) return false;
  if (stored.launchAsset.hash === "" || stored.launchAsset.hash !== incoming.launchAsset.hash) return false;
  const storedAssets = stored.assets ?? [];
  const incomingAssets = incoming.assets ?? [];
  if (storedAssets.length !== incomingAssets.length) return false;
  const counts = new Map<string, number>();
  for (const a of storedAssets) counts.set(a.hash, (counts.get(a.hash) ?? 0) + 1);
  for (const a of incomingAssets) {
    const n = counts.get(a.hash) ?? 0;
    if (n === 0) return false;
    counts.set(a.hash, n - 1);
  }
  const storedConfig = stored.configFiles ?? [];
  const incomingConfig = incoming.configFiles ?? [];
  if (storedConfig.length !== incomingConfig.length) return false;
  const byPath = new Map(storedConfig.map((f) => [f.path, f.hash]));
  return incomingConfig.every((f) => byPath.get(f.path) === f.hash);
}

// End index (exclusive) of the first JSON value, or -1 if none/invalid.
function firstJsonValueEnd(text: string): number {
  let i = 0;
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const value = (): boolean => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++; ws();
      if (text[i] === "}") { i++; return true; }
      for (;;) {
        if (!value()) return false; // key string
        ws(); if (text[i] !== ":") return false; i++;
        if (!value()) return false;
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return true; }
        return false;
      }
    }
    if (c === "[") {
      i++; ws();
      if (text[i] === "]") { i++; return true; }
      for (;;) {
        if (!value()) return false;
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return true; }
        return false;
      }
    }
    if (c === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === "\\") i += 2;
        else if (text[i] === '"') { i++; return true; }
        else i++;
      }
      return false;
    }
    const m = text.slice(i).match(/^(true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)/);
    if (!m) return false;
    i += m[0].length;
    return true;
  };
  return value() ? i : -1;
}

export async function getExpoConfig(update: Update, deps: UpdateDeps): Promise<RawJson> {
  let resp: StoredFile | null;
  try { resp = await deps.getFile(update, "expoConfig.json"); }
  catch (e) {
    throw sentinelWrap(errExpoConfigUnreadable,
      `${errExpoConfigUnreadable.message}: ${e instanceof Error ? e.message : String(e)}`, e);
  }
  if (resp === null) return "{}";
  const text = new TextDecoder().decode(resp.bytes);
  const end = firstJsonValueEnd(text);
  if (end === -1) {
    throw sentinelWrap(errInvalidExpoConfig, `${errInvalidExpoConfig.message}: invalid character in JSON`);
  }
  const document = text.slice(0, end);
  try { JSON.parse(document); }
  catch (e) { throw sentinelWrap(errInvalidExpoConfig, `${errInvalidExpoConfig.message}: ${e instanceof Error ? e.message : String(e)}`, e); }
  const trailing = text.slice(end).trim();
  if (trailing !== "") {
    if (firstJsonValueEnd(trailing) !== -1) {
      throw sentinelWrap(errInvalidExpoConfig, `${errInvalidExpoConfig.message}: trailing content after the JSON document`);
    }
    throw sentinelWrap(errInvalidExpoConfig, `${errInvalidExpoConfig.message}: invalid trailing content`);
  }
  return document;
}

function normalizeMetadata(parsed: unknown): MetadataObject {
  const obj = (parsed ?? {}) as Record<string, unknown>;
  const fm = (obj.fileMetadata ?? {}) as Record<string, unknown>;
  const pm = (v: unknown): PlatformMetadata => {
    const p = (v ?? {}) as Record<string, unknown>;
    return {
      bundle: typeof p.bundle === "string" ? p.bundle : "",
      assets: Array.isArray(p.assets)
        ? p.assets.map((a) => {
            const asset = (a ?? {}) as Record<string, unknown>;
            return { path: typeof asset.path === "string" ? asset.path : "", ext: typeof asset.ext === "string" ? asset.ext : "" };
          })
        : null,
    };
  };
  return {
    version: typeof obj.version === "number" ? obj.version : 0,
    bundler: typeof obj.bundler === "string" ? obj.bundler : "",
    fileMetadata: { android: pm(fm.android), ios: pm(fm.ios) },
  };
}

export async function getMetadata(update: Update, deps: UpdateDeps): Promise<UpdateMetadata> {
  const key = computeMetadataCacheKey(update.appId, update.branch, update.runtimeVersion, update.updateId, deps);
  const cached = deps.cacheGet(key) as UpdateMetadata | undefined;
  if (cached) return cached;
  const file = await deps.getFile(update, "metadata.json");
  if (file === null) {
    throw sentinelWrap(errUpdateMetadataMissing,
      `${errUpdateMetadataMissing.message} for update ${update.appId}/${update.branch}/${update.runtimeVersion}/${update.updateId}`);
  }
  let metadataJson: MetadataObject;
  try {
    metadataJson = normalizeMetadata(JSON.parse(new TextDecoder().decode(file.bytes)));
  } catch (e) {
    deps.log?.(`error decoding metadata json: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  }
  const stringified = encodeMetadataObject(metadataJson);
  const enc = new TextEncoder();
  const [id, fingerprint] = await Promise.all([
    createHash(enc.encode(`${stringified}::${update.updateId}::${update.branch}::${update.runtimeVersion}`), "sha256", "hex"),
    createHash(enc.encode(`${stringified}::${update.branch}::${update.runtimeVersion}`), "sha256", "hex"),
  ]);
  const metadata: UpdateMetadata = {
    metadataJSON: metadataJson,
    createdAt: file.createdAt.toISOString(),
    id, fingerprint,
  };
  deps.cacheSet(key, metadata, immutableCacheTTLSeconds);
  return metadata;
}

// --- URL building (Go url.Values.Encode: sorted keys, QueryEscape) ---
function queryEscape(s: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(s)) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) out += ch;
    else if (ch === " ") out += "+";
    else out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}
function buildUrl(baseUrl: string, query: Record<string, string>): string {
  let parsed: URL;
  try { parsed = new URL(baseUrl); }
  catch (e) { throw new Error(`invalid base URL: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
  parsed.search = Object.keys(query).sort()
    .map((k) => `${queryEscape(k)}=${queryEscape(query[k])}`).join("&");
  return parsed.toString();
}
export const buildFinalManifestAssetUrlURL = (
  baseUrl: string, assetFilePath: string, runtimeVersion: string,
  platform: Platform, branch: string, updateId: string,
): string => buildUrl(baseUrl, { asset: assetFilePath, runtimeVersion, platform, branch, updateId });
export const buildBlobAssetURL = (baseUrl: string, hash: string, fileExtension: string, platform: Platform): string =>
  buildUrl(baseUrl, { h: hash, ext: fileExtension.replace(/^\./, ""), platform });
export const getAssetEndpoint = (deps: UpdateDeps): string => deps.baseUrl + "/assets";

const defaultContentType = (ext: string, isLaunchAsset: boolean): string =>
  isLaunchAsset ? "application/javascript" : "application/octet-stream";

async function shapeManifestAsset(
  update: Update, asset: Asset, isLaunchAsset: boolean, platform: Platform, deps: UpdateDeps,
): Promise<ManifestAsset> {
  const key = computeManifestAssetCacheKey(update.appId, update, asset.path, deps);
  const cached = deps.cacheGet(key) as ManifestAsset | undefined;
  if (cached) return cached;
  const file = await deps.getFile(update, asset.path);
  if (file === null) throw new Error(`asset file not found: ${asset.path}`);
  const [sha, md5] = await Promise.all([
    createHash(file.bytes, "sha256", "base64"),
    createHash(file.bytes, "md5", "hex"),
  ]);
  const manifestAsset: ManifestAsset = {
    hash: getBase64URLEncoding(sha),
    key: md5,
    fileExtension: "." + (isLaunchAsset ? "bundle" : asset.ext),
    contentType: (deps.assetContentType ?? defaultContentType)(asset.ext, isLaunchAsset),
    url: buildFinalManifestAssetUrlURL(getAssetEndpoint(deps), asset.path, update.runtimeVersion, platform, update.branch, update.updateId),
  };
  deps.cacheSet(key, manifestAsset, immutableCacheTTLSeconds);
  return manifestAsset;
}

function manifestAssetsFromMapping(mapping: UpdateAssetMapping, platform: Platform, deps: UpdateDeps): [ManifestAsset[], ManifestAsset] {
  const toManifestAsset = (shaped: ShapedAsset): ManifestAsset => ({
    hash: shaped.hash, key: shaped.key, fileExtension: shaped.fileExtension,
    contentType: shaped.contentType,
    url: buildBlobAssetURL(getAssetEndpoint(deps), shaped.hash, shaped.fileExtension, platform),
  });
  return [(mapping.assets ?? []).map(toManifestAsset), toManifestAsset(mapping.launchAsset)];
}

async function manifestAssetsFromFolder(
  metadata: UpdateMetadata, update: Update, platform: Platform, deps: UpdateDeps,
): Promise<[ManifestAsset[], ManifestAsset]> {
  const pm = platform === "ios" ? metadata.metadataJSON.fileMetadata.ios
    : platform === "android" ? metadata.metadataJSON.fileMetadata.android : null;
  if (!pm || pm.bundle === "") {
    throw new Error(`platform ${platform} not supported by update ${update.appId}/${update.branch}/${update.runtimeVersion}/${update.updateId}`);
  }
  const assets = await Promise.all((pm.assets ?? []).map((a) => shapeManifestAsset(update, a, false, platform, deps)));
  const launchAsset = await shapeManifestAsset(update, { path: pm.bundle, ext: "" }, true, platform, deps);
  return [assets, launchAsset];
}

export async function composeUpdateManifest(
  metadata: UpdateMetadata, update: Update, storedMetadata: UpdateStoredMetadata,
  mapping: UpdateAssetMapping | null, platform: Platform, deps: UpdateDeps,
): Promise<UpdateManifest> {
  const expoConfig = await getExpoConfig(update, deps);
  const [assets, launchAsset] = mapping !== null
    ? manifestAssetsFromMapping(mapping, platform, deps)
    : await manifestAssetsFromFolder(metadata, update, platform, deps);
  return {
    id: storedMetadata.updateUUID,
    createdAt: metadata.createdAt,
    runtimeVersion: update.runtimeVersion,
    metadata: `{"branch":${goJsonString(update.branch)}}`,
    extra: { expoClient: expoConfig, branch: update.branch },
    assets,
    launchAsset,
  };
}

export const createRollbackDirective = (_update: Update, commitTime: string): RollbackDirective => ({
  type: "rollBackToEmbedded", parameters: { commitTime },
});
export const createNoUpdateAvailableDirective = (): NoUpdateAvailableDirective => ({ type: "noUpdateAvailable" });

export async function retrieveUpdateStoredMetadata(update: Update, deps: UpdateDeps): Promise<UpdateStoredMetadata | null> {
  const file = await deps.getFile(update, "update-metadata.json");
  if (file === null) return null;
  const parsed = JSON.parse(new TextDecoder().decode(file.bytes)) as Record<string, unknown>;
  return {
    platform: typeof parsed.platform === "string" ? parsed.platform : "",
    commitHash: typeof parsed.commitHash === "string" ? parsed.commitHash : "",
    updateUUID: typeof parsed.updateUUID === "string" ? parsed.updateUUID : "",
    ...(typeof parsed.message === "string" && parsed.message !== "" ? { message: parsed.message } : {}),
  };
}

export function generateUpdateTimestamp(platform: Platform, nowMs: number = Date.now()): bigint {
  const modifier = platform === "ios" ? 1n : platform === "android" ? 2n : 9n;
  return BigInt(Math.trunc(nowMs)) * 10n + modifier;
}
export const convertUpdateTimestampToString = (updateId: bigint): string => updateId.toString();
