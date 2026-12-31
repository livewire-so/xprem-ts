// Port of internal/services/bsdiff_service.go.
//
// Enqueue failures other than jobs' errAlreadyRunning propagate; a
// missing client fails closed at construction time in the
// composition root, never silently drops patch planning here.

import {
  bundleDiffingMaxBundleSize,
  bundleDiffingPatchMaxRatio,
  isBundleDiffingEnabled,
  isDbMode,
} from "../../config/config.ts";
import {
  actionUpdatePatchesRecomputed,
  Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import { diff as bsdiffDiff } from "../bsdiff/bsdiff.ts";
import { patch as bsdiffPatch } from "../bsdiff/bspatch.ts";
import {
  bytesReader,
  closeBucketFile,
  readAllBytes,
  requireReader,
} from "../bucket/bucket.ts";
import { jsonQuote, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { sprintf } from "../gostd/fmt.ts";
import {
  addWorker,
  errAlreadyRunning,
  jobCancel,
  JobCancelError,
  queueBsdiff,
  type Client as JobsClient,
  type InsertOpts,
  type Workers,
} from "../jobs/client.ts";
import { strconvParseInt } from "../gostd/strconv.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import {
  bundlePatchCancelled,
  bundlePatchFailed,
  bundlePatchReasonBlobMissing,
  bundlePatchReasonBundleTooLarge,
  bundlePatchReasonDifferentBranch,
  bundlePatchReasonIdenticalBundles,
  bundlePatchReasonLegacyUpdate,
  bundlePatchReasonNotWorth,
  bundlePatchReasonUpdateNotFound,
  bundlePatchReasonVerificationFailed,
  bundlePatchRunning,
  bundlePatchSkipped,
  bundlePatchStored,
  normalUpdate,
  Update,
  type BundlePatch,
  type BundlePatchStatus,
  type Platform,
  type UpdateAssetMapping,
} from "../types/types.ts";
import { parseUuid } from "../update/failed_ids.ts";
import { name as validationName } from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import { logPrintf, type ServiceContext } from "./request_context.ts";
import type { BlobStore, PatchStore } from "./storage.ts";
import type { UpdateRepository, UpdateService } from "./update_service.ts";

// BundlePatchRepository is the durable record of every patch job.
export interface BundlePatchRepository {
  markPending(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
    sourceUpdateId: string,
  ): Promise<void>;
  markRunning(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
    sourceUpdateId: string,
  ): Promise<void>;
  finish(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
    sourceUpdateId: string,
    status: BundlePatchStatus,
    reason: string,
    patchSize: bigint | null,
    fullDownloadSize: bigint | null,
  ): Promise<void>;
  listByTarget(
    ctx: AbortSignal,
    appId: string,
    branch: string,
    targetUpdateId: string,
  ): Promise<BundlePatch[]>;
}

export const errBundleDiffingUnavailable = new PortError(
  "bundle diffing is disabled or needs the control plane",
  { code: "ErrBundleDiffingUnavailable" },
);
export const errUpdateHasNoBundle = new PortError(
  "this update is a rollback and has no bundle to patch",
  { code: "ErrUpdateHasNoBundle" },
);

// BsDiffJobsClient is the jobs client the service enqueues through
// (Go's *jobs.Client); errAlreadyRunning is that package's sentinel,
// the identical object the client throws on a unique-constraint
// refusal, so errorsIs is the whole check.
export type BsDiffJobsClient = JobsClient;

export function isAlreadyRunning(err: unknown): boolean {
  return errorsIs(err, errAlreadyRunning);
}

export class BsDiffService {
  blobStoreInternal: BlobStore;
  patchStoreInternal: PatchStore;
  // Null in stateless mode (Go passes a nil *jobs.Client):
  // available() is false there, and enqueuePatch refuses rather
  // than dereferencing it.
  jobsInternal: BsDiffJobsClient | null;
  updateServiceInternal: UpdateService;
  updateRepoInternal: UpdateRepository;
  patchesInternal: BundlePatchRepository | null;
  onAuditEventInternal: RecordFunc | null = null;

  constructor(
    blobStore: BlobStore,
    patchStore: PatchStore,
    jobsClient: BsDiffJobsClient | null,
    updateService: UpdateService,
    updateRepo: UpdateRepository,
    patches: BundlePatchRepository | null,
  ) {
    this.blobStoreInternal = blobStore;
    this.patchStoreInternal = patchStore;
    this.jobsInternal = jobsClient;
    this.updateServiceInternal = updateService;
    this.updateRepoInternal = updateRepo;
    this.patchesInternal = patches;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  available(): boolean {
    return isBundleDiffingEnabled() && isDbMode() && this.patchesInternal !== null;
  }

  // listPatches is the bundle_patches record of one target update.
  async listPatches(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    updateId: string,
  ): Promise<BundlePatch[]> {
    if (!this.available()) {
      throw errBundleDiffingUnavailable;
    }
    validationName("branchName", branch);
    validationName("updateId", updateId);
    const patches = await (this.patchesInternal as BundlePatchRepository).listByTarget(
      ctx.signal,
      appId,
      branch,
      updateId,
    );
    return patches ?? [];
  }

  // recomputePatches plans the patches toward an update again,
  // exactly as its publish did, and returns how many it planned.
  async recomputePatches(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<number> {
    if (!this.available()) {
      throw errBundleDiffingUnavailable;
    }
    const details = await this.updateServiceInternal.getUpdateDetails(
      ctx,
      appId,
      branch,
      runtimeVersion,
      updateId,
    );
    if (details.type !== normalUpdate) {
      throw errUpdateHasNoBundle;
    }
    const update = new Update({ appId, branch, runtimeVersion, updateId });
    const planned = await this.computeBsDiffForPreviousUpdates(
      ctx,
      update,
      details.updateUUID,
      details.platform,
    );
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionUpdatePatchesRecomputed,
        targetType: "update",
        targetId: updateId,
        targetDisplay: updateId,
        appId,
        metadata: new Map<string, unknown>([
          ["branch", branch],
          ["runtime_version", runtimeVersion],
          ["scheduled", planned],
        ]),
      }),
    );
    return planned;
  }

  // computeBsDiffForPreviousUpdates plans one patch job per earlier
  // update of the same platform, newest first, and returns how many
  // it planned.
  async computeBsDiffForPreviousUpdates(
    ctx: ServiceContext,
    update: Update,
    updateUuid: string,
    platform: Platform,
  ): Promise<number> {
    if (!isBundleDiffingEnabled()) {
      return 0;
    }
    if (parseUuid(updateUuid) === null) {
      throw new PortError(
        sprintf("update %s has no usable UUID: invalid UUID format", update.updateId),
      );
    }
    // The listing pages by id descending, so starting past the
    // target's id yields only the updates published before it.
    let targetId: bigint;
    try {
      targetId = strconvParseInt(update.updateId, 10, 64);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf("update id %q is not numeric: %s", update.updateId, detail),
        { causes: [err] },
      );
    }
    let cursor: bigint | null = targetId;
    let enqueued = 0;
    for (let page = 0; page < 4 && enqueued < maxPatchSources; page++) {
      const updatesPage =
        await this.updateRepoInternal.getUpdatesByRunTimeVersionAndBranchName(
          ctx.signal,
          update.appId,
          update.runtimeVersion,
          update.branch,
          cursor,
          BigInt(2 * maxPatchSources),
        );
      for (const item of updatesPage.items ?? []) {
        if (enqueued === maxPatchSources) {
          break;
        }
        // Rollbacks carry a label instead of a UUID and have no bundle.
        if (parseUuid(item.updateUUID) === null) {
          continue;
        }
        if (item.platform !== platform) {
          continue;
        }
        await this.enqueuePatch(
          ctx,
          new BsDiffComputeArgs({
            appId: update.appId,
            targetUpdateUuid: updateUuid,
            sourceUpdateUuid: item.updateUUID,
            branch: update.branch,
            targetUpdateId: update.updateId,
            sourceUpdateId: item.updateId,
          }),
        );
        enqueued++;
      }
      if (updatesPage.nextCursor === null) {
        break;
      }
      try {
        cursor = strconvParseInt(updatesPage.nextCursor, 10, 64);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new PortError(
          sprintf("invalid updates cursor %q: %s", updatesPage.nextCursor, detail),
          { causes: [err] },
        );
      }
    }
    return enqueued;
  }

  // enqueuePatch records the pair as pending, then inserts the job:
  // the worker can start the moment the job exists, and must find
  // the row.
  async enqueuePatch(ctx: ServiceContext, args: BsDiffComputeArgs): Promise<void> {
    if (this.jobsInternal === null) {
      throw errBundleDiffingUnavailable;
    }
    const jobs = this.jobsInternal;
    await this.record(ctx, args, async (recordCtx) => {
      await (this.patchesInternal as BundlePatchRepository).markPending(
        recordCtx.signal,
        args.appId,
        args.branch,
        args.targetUpdateId,
        args.sourceUpdateId,
      );
    });
    try {
      await jobs.enqueue(ctx.signal, args);
    } catch (err) {
      if (!isAlreadyRunning(err)) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new PortError(
          sprintf(
            "enqueue patch %s -> %s: %s",
            args.sourceUpdateUuid,
            args.targetUpdateUuid,
            detail,
          ),
          { causes: [err] },
        );
      }
    }
  }

  // runPatchJob wraps computeBsDiff with the bundle_patches
  // bookkeeping. attempt/maxAttempts are the job runner's counters.
  async runPatchJob(
    ctx: ServiceContext,
    args: BsDiffComputeArgs,
    attempt: number,
    maxAttempts: number,
  ): Promise<void> {
    await this.record(ctx, args, async (recordCtx) => {
      await (this.patchesInternal as BundlePatchRepository).markRunning(
        recordCtx.signal,
        args.appId,
        args.branch,
        args.targetUpdateId,
        args.sourceUpdateId,
      );
    });

    let outcome: PatchOutcome;
    try {
      outcome = await this.computeBsDiff(
        ctx,
        args.appId,
        args.targetUpdateUuid,
        args.sourceUpdateUuid,
      );
    } catch (err) {
      let status: BundlePatchStatus = bundlePatchRunning;
      if (err instanceof JobCancelError) {
        status = bundlePatchCancelled;
      } else if (attempt >= maxAttempts) {
        status = bundlePatchFailed;
      }
      const reason = err instanceof Error ? err.message : String(err);
      await this.record(ctx, args, async (recordCtx) => {
        await (this.patchesInternal as BundlePatchRepository).finish(
          recordCtx.signal,
          args.appId,
          args.branch,
          args.targetUpdateId,
          args.sourceUpdateId,
          status,
          reason,
          null,
          null,
        );
      });
      throw err;
    }
    await this.record(ctx, args, async (recordCtx) => {
      await (this.patchesInternal as BundlePatchRepository).finish(
        recordCtx.signal,
        args.appId,
        args.branch,
        args.targetUpdateId,
        args.sourceUpdateId,
        outcome.status,
        outcome.reason,
        outcome.patchSize,
        outcome.fullDownloadSize,
      );
    });
  }

  // record runs a bookkeeping write and logs its failure: the patch
  // itself is what matters, the record must never fail the job.
  async record(
    ctx: ServiceContext,
    args: BsDiffComputeArgs,
    write: (ctx: ServiceContext) => Promise<void>,
  ): Promise<void> {
    if (this.patchesInternal === null) {
      return;
    }
    try {
      await write(ctx);
    } catch (err) {
      logPrintf(
        "[bsdiff] cannot record patch %s -> %s: %v",
        args.sourceUpdateUuid,
        args.targetUpdateUuid,
        err,
      );
    }
  }

  // readBundle loads the launch asset of an update from the CAS.
  // Updates published before the CAS carry no mapping and get null:
  // no patch.
  async readBundle(
    ctx: ServiceContext,
    appId: string,
    mapping: UpdateAssetMapping | null,
  ): Promise<Uint8Array | null> {
    if (mapping === null || mapping.launchAsset.hash === "") {
      return null;
    }
    const hash = mapping.launchAsset.hash;
    let blob;
    try {
      blob = await this.blobStoreInternal.get(ctx.signal, appId, hash);
    } catch (err) {
      throw wrapBlobError(hash, err);
    }
    if (blob === null) {
      throw new PortError(sprintf("%s: %s", errBlobMissing.message, hash), {
        causes: [errBlobMissing],
      });
    }
    const maxSize = bundleDiffingMaxBundleSize();
    let data: Uint8Array;
    try {
      // Null reader fails closed (wrapBlobError below): an empty
      // bundle read would plan patches against bytes nobody read.
      data = await readLimited(requireReader(blob), Number(maxSize + 1n));
    } catch (err) {
      throw wrapBlobError(hash, err);
    } finally {
      await closeBucketFile(blob);
    }
    if (BigInt(data.length) > maxSize) {
      throw new PortError(sprintf("%s: %s", errBundleTooLarge.message, hash), {
        causes: [errBundleTooLarge],
      });
    }
    return data;
  }

  async loadUpdate(
    ctx: ServiceContext,
    appId: string,
    updateUuid: string,
  ): Promise<Update> {
    let update: Update | null;
    try {
      update = await this.updateRepoInternal.getUpdateByUUID(ctx.signal, appId, updateUuid);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(sprintf("retrieving update %s: %s", updateUuid, detail), {
        causes: [err],
      });
    }
    if (update === null) {
      throw jobCancel(
        new PortError(
          sprintf("%s: update %s not found", bundlePatchReasonUpdateNotFound, updateUuid),
        ),
      );
    }
    return update;
  }

  // computeBsDiff builds, verifies and stores the patch from the
  // source update's bundle to the target's. Conditions that a retry
  // cannot fix cancel the job; a missing bundle or a patch not worth
  // serving is a skip.
  async computeBsDiff(
    ctx: ServiceContext,
    appId: string,
    targetUpdateUuid: string,
    sourceUpdateUuid: string,
  ): Promise<PatchOutcome> {
    const target = await this.loadUpdate(ctx, appId, targetUpdateUuid);
    const source = await this.loadUpdate(ctx, appId, sourceUpdateUuid);
    if (source.branch !== target.branch) {
      throw jobCancel(
        new PortError(
          sprintf(
            "%s: source %s and target %s are on different branches",
            bundlePatchReasonDifferentBranch,
            sourceUpdateUuid,
            targetUpdateUuid,
          ),
        ),
      );
    }

    const targetMapping = await this.assetMappingOf(ctx, target, targetUpdateUuid);
    let targetBundle: Uint8Array | null;
    try {
      targetBundle = await this.readBundle(ctx, appId, targetMapping);
    } catch (err) {
      throw cancelIfPermanent(err);
    }
    if (targetBundle === null) {
      return skipped(bundlePatchReasonLegacyUpdate);
    }
    const sourceMapping = await this.assetMappingOf(ctx, source, sourceUpdateUuid);
    let sourceBundle: Uint8Array | null;
    try {
      sourceBundle = await this.readBundle(ctx, appId, sourceMapping);
    } catch (err) {
      throw cancelIfPermanent(err);
    }
    if (sourceBundle === null) {
      return skipped(bundlePatchReasonLegacyUpdate);
    }
    if (bytesEqual(sourceBundle, targetBundle)) {
      return skipped(bundlePatchReasonIdenticalBundles);
    }

    let patch: Uint8Array;
    try {
      patch = bsdiffDiff(sourceBundle, targetBundle);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw jobCancel(
        new PortError(
          sprintf("computing patch %s -> %s: %s", sourceUpdateUuid, targetUpdateUuid, detail),
          { causes: [err] },
        ),
      );
    }
    let rebuilt: Uint8Array | null = null;
    let patchErr: unknown = null;
    try {
      rebuilt = bsdiffPatch(sourceBundle, patch);
    } catch (err) {
      patchErr = err;
    }
    if (rebuilt === null || !bytesEqual(rebuilt, targetBundle)) {
      throw jobCancel(
        new PortError(
          sprintf(
            "%s: patch %s -> %s does not rebuild the target bundle: %v",
            bundlePatchReasonVerificationFailed,
            sourceUpdateUuid,
            targetUpdateUuid,
            patchErr,
          ),
        ),
      );
    }

    const fullDownload = await gzippedSize(targetBundle);
    const patchSize = BigInt(patch.length);
    const fullSize = BigInt(fullDownload);
    if (patch.length > bundleDiffingPatchMaxRatio() * fullDownload) {
      logPrintf(
        "[bsdiff] patch %s -> %s not worth serving: %d bytes against a %d byte download",
        sourceUpdateUuid,
        targetUpdateUuid,
        patch.length,
        fullDownload,
      );
      return new PatchOutcome({
        status: bundlePatchSkipped,
        reason: bundlePatchReasonNotWorth,
        patchSize,
        fullDownloadSize: fullSize,
      });
    }

    try {
      await this.patchStoreInternal.put(
        ctx.signal,
        appId,
        target.branch,
        targetUpdateUuid,
        sourceUpdateUuid,
        bytesReader(patch),
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf("storing patch %s -> %s: %s", sourceUpdateUuid, targetUpdateUuid, detail),
        { causes: [err] },
      );
    }
    logPrintf(
      "[bsdiff] stored patch %s -> %s: %d bytes against a %d byte download",
      sourceUpdateUuid,
      targetUpdateUuid,
      patch.length,
      fullDownload,
    );
    return new PatchOutcome({
      status: bundlePatchStored,
      patchSize,
      fullDownloadSize: fullSize,
    });
  }

  async assetMappingOf(
    ctx: ServiceContext,
    update: Update,
    updateUuid: string,
  ): Promise<UpdateAssetMapping | null> {
    try {
      return await this.updateRepoInternal.getUpdateAssetMapping(ctx.signal, update);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf("retrieving asset mapping of %s: %s", updateUuid, detail),
        { causes: [err] },
      );
    }
  }
}

export function newBsDiffService(
  blobStore: BlobStore,
  patchStore: PatchStore,
  jobsClient: BsDiffJobsClient | null,
  updateService: UpdateService,
  updateRepo: UpdateRepository,
  patches: BundlePatchRepository | null,
): BsDiffService {
  return new BsDiffService(
    blobStore,
    patchStore,
    jobsClient,
    updateService,
    updateRepo,
    patches,
  );
}

export const bsDiffComputeJobKind = "bsdiff-compute";

// BsDiffComputeArgs names the pair by UUID for uniqueness and by row
// for the bundle_patches record, which stays reachable even when a
// lookup fails. insertOpts is Go's river.InsertOpts: queue bsdiff,
// 5 attempts, unique by args while the job is alive.
export class BsDiffComputeArgs {
  appId = "";
  targetUpdateUuid = "";
  sourceUpdateUuid = "";
  branch = "";
  targetUpdateId = "";
  sourceUpdateId = "";

  constructor(init?: Partial<BsDiffComputeArgs>) {
    Object.assign(this, init);
  }

  kind(): string {
    return bsDiffComputeJobKind;
  }

  insertOpts(): InsertOpts {
    return {
      queue: queueBsdiff,
      maxAttempts: 5,
      uniqueOpts: {
        byArgs: true,
        // Unique only while the job is alive: a finished pair can be
        // recomputed.
        byState: ["available", "pending", "scheduled", "running", "retryable"],
      },
    };
  }

  uniqueArgKeys(): string[] {
    return ["appId", "sourceUpdateUUID", "targetUpdateUUID"];
  }

  // encodeArgs is Go's json.Marshal of bsDiffComputeArgs, field
  // order and key spelling as the struct tags declare.
  encodeArgs(): string {
    return (
      `{"appId":${jsonQuote(this.appId)},` +
      `"targetUpdateUUID":${jsonQuote(this.targetUpdateUuid)},` +
      `"sourceUpdateUUID":${jsonQuote(this.sourceUpdateUuid)},` +
      `"branch":${jsonQuote(this.branch)},` +
      `"targetUpdateId":${jsonQuote(this.targetUpdateId)},` +
      `"sourceUpdateId":${jsonQuote(this.sourceUpdateId)}}`
    );
  }
}

// decodeBsDiffComputeArgs is Go's json.Unmarshal into
// bsDiffComputeArgs: case-insensitive field fallback, unknown fields
// ignored, wrong types throw.
export function decodeBsDiffComputeArgs(
  encodedArgs: Uint8Array,
): BsDiffComputeArgs {
  const decoded = jsonUnmarshal(encodedArgs);
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new PortError("json: cannot unmarshal into bsDiffComputeArgs");
  }
  const record = decoded as Record<string, unknown>;
  const field = (tag: string): string => {
    let value = record[tag];
    if (value === undefined) {
      const lower = tag.toLowerCase();
      for (const key of Object.keys(record)) {
        if (key.toLowerCase() === lower) {
          value = record[key];
          break;
        }
      }
    }
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
      throw new PortError(`json: cannot unmarshal into ${tag}`);
    }
    return value;
  };
  return new BsDiffComputeArgs({
    appId: field("appId"),
    targetUpdateUuid: field("targetUpdateUUID"),
    sourceUpdateUuid: field("sourceUpdateUUID"),
    branch: field("branch"),
    targetUpdateId: field("targetUpdateId"),
    sourceUpdateId: field("sourceUpdateId"),
  });
}

// registerBsDiffWorker is Go's RegisterBSDiffWorker: the worker
// timeout is 15 minutes (bigint nanoseconds), and work runs the
// patch job with the runner's attempt counters.
export function registerBsDiffWorker(
  workers: Workers,
  service: BsDiffService,
): void {
  addWorker(workers, {
    kind: bsDiffComputeJobKind,
    decodeArgs: decodeBsDiffComputeArgs,
    timeout: () => 15n * 60n * 1_000_000_000n,
    work: (ctx, job) =>
      service.runPatchJob(
        { signal: ctx },
        job.args,
        job.attempt,
        job.maxAttempts,
      ),
  });
}

// maxPatchSources is how many earlier updates of the same platform
// get a patch toward a freshly published one.
export const maxPatchSources = 5;

// PatchOutcome is how a job ended without an error: a stored patch,
// or a documented reason not to store one.
export class PatchOutcome {
  status: BundlePatchStatus = "";
  reason = "";
  patchSize: bigint | null = null;
  fullDownloadSize: bigint | null = null;

  constructor(init?: Partial<PatchOutcome>) {
    Object.assign(this, init);
  }
}

export function skipped(reason: string): PatchOutcome {
  return new PatchOutcome({ status: bundlePatchSkipped, reason });
}

export const errBundleTooLarge = new PortError(
  "bundle exceeds the patch size limit",
  { code: "errBundleTooLarge" },
);
export const errBlobMissing = new PortError(
  "bundle blob is missing from the bucket",
  { code: "errBlobMissing" },
);

function wrapBlobError(hash: string, err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  return new PortError(sprintf("reading blob %s: %s", hash, detail), {
    causes: [err],
  });
}

// gzippedSize is what a full download of data costs, which is what a
// patch must beat. CompressionStream's gzip framing can differ from
// Go's by a few bytes; the ratio decision is the only consumer.
export async function gzippedSize(data: Uint8Array): Promise<number> {
  const stream = new CompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const reading = readAllBytes(stream.readable);
  // Guard branch: if the write side fails first, the read side's
  // rejection is still handled here instead of floating as an
  // unhandled rejection; awaiting `reading` below still surfaces
  // it on the success path.
  void reading.catch(() => {});
  try {
    await writer.write(new Uint8Array(data));
    await writer.close();
  } catch (err) {
    await reading.catch(() => undefined);
    throw err;
  }
  const compressed = await reading;
  return compressed.length;
}

export function cancelIfPermanent(err: unknown): unknown {
  if (errorsIs(err, errBundleTooLarge)) {
    const detail = err instanceof Error ? err.message : String(err);
    return jobCancel(
      new PortError(sprintf("%s: %s", bundlePatchReasonBundleTooLarge, detail), {
        causes: [err],
      }),
    );
  }
  if (errorsIs(err, errBlobMissing)) {
    const detail = err instanceof Error ? err.message : String(err);
    return jobCancel(
      new PortError(sprintf("%s: %s", bundlePatchReasonBlobMissing, detail), {
        causes: [err],
      }),
    );
  }
  return err;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

// readLimited is io.ReadAll(io.LimitReader(reader, limit)).
async function readLimited(
  reader: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const streamReader = reader.getReader();
  try {
    while (total < limit) {
      const { done, value } = await streamReader.read();
      if (done) break;
      const take = Math.min(value.length, limit - total);
      chunks.push(value.slice(0, take));
      total += take;
    }
  } finally {
    streamReader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
