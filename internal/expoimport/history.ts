// Port of internal/expoimport/history.go. Service methods become
// standalone functions taking the service first (see oauth/authorize).
//
// Pending seams: services.ForgetLastUpdate is reproduced locally over
// the cache package; it moves to internal/services at integration.

import { configLogger, isDbMode } from "../../config/config.ts";
import { ErrGroup } from "../bucket/bucket.ts";
import { validateBlobHash } from "../bucket/keys.ts";
import { getCache, key as cacheKey } from "../cache/cache.ts";
import { createHash, getBase64UrlEncoding } from "../crypto/crypto.ts";
import {
  computeGetBranchesCacheKey,
  computeGetChannelsCacheKey,
  computeGetRuntimeVersionsCacheKey,
} from "../dashboard/dashboard.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { jsonEncodeAny, jsonField, jsonQuote, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { toLower, trimLeft, trimPrefix, trimRight, trimSpace, utf8Bytes } from "../gostd/strings.ts";
import { parseRFC3339Nano } from "../gostd/time.ts";
import {
  addWorker,
  errAlreadyRunning,
  jobsCancel,
  jobsEnqueue,
  jobsGet,
  jobsLatestByArg,
  type InsertOpts,
  type Job,
  type JobRow,
  type Workers,
} from "../jobs/client.ts";
import { cancelRequested, lastError, uiState } from "../jobs/status.ts";
import { newTracker, outputOf, type Tracker } from "../jobs/tracker.ts";
import type {
  HistoryAsset,
  HistoryManifest,
  HistoryUpdate,
  ServedManifest,
} from "../providers/expo/history.ts";
import { HistoryUpdate as HistoryUpdateClass } from "../providers/expo/history.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import { newUuidString } from "../repository/pgtypes.ts";
import { ImportUpdateParams } from "../repository/update_postgres.ts";
import {
  Asset,
  FileMetadata,
  MetadataObject,
  PlatformMetadata,
  ShapedAsset,
  Update,
  UpdateAssetMapping,
  UpdateStoredMetadata,
  normalUpdate,
  platformAndroid,
  platformIos,
  rollback,
  type Auth,
  type Platform,
} from "../types/types.ts";
import {
  marshalMetadataObject,
  marshalUpdateStoredMetadata,
} from "../types/types.marshal.ts";
import { computeLastUpdateCacheKey } from "../update/updates.ts";
import { parseUuid } from "../update/failed_ids.ts";
import * as validation from "../validation/validation.ts";
import { errorsAs, PortError } from "../types/errors.ts";
import { contextError } from "../database/database.ts";
import { requireExpoAuth, validationMessage, type Service } from "./service.ts";

export const errHistoryImportAlreadyRunning = new PortError(
  "an update history import is already running for this app",
  { code: "ErrHistoryImportAlreadyRunning" },
);

export const errHistoryJobNotFound = new PortError(
  "this history import job does not exist",
  { code: "ErrHistoryJobNotFound" },
);

export const maxHistoryImportGroups = 50;

export const expoHistoryJobKind = "expo-history-import";

// The update groups are snapshotted at enqueue time so a retry never needs
// the Expo token, which is not stored.
export class ExpoHistoryArgs {
  appId = "";
  total = 0;
  // A null inner group is Go's nil slice (groups: [null]).
  groups: Array<HistoryUpdate[] | null> | null = null;

  constructor(init?: Partial<ExpoHistoryArgs>) {
    Object.assign(this, init);
  }

  kind(): string {
    return expoHistoryJobKind;
  }

  insertOpts(): InsertOpts {
    return {
      maxAttempts: 5,
      uniqueOpts: {
        byArgs: true,
        // The default state list also blocks a new job while a finished
        // one is retained; this list only blocks while one is live.
        byState: ["available", "pending", "running", "retryable", "scheduled"],
      },
    };
  }

  uniqueArgKeys(): string[] {
    return ["appId"];
  }

  // encodeArgs is Go's json.Marshal of expoHistoryArgs; HistoryUpdate
  // has no json tags in Go, so its fields marshal PascalCase. Keeping
  // that spelling lets a Go worker run a TS-enqueued job and vice versa.
  encodeArgs(): string {
    const groups =
      this.groups === null
        ? "null"
        : "[" +
          this.groups
            .map((group) =>
              group === null
                ? "null"
                : "[" + group.map(encodeHistoryUpdate).join(",") + "]",
            )
            .join(",") +
          "]";
    return (
      `{"appId":${jsonQuote(this.appId)},"total":${this.total},` +
      `"groups":${groups}}`
    );
  }
}

function encodeHistoryUpdate(update: HistoryUpdate): string {
  return (
    `{"Id":${jsonQuote(update.id)},"Group":${jsonQuote(update.group)},` +
    `"BranchName":${jsonQuote(update.branchName)},` +
    `"RuntimeVersion":${jsonQuote(update.runtimeVersion)},` +
    `"Platform":${jsonQuote(update.platform)},` +
    `"Message":${jsonQuote(update.message)},` +
    `"GitCommitHash":${jsonQuote(update.gitCommitHash)},` +
    `"CreatedAt":${jsonQuote(update.createdAt)},` +
    `"IsRollBack":${update.isRollBack},"CodeSigned":${update.codeSigned},` +
    `"ManifestPermalink":${jsonQuote(update.manifestPermalink)}}`
  );
}

// decodeExpoHistoryArgs is Go's json.Unmarshal into expoHistoryArgs:
// case-insensitive field fallback, unknown fields ignored, wrong
// types throw.
export function decodeExpoHistoryArgs(
  record: Record<string, unknown>,
  // partial, when given, is filled field by field as decoding
  // proceeds, so a caller reading status keeps the fields Go's
  // json.Unmarshal had already set before it hit the error.
  partial?: ExpoHistoryArgs,
): ExpoHistoryArgs {
  const args = partial ?? new ExpoHistoryArgs();
  // Go decodes in JSON key order and stops at the first type error,
  // leaving earlier fields set; mirror that order.
  for (const key of Object.keys(record)) {
    const folded = key.toLowerCase();
    const value = record[key];
    if (folded === "appid") {
      if (typeof value === "string") args.appId = value;
      else if (value !== null) {
        throw new PortError("json: cannot unmarshal into expoHistoryArgs.appId");
      }
    } else if (folded === "total") {
      if (typeof value === "number" && Number.isInteger(value)) {
        args.total = value;
      } else if (value !== null) {
        // A fractional total (1.5) is a Go int unmarshal error, not
        // a truncation.
        throw new PortError("json: cannot unmarshal into expoHistoryArgs.total");
      }
    } else if (folded === "groups") {
      if (Array.isArray(value)) {
        args.groups = value.map((group) => {
          if (group === null) return null;
          if (!Array.isArray(group)) {
            throw new PortError(
              "json: cannot unmarshal into expoHistoryArgs.groups",
            );
          }
          return group.map(decodeHistoryUpdate);
        });
      } else if (value !== null) {
        throw new PortError("json: cannot unmarshal into expoHistoryArgs.groups");
      } else {
        args.groups = null;
      }
    }
  }
  return args;
}

function decodeHistoryUpdate(value: unknown): HistoryUpdate {
  // A null element decodes to the zero struct in Go.
  if (value === null) return new HistoryUpdateClass();
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PortError("json: cannot unmarshal into expo.HistoryUpdate");
  }
  const record = value as Record<string, unknown>;
  const stringField = (tag: string): string => {
    const field = jsonField(record, tag);
    if (typeof field === "string") return field;
    if (field === undefined || field === null) return "";
    throw new PortError(`json: cannot unmarshal into expo.HistoryUpdate.${tag}`);
  };
  const boolField = (tag: string): boolean => {
    const field = jsonField(record, tag);
    if (typeof field === "boolean") return field;
    if (field === undefined || field === null) return false;
    throw new PortError(`json: cannot unmarshal into expo.HistoryUpdate.${tag}`);
  };
  return new HistoryUpdateClass({
    id: stringField("Id"),
    group: stringField("Group"),
    branchName: stringField("BranchName"),
    runtimeVersion: stringField("RuntimeVersion"),
    platform: stringField("Platform"),
    message: stringField("Message"),
    gitCommitHash: stringField("GitCommitHash"),
    createdAt: stringField("CreatedAt"),
    isRollBack: boolField("IsRollBack"),
    codeSigned: boolField("CodeSigned"),
    manifestPermalink: stringField("ManifestPermalink"),
  });
}

export class ExpoHistoryWorker {
  readonly service: Service;

  constructor(service: Service) {
    this.service = service;
  }

  timeout(_job: Job<ExpoHistoryArgs>): bigint {
    return 3_600_000_000_000n;
  }

  async work(ctx: AbortSignal, job: Job<ExpoHistoryArgs>): Promise<void> {
    await copyHistory(
      this.service,
      ctx,
      job.args.appId,
      newTracker(job.id),
      (job.args.groups ?? []).map((group) => group ?? []),
    );
  }
}

export function registerWorker(workers: Workers, service: Service): void {
  const worker = new ExpoHistoryWorker(service);
  addWorker(workers, {
    kind: expoHistoryJobKind,
    decodeArgs: (encodedArgs) =>
      decodeExpoHistoryArgs(
        jsonUnmarshal(encodedArgs) as Record<string, unknown>,
      ),
    timeout: (job) => worker.timeout(job),
    work: (ctx, job) => worker.work(ctx, job),
  });
}

export class HistoryJobStatus {
  state = "";
  total = 0;
  processed = 0;
  imported = 0;
  skipped: string[] | null = null;
  error = "";
  cancelRequested = false;

  constructor(init?: Partial<HistoryJobStatus>) {
    Object.assign(this, init);
  }
}

export function marshalHistoryJobStatus(status: HistoryJobStatus): string {
  const parts = [
    `"state":${jsonQuote(status.state)}`,
    `"total":${status.total}`,
    `"processed":${status.processed}`,
    `"imported":${status.imported}`,
  ];
  if (status.skipped !== null && status.skipped.length > 0) {
    parts.push(`"skipped":${jsonEncodeAny(status.skipped)}`);
  }
  if (status.error !== "") {
    parts.push(`"error":${jsonQuote(status.error)}`);
  }
  parts.push(`"cancelRequested":${status.cancelRequested}`);
  return "{" + parts.join(",") + "}";
}

export function historyJobStatus(job: JobRow): HistoryJobStatus {
  // Partial fill is kept: a total decoded before a later field's
  // type error still reports, as Go's struct would.
  const partial = new ExpoHistoryArgs();
  try {
    decodeExpoHistoryArgs(
      jsonUnmarshal(job.encodedArgs) as Record<string, unknown>,
      partial,
    );
  } catch {
    // Keep whatever decoded before the error.
  }
  const total = partial.total;
  const output = outputOf(job);
  return new HistoryJobStatus({
    state: uiState(job),
    total,
    processed: output.processed,
    imported: output.succeeded,
    skipped: output.warnings,
    error: lastError(job),
    cancelRequested: cancelRequested(job),
  });
}

export async function startHistoryImport(
  service: Service,
  ctx: AbortSignal,
  auth: Auth,
  expoAppId: string,
  limit: number,
): Promise<string> {
  if (!isDbMode()) {
    throw errNotSupportedInStatelessMode;
  }
  requireExpoAuth(auth);
  const parsedId = parseUuid(trimSpace(expoAppId));
  if (parsedId === null) {
    throw validation.errorf(
      "expoAppId",
      "must be the Expo project UUID (app.json, extra.eas.projectId)",
    );
  }
  if (limit < 1 || limit > maxHistoryImportGroups) {
    throw validation.errorf(
      "limit",
      "must be between 1 and %d",
      maxHistoryImportGroups,
    );
  }
  const appId = parsedId;
  try {
    await service.apps.getAppById(ctx, appId);
  } catch {
    throw validation.errorf(
      "expoAppId",
      "this app is not imported yet, import it first",
    );
  }

  const groups = await service.fetchUpdateGroups(ctx, auth, appId, limit);
  let total = 0;
  for (const group of groups ?? []) total += group.length;

  try {
    return await jobsEnqueue(
      service.jobs,
      ctx,
      new ExpoHistoryArgs({ appId, total, groups }),
    );
  } catch (err) {
    if (err === errAlreadyRunning) {
      throw errHistoryImportAlreadyRunning;
    }
    throw err;
  }
}

export async function getAppHistoryJob(
  service: Service,
  ctx: AbortSignal,
  appId: string,
): Promise<{ jobId: string; status: HistoryJobStatus | null; found: boolean }> {
  const parsed = parseUuid(trimSpace(appId));
  if (parsed === null) {
    return { jobId: "", status: null, found: false };
  }
  let job: JobRow | null;
  try {
    job = await jobsLatestByArg(service.jobs, ctx, expoHistoryJobKind, "appId", parsed);
  } catch {
    return { jobId: "", status: null, found: false };
  }
  if (job === null) return { jobId: "", status: null, found: false };
  return { jobId: job.id.toString(), status: historyJobStatus(job), found: true };
}

export async function getHistoryJobStatus(
  service: Service,
  ctx: AbortSignal,
  jobId: string,
): Promise<{ status: HistoryJobStatus | null; found: boolean }> {
  let job: JobRow | null;
  try {
    job = await jobsGet(service.jobs, ctx, jobId);
  } catch {
    return { status: null, found: false };
  }
  if (job === null) return { status: null, found: false };
  return { status: historyJobStatus(job), found: true };
}

// The cancel lands once the update being copied is finished; canceling an
// already finished job is a no-op.
export async function cancelHistoryJob(
  service: Service,
  ctx: AbortSignal,
  jobId: string,
): Promise<void> {
  const found = await jobsCancel(service.jobs, ctx, jobId);
  if (!found) {
    throw errHistoryJobNotFound;
  }
}

interface BranchRuntime {
  branch: string;
  runtime: string;
}

// copyHistory copies the oldest fetched group first, so a stopped job leaves
// a consistent prefix of history.
export async function copyHistory(
  service: Service,
  ctx: AbortSignal,
  appId: string,
  tracker: Tracker,
  groups: HistoryUpdate[][],
): Promise<void> {
  const touched = new Map<string, BranchRuntime>();
  try {
    for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex--) {
      for (const historyUpdate of groups[groupIndex]) {
        let skipReason = "";
        let importError: unknown = null;
        try {
          skipReason = await importHistoryUpdate(
            service,
            ctx,
            appId,
            historyUpdate,
            touched,
          );
        } catch (err) {
          importError = err;
        }
        // A canceled context outranks whatever the update reported.
        if (ctx.aborted) {
          throw contextError(ctx);
        }
        if (importError !== null) {
          throw errorf(
            "failed while importing update %s: %w",
            historyUpdate.id,
            importError,
          );
        }
        if (skipReason !== "") {
          await tracker.skip(
            ctx,
            sprintf(
              "update %s (%s): %s",
              historyUpdate.id,
              historyUpdate.platform,
              skipReason,
            ),
          );
        } else {
          await tracker.succeed(ctx);
        }
      }
    }
  } finally {
    await invalidateHistoryServingCaches(service, appId, touched);
  }
}

// importHistoryUpdate returns a non-empty skip reason for problems scoped to
// this update, throws for failures that must stop the job.
export async function importHistoryUpdate(
  service: Service,
  ctx: AbortSignal,
  appId: string,
  historyUpdate: HistoryUpdate,
  touched: Map<string, BranchRuntime>,
): Promise<string> {
  const platform = parseHistoryPlatform(historyUpdate.platform);
  if (platform === null) {
    return sprintf("platform %q is not supported", historyUpdate.platform);
  }
  // The branch name is validated by the upsert below; the runtime version has
  // no other checkpoint before the insert.
  try {
    validation.name("runtimeVersion", historyUpdate.runtimeVersion);
  } catch (err) {
    return sprintf(
      "runtime version %q: %s",
      historyUpdate.runtimeVersion,
      validationMessage(err),
    );
  }
  if (historyUpdate.codeSigned) {
    return "signed with Expo code signing, its signature cannot be carried over";
  }
  let createdAt: bigint;
  try {
    createdAt = parseRFC3339Nano(historyUpdate.createdAt);
  } catch {
    return sprintf(
      "unparseable publication date %q",
      historyUpdate.createdAt,
    );
  }
  const expoUpdateUuid = parseUuid(historyUpdate.id);
  if (expoUpdateUuid === null) {
    return sprintf("unparseable update id %q", historyUpdate.id);
  }

  // Same id scheme as GenerateUpdateTimestamp, but derived from the original
  // EAS publication instant so the branch timeline keeps its order.
  const updateId =
    unixMilli(createdAt) * 10n + historyPlatformDigit(platform);
  // An occupied slot: already imported, or published locally at this exact
  // instant; writing this update's files would overwrite its own.
  const occupied = await service.updateRepo.updateExists(
    ctx,
    appId,
    historyUpdate.branchName,
    updateId,
  );
  if (occupied) {
    return "an update already exists at this instant on this branch";
  }

  try {
    await service.branches.upsertBranchAndRuntimeVersion(
      ctx,
      appId,
      historyUpdate.branchName,
      historyUpdate.runtimeVersion,
    );
  } catch (err) {
    const valErr = errorsAs(err, validation.ValidationError);
    if (valErr !== null) {
      return sprintf("branch %q: %s", historyUpdate.branchName, valErr.messageText);
    }
    throw errorf(
      "failed to upsert branch %q and runtime version %q: %w",
      historyUpdate.branchName,
      historyUpdate.runtimeVersion,
      err,
    );
  }

  const params = new ImportUpdateParams({
    appId,
    updateId,
    branchName: historyUpdate.branchName,
    runtimeVersion: historyUpdate.runtimeVersion,
    platform,
    commitHash: historyUpdate.gitCommitHash,
    message: historyUpdate.message,
    createdAt,
    checkedAt: createdAt,
  });
  const group = parseUuid(historyUpdate.group);
  if (group !== null) {
    params.publishGroup = group;
  }

  const touch = (): void => {
    touched.set(
      historyUpdate.branchName + "\0" + historyUpdate.runtimeVersion,
      {
        branch: historyUpdate.branchName,
        runtime: historyUpdate.runtimeVersion,
      },
    );
  };

  if (historyUpdate.isRollBack) {
    params.updateType = rollback;
    await service.updateRepo.importUpdate(ctx, params);
    touch();
    return "";
  }

  if (historyUpdate.manifestPermalink === "") {
    return "the update carries no manifest permalink";
  }
  let served: ServedManifest;
  try {
    served = await service.fetchServedManifest(
      ctx,
      historyUpdate.manifestPermalink,
    );
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  if (served.manifest.launchAsset.url === "") {
    return "the manifest carries no launch asset";
  }

  const update = new Update({
    appId,
    branch: historyUpdate.branchName,
    runtimeVersion: historyUpdate.runtimeVersion,
    updateId: updateId.toString(),
  });
  // Blobs first: on a skip nothing has landed in the update folder yet, and
  // cas blobs are shared so they are never cleaned up.
  const stored = await storeHistoryBlobs(service, ctx, appId, served);
  if (stored.skipReason !== "") {
    return stored.skipReason;
  }
  try {
    await writeHistoryConfigFiles(
      service,
      ctx,
      update,
      platform,
      historyUpdate,
      served.manifest,
    );
  } catch (err) {
    await deleteHistoryUpdateFolder(service, update);
    throw err;
  }

  params.updateType = normalUpdate;
  params.updateUUID = expoUpdateUuid;
  params.assetMapping = stored.mapping;
  let inserted: boolean;
  try {
    inserted = await service.updateRepo.importUpdate(ctx, params);
  } catch (err) {
    // Without the row the config files are unreachable orphans.
    await deleteHistoryUpdateFolder(service, update);
    throw err;
  }
  touch();
  if (!inserted) {
    configLogger().printf(
      "[expo-import] timeline slot %s/%s already occupied; bucket files for update %s may have been overwritten",
      historyUpdate.branchName,
      update.updateId,
      historyUpdate.id,
    );
    return "an update already exists at this instant on this branch; its files may have been overwritten";
  }
  return "";
}

function unixMilli(unixNs: bigint): bigint {
  // Go time.Time.UnixMilli floors toward negative infinity via its
  // seconds/nanos split.
  const seconds =
    unixNs >= 0n
      ? unixNs / 1_000_000_000n
      : -((-unixNs + 999_999_999n) / 1_000_000_000n);
  const nanos = unixNs - seconds * 1_000_000_000n;
  return seconds * 1000n + nanos / 1_000_000n;
}

const historyDownloadConcurrency = 8;

// SkipUpdate is a per-update problem: it skips the update instead of failing the job.
export class SkipUpdate extends PortError {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

// storeHistoryBlobs puts every asset of the served manifest in cas/ and
// returns the update's asset mapping. EAS hashes are base64url SHA-256, the
// exact cas key format, so a hash already in cas is not even downloaded.
// Download and integrity problems return a skip reason, cas writes throw.
export async function storeHistoryBlobs(
  service: Service,
  ctx: AbortSignal,
  appId: string,
  served: ServedManifest,
): Promise<{ mapping: UpdateAssetMapping | null; skipReason: string }> {
  const manifest = served.manifest;
  const manifestAssets = manifest.assets ?? [];
  const mapping = new UpdateAssetMapping({
    launchAsset: shapeHistoryAsset(manifest.launchAsset, true),
    assets: manifestAssets.map((asset) => shapeHistoryAsset(asset, false)),
  });
  const sources = [manifest.launchAsset, ...manifestAssets];

  const hashByUrl = new Map<string, string>();
  const group = new ErrGroup(ctx);
  group.setLimit(historyDownloadConcurrency);
  const seenUrls = new Set<string>();
  for (const asset of sources) {
    if (asset.url === "") {
      return {
        mapping: null,
        skipReason: sprintf("asset %q carries no download URL", asset.key),
      };
    }
    if (seenUrls.has(asset.url)) continue;
    seenUrls.add(asset.url);
    const headers = served.assetRequestHeaders?.[asset.key] ?? {};
    void group.go(async (groupCtx) => {
      const hash = await ensureHistoryBlob(
        service,
        groupCtx,
        appId,
        asset,
        headers,
      );
      hashByUrl.set(asset.url, hash);
    });
  }
  try {
    await group.wait();
  } catch (err) {
    const skip = errorsAs(err, SkipUpdate);
    if (skip !== null) {
      return { mapping: null, skipReason: skip.reason };
    }
    throw err;
  }

  // An asset the manifest did not hash gets the one computed from its bytes.
  mapping.launchAsset.hash = hashByUrl.get(manifest.launchAsset.url) ?? "";
  manifestAssets.forEach((asset, index) => {
    const shaped = mapping.assets?.[index];
    if (shaped !== undefined) {
      shaped.hash = hashByUrl.get(asset.url) ?? "";
    }
  });
  return { mapping, skipReason: "" };
}

// ensureHistoryBlob returns the cas hash of the asset, downloading and storing
// it only when the blob is not already there.
export async function ensureHistoryBlob(
  service: Service,
  ctx: AbortSignal,
  appId: string,
  asset: HistoryAsset,
  headers: Record<string, string>,
): Promise<string> {
  let declaredHash = asset.hash;
  try {
    validateBlobHash(declaredHash);
  } catch {
    declaredHash = "";
  }
  if (declaredHash !== "") {
    let exists: boolean;
    try {
      exists = await service.blobStore.exists(ctx, appId, declaredHash);
    } catch (err) {
      throw errorf("failed to check cas for asset %q: %w", asset.key, err);
    }
    if (exists) {
      return declaredHash;
    }
  }
  let data: Uint8Array;
  try {
    data = await service.downloadAsset(ctx, asset.url, headers);
  } catch (err) {
    throw new SkipUpdate(err instanceof Error ? err.message : String(err));
  }
  const hash = createHash(data, "sha256", "base64");
  const computedHash = getBase64UrlEncoding(hash);
  if (declaredHash !== "" && computedHash !== declaredHash) {
    throw new SkipUpdate(
      sprintf("asset %q does not match its manifest hash", asset.key),
    );
  }
  try {
    await service.blobStore.put(
      ctx,
      appId,
      computedHash,
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data);
          controller.close();
        },
      }),
    );
  } catch (err) {
    throw errorf("failed to write asset %q into cas: %w", asset.key, err);
  }
  return computedHash;
}

// shapeHistoryAsset mirrors the publish-side shaping: the launch asset serves
// as .bundle whatever EAS called it.
export function shapeHistoryAsset(
  asset: HistoryAsset,
  isLaunchAsset: boolean,
): ShapedAsset {
  const shaped = new ShapedAsset({
    hash: asset.hash,
    key: asset.key,
    fileExtension: asset.fileExtension,
    contentType: asset.contentType,
  });
  if (isLaunchAsset) {
    shaped.fileExtension = ".bundle";
    if (shaped.contentType === "") {
      shaped.contentType = "application/javascript";
    }
  }
  return shaped;
}

// writeHistoryConfigFiles writes the update folder's config files; the assets
// themselves live in cas/.
export async function writeHistoryConfigFiles(
  service: Service,
  ctx: AbortSignal,
  update: Update,
  platform: Platform,
  historyUpdate: HistoryUpdate,
  manifest: HistoryManifest,
): Promise<void> {
  const platformMetadata = new PlatformMetadata({
    bundle:
      "bundles/" +
      platform +
      "-" +
      historyAssetFileName(manifest.launchAsset, 0) +
      ".bundle",
    // assets stays null until the first append, as Go's nil slice
    // marshals "assets":null for a manifest with no assets.
  });
  const seenPaths = new Set<string>([platformMetadata.bundle]);
  (manifest.assets ?? []).forEach((asset, index) => {
    const path = "assets/" + historyAssetFileName(asset, index);
    if (seenPaths.has(path)) return;
    seenPaths.add(path);
    (platformMetadata.assets ??= []).push(
      new Asset({
        path,
        ext: trimPrefix(asset.fileExtension, "."),
      }),
    );
  });

  const metadata = new MetadataObject({
    version: 0n,
    bundler: "metro",
    fileMetadata: new FileMetadata(
      platform === platformIos
        ? { ios: platformMetadata }
        : { android: platformMetadata },
    ),
  });
  try {
    await service.updateStore.putFile(
      ctx,
      update,
      "metadata.json",
      bytesStream(utf8Bytes(marshalMetadataObject(metadata))),
    );
  } catch (err) {
    throw errorf("failed to write metadata.json into the bucket: %w", err);
  }

  const expoClient = manifest.expoClientConfig();
  if (expoClient !== null) {
    try {
      await service.updateStore.putFile(
        ctx,
        update,
        "expoConfig.json",
        bytesStream(utf8Bytes(jsonEncodeAny(expoClient))),
      );
    } catch (err) {
      throw errorf("failed to write expoConfig.json into the bucket: %w", err);
    }
  }

  // The stored UUID is the original EAS update id: manifests keep the id
  // devices already know, so a migrated fleet does not re-download content
  // it is already running.
  const storedMetadata = new UpdateStoredMetadata({
    platform,
    commitHash: historyUpdate.gitCommitHash,
    updateUUID: historyUpdate.id,
    message: historyUpdate.message,
  });
  try {
    await service.updateStore.putFile(
      ctx,
      update,
      "update-metadata.json",
      bytesStream(utf8Bytes(marshalUpdateStoredMetadata(storedMetadata))),
    );
  } catch (err) {
    throw errorf(
      "failed to write update-metadata.json into the bucket: %w",
      err,
    );
  }
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

const historyAssetKeyPattern = /[^a-zA-Z0-9._-]/g;

export function historyAssetFileName(asset: HistoryAsset, index: number): string {
  const name = asset.key.replace(historyAssetKeyPattern, "");
  if (trimRight(trimLeft(name, "._-"), "._-") === "") {
    return sprintf("asset-%d", index);
  }
  return name;
}

export async function invalidateHistoryServingCaches(
  service: Service,
  appId: string,
  touched: Map<string, BranchRuntime>,
): Promise<void> {
  let cache;
  try {
    cache = await getCache();
  } catch {
    cache = null;
  }
  const keys = [
    computeGetBranchesCacheKey(appId),
    computeGetChannelsCacheKey(appId),
  ];
  for (const entry of touched.values()) {
    keys.push(computeGetRuntimeVersionsCacheKey(appId, entry.branch));
    await forgetLastUpdate(service, appId, entry.branch, entry.runtime, platformIos);
    await forgetLastUpdate(
      service,
      appId,
      entry.branch,
      entry.runtime,
      platformAndroid,
    );
  }
  if (cache !== null) {
    for (const cacheEntryKey of keys) {
      try {
        await cache.delete(cacheEntryKey);
      } catch {
        // Best-effort, as in Go.
      }
    }
  }
}

// forgetLastUpdate is the pending seam for services.ForgetLastUpdate:
// bump the generation the lastUpdate cache key carries and drop the
// unversioned entry, both best-effort.
export async function forgetLastUpdate(
  service: Service,
  appId: string,
  branch: string,
  runtime: string,
  platform: Platform,
): Promise<void> {
  let cache;
  try {
    cache = await getCache();
  } catch {
    return;
  }
  if (cache === null) return;
  const randomBytes =
    service.deps.randomBytes ??
    ((length: number) => crypto.getRandomValues(new Uint8Array(length)));
  try {
    await cache.set(
      cacheKey("lastUpdate-generation", appId, branch, runtime, platform),
      newUuidString(randomBytes),
      3600,
    );
  } catch {
    // Best-effort.
  }
  try {
    await cache.delete(
      computeLastUpdateCacheKey(appId, branch, runtime, platform, ""),
    );
  } catch {
    // Best-effort.
  }
}

export async function deleteHistoryUpdateFolder(
  service: Service,
  update: Update,
): Promise<void> {
  // The cleanup often follows a canceled job; it must still run:
  // a fresh never-aborting signal is context.WithoutCancel.
  try {
    await service.updateStore.delete(
      new AbortController().signal,
      update.appId,
      update.branch,
      update.runtimeVersion,
      update.updateId,
    );
  } catch (err) {
    configLogger().printf(
      "[expo-import] failed to clean up update folder %s: %v",
      update.updateId,
      err,
    );
  }
}

export function parseHistoryPlatform(platform: string): Platform | null {
  switch (toLower(platform)) {
    case platformIos:
      return platformIos;
    case platformAndroid:
      return platformAndroid;
    default:
      return null;
  }
}

export function historyPlatformDigit(platform: Platform): bigint {
  return platform === platformIos ? 1n : 2n;
}
