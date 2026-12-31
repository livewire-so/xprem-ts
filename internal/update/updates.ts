// Port of internal/update/updates.go.

import { baseUrl } from "../../config/config.ts";
import { getCache, key as cacheKey } from "../cache/cache.ts";
import { createHash, getBase64UrlEncoding } from "../crypto/crypto.ts";
import {
  errBlobHashMismatch,
  errUploadMissing,
  invalidBaseUrlError,
} from "../bucket/upload.ts";
import {
  closeBucketFile,
  ErrGroup,
  readAllBytes,
  requireBlobStore,
  requireBucket,
  requireReader,
  requireUpdateStore,
} from "../bucket/bucket.ts";
import { errorf } from "../gostd/fmt.ts";
import {
  errJsonEOF,
  errJsonUnexpectedEOF,
  jsonEncodeStringMap,
  jsonQuote,
  JsonStreamDecoder,
  JsonSyntaxError,
} from "../gostd/encoding_json.ts";
import { parseUrl, queryEscape, urlString } from "../gostd/net_url.ts";
import { stringCompare, trimPrefix, utf8Bytes } from "../gostd/strings.ts";
import { formatRFC3339Nano, zeroTime } from "../gostd/time.ts";
import { errorsAs, errorsIs, PortError } from "../types/errors.ts";
import type { Clock } from "../types/clock.ts";
import { systemClock } from "../types/clock.ts";
import {
  Asset,
  ExtraManifestData,
  ManifestAsset,
  MetadataObject,
  NoUpdateAvailableDirective,
  platformAndroid,
  platformIos,
  RollbackDirective,
  RollbackDirectiveParameters,
  UpdateManifest,
  UpdateMetadata,
  UpdateStoredMetadata,
  type ConfigFile,
  type Platform,
  type ShapedAsset,
  type Update,
  type UpdateAssetMapping,
} from "../types/types.ts";
import {
  decodeManifestAsset,
  decodeUpdateMetadata,
  marshalManifestAsset,
  marshalMetadataObject,
  marshalUpdateMetadata,
  metadataObjectJsonFields,
  updateStoredMetadataJsonFields,
} from "../types/types.marshal.ts";
import { version } from "../version/version.ts";
import { assetContentType } from "./asset_content_type.ts";

export const errUpdateMetadataMissing = new PortError(
  "metadata.json missing from storage",
  { code: "ErrUpdateMetadataMissing" },
);

export async function getUpdateCheckStatus(
  ctx: AbortSignal,
  update: Update,
): Promise<bigint> {
  // Resolve the store before the error-swallowing try: Go returns
  // the zero time for a storage error or a missing .check, but a
  // bucket with no update store is a wiring failure and must throw,
  // not read as "never checked" (fail-open).
  const updateStore = requireUpdateStore(requireBucket());
  let file;
  try {
    file = await updateStore.getFile(ctx, update, ".check");
  } catch {
    return zeroTime;
  }
  if (file === null) {
    return zeroTime;
  }
  requireReader(file);
  await closeBucketFile(file);
  return file.createdAt;
}

// ImmutableCacheTTLSeconds bounds the entries whose keyed content never
// changes (a published update is immutable): the TTL only reclaims storage.
export const immutableCacheTTLSeconds = 7 * 24 * 3600;

export function computeLastUpdateCacheKey(
  appId: string,
  branch: string,
  runtimeVersion: string,
  platform: Platform,
  generation: string,
): string {
  return cacheKey("lastUpdate", version, appId, branch, runtimeVersion, platform, generation);
}

export function computeMetadataCacheKey(
  appId: string,
  branch: string,
  runtimeVersion: string,
  updateId: string,
): string {
  return cacheKey("metadata", version, appId, branch, runtimeVersion, updateId);
}

export function computeManifestResponseCacheKey(
  appId: string,
  branch: string,
  runtimeVersion: string,
  updateId: string,
  platform: Platform,
): string {
  return cacheKey(
    "manifest-response",
    version,
    appId,
    branch,
    runtimeVersion,
    updateId,
    platform,
  );
}

export function computeManifestAssetCacheKey(
  appId: string,
  update: Update,
  assetPath: string,
): string {
  return cacheKey(
    "asset",
    version,
    appId,
    update.branch,
    update.runtimeVersion,
    update.updateId,
    assetPath,
  );
}

// ErrInvalidExpoConfig marks an expoConfig.json whose *content* is invalid.
// Storage or read failures are deliberately NOT wrapped with this sentinel:
// the publish path treats them as transient instead of deleting the folder.
export const errInvalidExpoConfig = new PortError("invalid expoConfig.json", {
  code: "ErrInvalidExpoConfig",
});

// ErrExpoConfigUnreadable marks a transient storage/read failure while
// reading expoConfig.json: the folder must survive it so a re-publish can
// retry instead of silently losing the uploaded files.
export const errExpoConfigUnreadable = new PortError(
  "expoConfig.json could not be read",
  { code: "ErrExpoConfigUnreadable" },
);

// ErrBlobVerificationUnavailable marks a storage failure, not a bad upload: the
// folder must be kept so the CLI can retry.
export const errBlobVerificationUnavailable = new PortError(
  "blob verification is temporarily unavailable",
  { code: "ErrBlobVerificationUnavailable" },
);

// VerifyUploadedUpdate reports whether every file the update announces actually
// made it to storage, and stores the blobs it staged once they match their
// hash. mapping is nil for an update published before the files moved to cas/,
// whose assets are then looked for in the update folder.
export async function verifyUploadedUpdate(
  ctx: AbortSignal,
  update: Update,
  mapping: UpdateAssetMapping | null,
): Promise<void> {
  const metadata = await getMetadata(ctx, update);
  if (
    metadata.metadataJson.fileMetadata.ios.bundle === "" &&
    metadata.metadataJson.fileMetadata.android.bundle === ""
  ) {
    throw errorf("missing bundle path in metadata");
  }
  // Fail fast on a malformed expoConfig.json: a publish with one would
  // otherwise succeed and then 500 every device poll that follows.
  await getExpoConfig(ctx, update);
  if (mapping === null) {
    await verifyFolderUploaded(ctx, update, metadata);
    return;
  }
  await verifyBlobsUploaded(ctx, update, mapping);
}

export async function verifyFolderUploaded(
  ctx: AbortSignal,
  update: Update,
  metadata: UpdateMetadata,
): Promise<void> {
  const files: string[] = [];
  for (const platformMetadata of [
    metadata.metadataJson.fileMetadata.ios,
    metadata.metadataJson.fileMetadata.android,
  ]) {
    if (platformMetadata.bundle === "") {
      continue;
    }
    files.push(platformMetadata.bundle);
    for (const asset of platformMetadata.assets ?? []) {
      files.push(asset.path);
    }
  }
  const updateStore = requireUpdateStore(requireBucket());
  for (const file of files) {
    let f;
    try {
      f = await updateStore.getFile(ctx, update, file);
    } catch (err) {
      throw errorf("checking file %s: %w", file, err);
    }
    if (f === null) {
      throw errorf("missing file: %s in update", file);
    }
    requireReader(f);
    await closeBucketFile(f);
  }
}

export const blobVerifyConcurrency = 16;

export async function verifyBlobsUploaded(
  ctx: AbortSignal,
  update: Update,
  mapping: UpdateAssetMapping,
): Promise<void> {
  // A missing blob store throws here, before the group: optional
  // chaining inside would report every blob as absent/promoted
  // and verify an update nobody checked (fail-open).
  const blobStore = requireBlobStore(requireBucket());
  const group = new ErrGroup(ctx);
  group.setLimit(blobVerifyConcurrency);
  const seen = new Set<string>();
  for (const asset of [mapping.launchAsset, ...(mapping.assets ?? [])]) {
    if (seen.has(asset.hash)) {
      continue;
    }
    seen.add(asset.hash);
    await group.go(async (groupCtx) => {
      let exists: boolean;
      try {
        exists = await blobStore.exists(groupCtx, update.appId, asset.hash);
      } catch (err) {
        throw errorf(
          "%w: checking blob %s: %w",
          errBlobVerificationUnavailable,
          asset.hash,
          err,
        );
      }
      if (exists) {
        return;
      }
      try {
        await blobStore.promote(groupCtx, update, asset.hash);
      } catch (err) {
        if (errorsIs(err, errUploadMissing)) {
          throw errorf("missing blob %s in update", asset.hash);
        }
        if (errorsIs(err, errBlobHashMismatch)) {
          throw errorf("storing blob %s: %w", asset.hash, err);
        }
        throw errorf(
          "%w: storing blob %s: %w",
          errBlobVerificationUnavailable,
          asset.hash,
          err,
        );
      }
    });
  }
  await group.wait();
}

// AreUpdatesIdentical reports whether an incoming publish carries exactly the
// content the stored update already serves. Both mappings are per-platform, so
// no file has to be attributed to a platform here.
export function areUpdatesIdentical(
  stored: UpdateAssetMapping | null,
  incoming: UpdateAssetMapping | null,
): boolean {
  if (stored === null || incoming === null) {
    return false;
  }
  if (
    stored.launchAsset.hash === "" ||
    stored.launchAsset.hash !== incoming.launchAsset.hash
  ) {
    return false;
  }
  const storedAssets = stored.assets ?? [];
  const incomingAssets = incoming.assets ?? [];
  if (storedAssets.length !== incomingAssets.length) {
    return false;
  }
  // Counted, not a set: two assets can share a hash (identical content at two paths).
  const storedHashes = new Map<string, number>();
  for (const asset of storedAssets) {
    storedHashes.set(asset.hash, (storedHashes.get(asset.hash) ?? 0) + 1);
  }
  for (const asset of incomingAssets) {
    const count = storedHashes.get(asset.hash) ?? 0;
    if (count === 0) {
      return false;
    }
    storedHashes.set(asset.hash, count - 1);
  }
  return sameConfigFiles(stored.configFiles, incoming.configFiles);
}

export function sameConfigFiles(
  stored: ConfigFile[] | null,
  incoming: ConfigFile[] | null,
): boolean {
  const storedFiles = stored ?? [];
  const incomingFiles = incoming ?? [];
  if (storedFiles.length !== incomingFiles.length) {
    return false;
  }
  const storedByPath = new Map<string, string>();
  for (const file of storedFiles) {
    storedByPath.set(file.path, file.hash);
  }
  for (const file of incomingFiles) {
    const hash = storedByPath.get(file.path);
    if (hash === undefined || hash !== file.hash) {
      return false;
    }
  }
  return true;
}

export async function getExpoConfig(
  ctx: AbortSignal,
  update: Update,
): Promise<Uint8Array> {
  // Store resolution stays outside the unreadable-classifying try:
  // a missing store is wiring failure, not a transient read error,
  // and must not be answered with the empty-config fallback.
  const updateStore = requireUpdateStore(requireBucket());
  let resp;
  try {
    resp = await updateStore.getFile(ctx, update, "expoConfig.json");
  } catch (err) {
    throw errorf("%w: %w", errExpoConfigUnreadable, err);
  }
  if (resp === null) {
    // Return empty JSON if the file is not found
    return utf8Bytes("{}");
  }
  const reader = requireReader(resp);
  let bytes: Uint8Array;
  try {
    bytes = await readAllBytes(reader);
  } catch (err) {
    throw classifyExpoConfigError(err);
  } finally {
    await closeBucketFile(resp);
  }
  const decoder = new JsonStreamDecoder(bytes);
  let expoConfig: Uint8Array;
  try {
    expoConfig = decoder.decode((d) => d.readRaw(null));
  } catch (err) {
    throw classifyExpoConfigError(err);
  }
  // Reject anything after the first JSON value: the publish flow writes a
  // single document, and trailing data would otherwise be served as-is.
  try {
    decoder.decode((d) => d.readRaw(null));
  } catch (err) {
    if (errorsIs(err, errJsonEOF)) {
      return expoConfig;
    }
    throw classifyExpoConfigError(err);
  }
  throw errorf("%w: trailing content after the JSON document", errInvalidExpoConfig);
}

// classifyExpoConfigError tells a decode failure of expoConfig.json apart:
// json.Decoder returns *json.SyntaxError for malformed content and passes
// reader failures through untouched, so only the former is invalid content;
// anything else (including an empty file) is treated as unreadable. An
// empty file is EOF on the first decode, which Go classifies invalid.
export function classifyExpoConfigError(err: unknown): PortError {
  if (
    errorsIs(err, errJsonEOF) ||
    errorsIs(err, errJsonUnexpectedEOF) ||
    errorsAs(err, JsonSyntaxError) !== null
  ) {
    return errorf("%w: %w", errInvalidExpoConfig, err);
  }
  return errorf("%w: %w", errExpoConfigUnreadable, err);
}

// formatCreatedAtMillis is time.Time.Format("2006-01-02T15:04:05.000Z")
// in UTC: always exactly three fractional digits, truncated.
function formatCreatedAtMillis(unixNanos: bigint): string {
  const nano = formatRFC3339Nano(unixNanos);
  const dot = nano.indexOf(".");
  if (dot === -1) {
    return nano.slice(0, -1) + ".000Z";
  }
  const fraction = nano.slice(dot + 1, -1);
  return nano.slice(0, dot) + "." + (fraction + "000").slice(0, 3) + "Z";
}

// resolveCacheOrNull is cache.GetCache() with its failure contained:
// Go's GetCache cannot fail on the manifest path (construction
// panics only on sentinel misconfiguration, and Get/Set errors are
// discarded by GetJSON/SetJSON), while the TS getCache rejects on
// first construction failure or a pre-init call. The cache is an
// optimization over storage, never the source of truth, so a cache
// failure degrades to a storage read instead of killing the
// manifest. Divergence: a sentinel misconfiguration Go panics on
// at boot degrades here until the cache seam surfaces it at init.
async function resolveCacheOrNull(): Promise<
  Awaited<ReturnType<typeof getCache>>
> {
  try {
    return await getCache();
  } catch {
    return null;
  }
}

export async function getMetadata(
  ctx: AbortSignal,
  update: Update,
): Promise<UpdateMetadata> {
  const metadataCacheKey = computeMetadataCacheKey(
    update.appId,
    update.branch,
    update.runtimeVersion,
    update.updateId,
  );
  const metadataCache = await resolveCacheOrNull();
  if (metadataCache !== null) {
    const cached = await cacheGetJson(
      metadataCache,
      metadataCacheKey,
      decodeUpdateMetadata,
    );
    if (cached !== null) {
      return cached;
    }
  }
  const updateStore = requireUpdateStore(requireBucket());
  const file = await updateStore.getFile(ctx, update, "metadata.json");
  if (file === null) {
    throw errorf(
      "%w for update %s/%s/%s/%s",
      errUpdateMetadataMissing,
      update.appId,
      update.branch,
      update.runtimeVersion,
      update.updateId,
    );
  }
  const createdAt = file.createdAt;
  const reader = requireReader(file);
  let metadataJson;
  try {
    const bytes = await readAllBytes(reader);
    // Go json.NewDecoder(file.Reader).Decode(&metadataJson) reads
    // ONE value and ignores whatever follows it: trailing garbage
    // or a second document is not an error, and an empty (or
    // whitespace-only) file is io.EOF ("EOF"), not Unmarshal's
    // "unexpected end of JSON input". The generated byte decoder
    // is Unmarshal-shaped, so the stream decoder drives the same
    // generated field table instead.
    metadataJson = new JsonStreamDecoder(bytes).decode((d) =>
      d.readStruct(
        new MetadataObject(),
        "MetadataObject",
        "types.MetadataObject",
        metadataObjectJsonFields,
      ),
    );
  } catch (err) {
    console.log(
      "error decoding metadata json:",
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  } finally {
    await closeBucketFile(file);
  }

  const stringifiedMetadata = marshalMetadataObject(metadataJson);
  const hashInput = `${stringifiedMetadata}::${update.updateId}::${update.branch}::${update.runtimeVersion}`;
  const id = createHash(utf8Bytes(hashInput), "sha256", "hex");
  const fingerPrintHash = `${stringifiedMetadata}::${update.branch}::${update.runtimeVersion}`;
  const fingerprint = createHash(utf8Bytes(fingerPrintHash), "sha256", "hex");
  const metadata = new UpdateMetadata({
    metadataJson,
    createdAt: formatCreatedAtMillis(createdAt),
    id,
    fingerprint,
  });
  if (metadataCache !== null) {
    await cacheSetJson(
      metadataCache,
      metadataCacheKey,
      metadata,
      immutableCacheTTLSeconds,
      marshalUpdateMetadata,
    );
  }
  return metadata;
}

// cacheGetJson/cacheSetJson are cache.GetJSON/SetJSON over the
// generated byte decoder/marshal pair: a miss or an entry that no
// longer decodes is a miss, a marshal failure stores nothing, and
// the Set error is discarded, as Go does.
//
// Divergence (recorded): cacheSetJson is awaited, matching Go's
// blocking SetJSON ordering (the entry is stored before the caller
// returns), but the TS cache seam carries no timeout of its own --
// Go's Redis client bounds the wait with dial/read timeouts, while
// a never-resolving TS set would hang the manifest path. Bounding
// the wait belongs to the cache seam at integration; until then
// the await is deliberate, since fire-and-forget would silently
// lose the write-then-read consistency Go callers observe.
async function cacheGetJson<T>(
  cache: NonNullable<Awaited<ReturnType<typeof getCache>>>,
  key: string,
  decode: (bytes: Uint8Array) => T,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await cache.get(key);
  } catch {
    return null;
  }
  if (raw === "") {
    return null;
  }
  try {
    return decode(utf8Bytes(raw));
  } catch {
    return null;
  }
}

async function cacheSetJson<T>(
  cache: NonNullable<Awaited<ReturnType<typeof getCache>>>,
  key: string,
  value: T,
  ttlSeconds: number,
  marshal: (value: T) => string,
): Promise<void> {
  let payload: string;
  try {
    payload = marshal(value);
  } catch {
    return;
  }
  try {
    await cache.set(key, payload, ttlSeconds);
  } catch {
    // Go discards the Set error.
  }
}

// encodeUrlValues is url.Values.Encode: keys sorted, QueryEscape on
// key and value, joined with &.
function encodeUrlValues(entries: Array<[string, string]>): string {
  const sorted = [...entries].sort((a, b) => stringCompare(a[0], b[0]));
  return sorted
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
}

export function buildFinalManifestAssetUrlUrl(
  baseUrlValue: string,
  assetFilePath: string,
  runtimeVersion: string,
  platform: Platform,
  branch: string,
  updateId: string,
): string {
  let parsedUrl;
  try {
    parsedUrl = parseUrl(baseUrlValue);
  } catch (err) {
    throw invalidBaseUrlError(baseUrlValue, err);
  }
  const query: Array<[string, string]> = [
    ["asset", assetFilePath],
    ["runtimeVersion", runtimeVersion],
    ["platform", platform],
    ["branch", branch],
    // Pins the asset to the exact update the manifest came from, so rollout
    // clients on a non-latest update fetch from the right folder (control-plane
    // asset resolution validates and honors it; stateless mode ignores it).
    ["updateId", updateId],
  ];
  parsedUrl.rawQuery = encodeUrlValues(query);
  // Go assigns only RawQuery; ForceQuery and Fragment survive.
  return urlString(parsedUrl);
}

// BuildBlobAssetURL addresses an asset by its content, for updates whose files
// live in cas/ and have no path any more. ext carries "bundle" for the launch
// asset, the same convention shapeAsset uses, so the serving side can rebuild
// the content type from the one mime table.
export function buildBlobAssetUrl(
  baseUrlValue: string,
  hash: string,
  fileExtension: string,
  platform: Platform,
): string {
  let parsedUrl;
  try {
    parsedUrl = parseUrl(baseUrlValue);
  } catch (err) {
    throw invalidBaseUrlError(baseUrlValue, err);
  }
  const query: Array<[string, string]> = [
    ["h", hash],
    ["ext", trimPrefix(fileExtension, ".")],
    ["platform", platform],
  ];
  parsedUrl.rawQuery = encodeUrlValues(query);
  // Go assigns only RawQuery; ForceQuery and Fragment survive.
  return urlString(parsedUrl);
}

export function getAssetEndpoint(): string {
  return baseUrl() + "/assets";
}

export async function shapeManifestAsset(
  ctx: AbortSignal,
  update: Update,
  asset: Asset,
  isLaunchAsset: boolean,
  platform: Platform,
): Promise<ManifestAsset> {
  const cacheKeyValue = computeManifestAssetCacheKey(update.appId, update, asset.path);
  const assetCache = await resolveCacheOrNull();
  if (assetCache !== null) {
    const cached = await cacheGetJson(assetCache, cacheKeyValue, decodeManifestAsset);
    if (cached !== null) {
      return cached;
    }
  }
  const updateStore = requireUpdateStore(requireBucket());
  const assetFilePath = asset.path;
  const assetFile = await updateStore.getFile(ctx, update, asset.path);
  if (assetFile === null) {
    throw errorf("asset file not found: %s", asset.path);
  }

  const reader = requireReader(assetFile);
  let byteAsset: Uint8Array;
  try {
    byteAsset = await readAllBytes(reader);
  } finally {
    await closeBucketFile(assetFile);
  }
  const assetHash = createHash(byteAsset, "sha256", "base64");
  const urlEncodedHash = getBase64UrlEncoding(assetHash);
  const key = createHash(byteAsset, "md5", "hex");

  let keyExtensionSuffix = asset.ext;
  if (isLaunchAsset) {
    keyExtensionSuffix = "bundle";
  }
  keyExtensionSuffix = "." + keyExtensionSuffix;
  const contentType = assetContentType(asset.ext, isLaunchAsset);
  const finalUrl = buildFinalManifestAssetUrlUrl(
    getAssetEndpoint(),
    assetFilePath,
    update.runtimeVersion,
    platform,
    update.branch,
    update.updateId,
  );
  const manifestAsset = new ManifestAsset({
    hash: urlEncodedHash,
    key,
    fileExtension: keyExtensionSuffix,
    contentType,
    url: finalUrl,
  });
  if (assetCache !== null) {
    await cacheSetJson(
      assetCache,
      cacheKeyValue,
      manifestAsset,
      immutableCacheTTLSeconds,
      marshalManifestAsset,
    );
  }
  return manifestAsset;
}

export function computeManifestMetadata(update: Update): Uint8Array {
  try {
    return utf8Bytes(
      jsonEncodeStringMap([["branch", jsonQuote(update.branch)]]),
    );
  } catch {
    return utf8Bytes("{}");
  }
}

// manifestAssets shapes the platform's assets and launch asset, from the stored
// mapping when the update has one, and by reading the update folder when it does
// not.
export async function manifestAssets(
  ctx: AbortSignal,
  metadata: UpdateMetadata,
  update: Update,
  mapping: UpdateAssetMapping | null,
  platform: Platform,
): Promise<[ManifestAsset[], ManifestAsset]> {
  if (mapping !== null) {
    return manifestAssetsFromMapping(mapping, platform);
  }
  return manifestAssetsFromFolder(ctx, metadata, update, platform);
}

// manifestAssetsFromMapping needs no storage at all: the publish stored every
// field the manifest carries, so only the URL is built here.
export function manifestAssetsFromMapping(
  mapping: UpdateAssetMapping,
  platform: Platform,
): [ManifestAsset[], ManifestAsset] {
  const toManifestAsset = (shaped: ShapedAsset): ManifestAsset => {
    const assetUrl = buildBlobAssetUrl(
      getAssetEndpoint(),
      shaped.hash,
      shaped.fileExtension,
      platform,
    );
    return new ManifestAsset({
      hash: shaped.hash,
      key: shaped.key,
      fileExtension: shaped.fileExtension,
      contentType: shaped.contentType,
      url: assetUrl,
    });
  };
  const launchAsset = toManifestAsset(mapping.launchAsset);
  const assets = (mapping.assets ?? []).map((shaped: ShapedAsset) => toManifestAsset(shaped));
  return [assets, launchAsset];
}

// manifestAssetsFromFolder reads and hashes every file of the update, which is
// the only way to shape an update published before the mapping existed.
export async function manifestAssetsFromFolder(
  ctx: AbortSignal,
  metadata: UpdateMetadata,
  update: Update,
  platform: Platform,
): Promise<[ManifestAsset[], ManifestAsset]> {
  let platformSpecificMetadata;
  try {
    platformSpecificMetadata =
      metadata.metadataJson.fileMetadata.platformMetadata(platform);
  } catch {
    throw errorf(
      "platform %s not supported by update %s/%s/%s/%s",
      platform,
      update.appId,
      update.branch,
      update.runtimeVersion,
      update.updateId,
    );
  }
  if (platformSpecificMetadata.bundle === "") {
    throw errorf(
      "platform %s not supported by update %s/%s/%s/%s",
      platform,
      update.appId,
      update.branch,
      update.runtimeVersion,
      update.updateId,
    );
  }
  const platformAssets = platformSpecificMetadata.assets ?? [];
  const assets = new Array<ManifestAsset>(platformAssets.length);
  // Go's WaitGroup + buffered error channel: every goroutine runs,
  // the first error by completion is the one returned.
  let firstError: unknown = null;
  let hasError = false;
  await Promise.all(
    platformAssets.map(async (asset: Asset, index: number) => {
      try {
        assets[index] = await shapeManifestAsset(ctx, update, asset, false, platform);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }),
  );
  if (hasError) {
    throw firstError;
  }
  const launchAsset = await shapeManifestAsset(
    ctx,
    update,
    new Asset({ path: platformSpecificMetadata.bundle }),
    true,
    platform,
  );
  return [assets, launchAsset];
}

// ComposeUpdateManifest builds the manifest an update serves. Pure: caching is
// the caller's business (the services manifest-response cache). mapping is nil
// for an update published before the files moved to cas/: its assets are then
// shaped by reading them back out of the update folder, as they always were.
export async function composeUpdateManifest(
  ctx: AbortSignal,
  metadata: UpdateMetadata,
  update: Update,
  storedMetadata: UpdateStoredMetadata,
  mapping: UpdateAssetMapping | null,
  platform: Platform,
): Promise<UpdateManifest> {
  const expoConfig = await getExpoConfig(ctx, update);
  const [assets, launchAsset] = await manifestAssets(
    ctx,
    metadata,
    update,
    mapping,
    platform,
  );

  return new UpdateManifest({
    id: storedMetadata.updateUUID,
    createdAt: metadata.createdAt,
    runTimeVersion: update.runtimeVersion,
    metadata: computeManifestMetadata(update),
    extra: new ExtraManifestData({
      expoClient: expoConfig,
      branch: update.branch,
    }),
    assets,
    launchAsset,
  });
}

export function createRollbackDirective(
  update: Update,
  commitTime: string,
): RollbackDirective {
  void update;
  return new RollbackDirective({
    type: "rollBackToEmbedded",
    parameters: new RollbackDirectiveParameters({ commitTime }),
  });
}

export function createNoUpdateAvailableDirective(): NoUpdateAvailableDirective {
  return new NoUpdateAvailableDirective({ type: "noUpdateAvailable" });
}

export async function retrieveUpdateStoredMetadata(
  ctx: AbortSignal,
  update: Update,
): Promise<UpdateStoredMetadata | null> {
  const updateStore = requireUpdateStore(requireBucket());
  const file = await updateStore.getFile(ctx, update, "update-metadata.json");
  if (file === null) {
    return null;
  }
  const reader = requireReader(file);
  try {
    const bytes = await readAllBytes(reader);
    // Go json.Decoder semantics, as in getMetadata: one value,
    // trailing content ignored, empty file is "EOF".
    return new JsonStreamDecoder(bytes).decode((d) =>
      d.readStruct(
        new UpdateStoredMetadata(),
        "UpdateStoredMetadata",
        "types.UpdateStoredMetadata",
        updateStoredMetadataJsonFields,
      ),
    );
  } finally {
    await closeBucketFile(file);
  }
}

// Originally, this function returned a raw millisecond timestamp without parameters.
// When deployment clients (like the Expo CLI) send concurrent, parallel requests for
// both iOS and Android simultaneously, they arrive at the server in the same millisecond.
//
//   - In No-DB (Stateless) Mode: Outbound HTTP network hops to external Expo verification
//     APIs introduce variable internet delays. This naturally staggered the execution
//     threads across distinct millisecond clock ticks, hiding duplicate-ID risks.
//
//   - In DB Mode: Because operations complete in microseconds, both the iOS and Android
//     execution threads regularly reach this generation line within the exact same 1ms window.
//
// To prevent concurrent platform requests from generating identical IDs and triggering
// unique-key/constraint conflicts in relational stores, we append a deterministic
// platform identifier digit (+1 for iOS, +2 for Android) to the end of the timestamp,
// mathematically decoupling their identities under any hardware concurrency schedule.
export function generateUpdateTimestamp(
  platform: Platform,
  clock: Clock = systemClock,
): bigint {
  const milli = clock.nowWallNs() / 1_000_000n;
  let platformModifier = 0n;
  switch (platform) {
    case platformIos:
      platformModifier = 1n;
      break;
    case platformAndroid:
      platformModifier = 2n;
      break;
    default:
      platformModifier = 9n;
      break;
  }
  return BigInt.asIntN(64, milli * 10n + platformModifier);
}

export function convertUpdateTimestampToString(updateId: bigint): string {
  return updateId.toString();
}
