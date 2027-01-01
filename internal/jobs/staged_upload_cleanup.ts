// Staged-upload cleanup job (stage-10 gate 16, audit item A-1).
//
// TS-only production behaviour with no upstream counterpart: the
// staged -> hash-verify -> CAS promote flow means an incomplete
// upload never becomes visible, but nothing reaped the staged
// objects an abandoned publish leaves behind. This periodic job
// deletes only objects that are provably staged scratch:
//
//   - update staged uploads:
//     {appId}/{branch}/{runtimeVersion}/{updateId}/.uploads/**
//   - source-map staged uploads:
//     sourcemaps/{appId}/.uploads/{branch}/{runtimeVersion}/{updateId}/*.map
//   - promote scratch left by a crash between copy and the
//     finally-delete in promoteUpload:
//     {appId}/cas/{hash}.pending-{uuid}
//     sourcemaps/{appId}/{hash}.map.pending-{uuid}
//
// Retention is by construction, not by reference counting: no
// update/asset row and no serving path ever names a staged key
// (rows carry hashes and update ids; manifest/asset reads resolve
// final keys outside .uploads), so deleting a strictly classified
// staged key cannot remove a rollback target, an old-runtime
// asset, or an object an incomplete download references. Every
// key that does not match one of the shapes above exactly is
// kept, whatever its age. A staged object is reaped only when it
// is also older than the retention age:
//
//   - .uploads age comes from the updateId segment, the publish
//     timestamp the staged keys were minted under. Upload URLs
//     stay usable after publish, but the credentials that write
//     them do not: local upload tokens expire in 10 minutes and
//     presigned PUTs in 15, so a 7-day age is far past any
//     in-flight publish. An unparseable or future updateId keeps
//     the object (fail closed).
//   - .pending- scratch carries no timestamp in its key, so its
//     age is the store-reported creation time. An unknown
//     (zero) or future creation time keeps the object.
//
// The job runs on the existing River periodic contract: every
// scheduler ticks, the river_job unique index admits one insert
// per period (D-10). It is registered wherever a jobs client
// exists, which today is DB mode; stateless mode has no jobs
// host and therefore no reaper (recorded in
// docs/porting/stage10-gate16.md). No database schema, SQL, or
// migration is added: the job reads and deletes object-store
// keys only.

import { configLogger } from "../../config/config.ts";
import {
  casDir,
  reservedBranchName,
  sourcemapsDir,
  uploadsDir,
  validateBlobHash,
  validateBranch,
  validateRelativePath,
  validateSegment,
} from "../bucket/keys.ts";
import { jsonUnmarshal } from "../gostd/encoding_json.ts";
import { sprintf } from "../gostd/fmt.ts";
import { zeroTime } from "../gostd/time.ts";
import { normalizeTimestamp } from "../helpers/time.ts";
import type { Store } from "../objectstore/store.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import {
  addWorker,
  newPeriodicJob,
  periodicInterval,
  type InsertOpts,
  type PeriodicJob,
  type Workers,
} from "./client.ts";

export const stagedUploadCleanupJobKind = "staged-upload-cleanup";

// Retention age: staged scratch younger than this is never
// deleted, however it is classified.
export const stagedUploadMaxAgeNs = 7n * 24n * 3_600_000_000_000n;

// One tick per day; the interval buckets align to the Unix epoch
// (the periodic contract), so the insert lands once per UTC day.
export const stagedUploadCleanupIntervalNs = 24n * 3_600_000_000_000n;

// Bound the deletes one run performs so a first run against a
// long-neglected bucket cannot monopolize the worker; the next
// period continues where the deterministic scan order left off.
export const stagedUploadCleanupMaxDeletesPerRun = 5000;

export class StagedUploadCleanupArgs {
  kind(): string {
    return stagedUploadCleanupJobKind;
  }

  insertOpts(): InsertOpts {
    return {
      maxAttempts: 5,
      uniqueOpts: {
        byArgs: true,
        // Only a live job blocks a new one; a retained finished
        // row must not suppress the next period or a manual run.
        byState: ["available", "pending", "running", "retryable", "scheduled"],
      },
    };
  }

  encodeArgs(): string {
    return "{}";
  }
}

// decodeStagedUploadCleanupArgs accepts exactly the empty-object
// args this job enqueues; anything else is a corrupt row and
// fails closed instead of running a cleanup nobody asked for.
export function decodeStagedUploadCleanupArgs(
  encodedArgs: Uint8Array,
): StagedUploadCleanupArgs {
  const decoded = jsonUnmarshal(encodedArgs);
  if (
    decoded === null ||
    typeof decoded !== "object" ||
    Array.isArray(decoded) ||
    Object.keys(decoded).length !== 0
  ) {
    throw new PortError(
      "json: cannot unmarshal into stagedUploadCleanupArgs",
    );
  }
  return new StagedUploadCleanupArgs();
}

export interface StagedUploadCleanupDeps {
  // Every store that can hold staged scratch: the updates store
  // (update staged uploads, CAS pending scratch, and source-map
  // scratch when maps share the updates location) plus the
  // source-map store when it is a different location. Duplicate
  // store identities are scanned once.
  stores: Store[];
  clock?: Clock;
  maxAgeNs?: bigint;
  maxDeletesPerRun?: number;
  logPrintf?: (message: string) => void;
}

export interface StagedUploadCleanupResult {
  // Candidate staged keys examined (strictly classified).
  scanned: number;
  deleted: number;
  // Candidates kept because they are within the retention age.
  keptYoung: number;
  // Candidates kept because their age could not be proven.
  keptUnknownAge: number;
  // Per-object or per-prefix failures; the run throws after
  // attempting everything when this is non-zero.
  errors: number;
  deleteCapReached: boolean;
}

const canonicalUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validSegment(name: string, value: string): boolean {
  try {
    validateSegment(name, value);
    return true;
  } catch {
    return false;
  }
}

function validBranch(value: string): boolean {
  try {
    validateBranch(value);
    return true;
  } catch {
    return false;
  }
}

function validBlobHash(value: string): boolean {
  try {
    validateBlobHash(value);
    return true;
  } catch {
    return false;
  }
}

// stagedUploadUpdateId returns the updateId a staged key was
// minted under when the key matches a staged shape exactly, and
// null for every other key. This classification is the retention
// boundary: final update files, CAS blobs, source-map finals and
// indexes, patches, and foreign keys all return null and are
// never deleted by this job.
export function stagedUploadUpdateId(key: string): string | null {
  const segments = key.split("/");
  if (segments.some((segment) => segment === "")) {
    return null;
  }
  // {appId}/{branch}/{runtimeVersion}/{updateId}/.uploads/{path...}
  if (
    segments.length >= 6 &&
    segments[0] !== sourcemapsDir &&
    segments[4] === uploadsDir
  ) {
    const [appId, branch, runtimeVersion, updateId] = segments;
    if (
      !validSegment("appId", appId) ||
      !validBranch(branch) ||
      !validSegment("runtimeVersion", runtimeVersion) ||
      !validSegment("updateId", updateId)
    ) {
      return null;
    }
    try {
      validateRelativePath("assetPath", segments.slice(5).join("/"));
    } catch {
      return null;
    }
    return updateId;
  }
  // sourcemaps/{appId}/.uploads/{branch}/{runtimeVersion}/{updateId}/{hash}.map
  if (
    segments.length === 7 &&
    segments[0] === sourcemapsDir &&
    segments[2] === uploadsDir
  ) {
    const [, appId, , branch, runtimeVersion, updateId, file] = segments;
    if (
      !validSegment("appId", appId) ||
      !validBranch(branch) ||
      !validSegment("runtimeVersion", runtimeVersion) ||
      !validSegment("updateId", updateId) ||
      !file.endsWith(".map") ||
      !validBlobHash(file.slice(0, -".map".length))
    ) {
      return null;
    }
    return updateId;
  }
  return null;
}

// isPendingObjectKey reports promote scratch: a final CAS or
// source-map key carrying the .pending-{uuid} suffix
// promoteUpload copies through. The final key itself, its .idx
// index, and any other suffix are not scratch.
export function isPendingObjectKey(key: string): boolean {
  const segments = key.split("/");
  if (segments.some((segment) => segment === "")) {
    return false;
  }
  const pendingHash = (file: string, suffix: string): boolean => {
    const marker = suffix + ".pending-";
    const at = file.indexOf(marker);
    if (at < 0) {
      return false;
    }
    return (
      validBlobHash(file.slice(0, at)) &&
      canonicalUuidPattern.test(file.slice(at + marker.length))
    );
  };
  // {appId}/cas/{hash}.pending-{uuid}
  if (segments.length === 3 && segments[1] === casDir) {
    return (
      validSegment("appId", segments[0]) && pendingHash(segments[2], "")
    );
  }
  // sourcemaps/{appId}/{hash}.map.pending-{uuid}
  if (segments.length === 3 && segments[0] === sourcemapsDir) {
    return (
      validSegment("appId", segments[1]) &&
      pendingHash(segments[2], ".map")
    );
  }
  return false;
}

// updateIdAgeNs is the age of a publish timestamp segment, or
// null when the segment is not a plausible timestamp. Legacy
// millisecond and packed platform spellings both decode through
// normalizeTimestamp, as everywhere else updateIds are read.
function updateIdAgeNs(updateId: string, nowNs: bigint): bigint | null {
  if (!/^[0-9]{1,19}$/.test(updateId)) {
    return null;
  }
  let value: bigint;
  try {
    value = BigInt(updateId);
  } catch {
    return null;
  }
  if (value <= 0n) {
    return null;
  }
  const age = nowNs - normalizeTimestamp(value);
  return age < 0n ? null : age;
}

interface CleanupRun {
  ctx: AbortSignal;
  nowNs: bigint;
  maxAgeNs: bigint;
  maxDeletes: number;
  result: StagedUploadCleanupResult;
  failures: string[];
}

function checkAborted(run: CleanupRun): void {
  if (run.ctx.aborted) {
    throw new PortError("staged-upload cleanup aborted", {
      causes: [run.ctx.reason],
    });
  }
}

function recordFailure(run: CleanupRun, what: string, err: unknown): void {
  run.result.errors++;
  const detail = err instanceof Error ? err.message : String(err);
  run.failures.push(`${what}: ${detail}`);
}

async function listPrefixes(
  run: CleanupRun,
  store: Store,
  prefix: string,
): Promise<string[]> {
  checkAborted(run);
  try {
    return (await store.listPrefixes(run.ctx, prefix)) ?? [];
  } catch (err) {
    recordFailure(run, `list prefixes ${prefix}`, err);
    return [];
  }
}

async function listKeys(
  run: CleanupRun,
  store: Store,
  prefix: string,
): Promise<string[]> {
  checkAborted(run);
  try {
    return (await store.list(run.ctx, prefix)) ?? [];
  } catch (err) {
    recordFailure(run, `list ${prefix}`, err);
    return [];
  }
}

// deleteCandidate deletes one classified candidate whose age is
// proven past the retention age. Returns false when the delete
// cap stops the run.
async function deleteCandidate(
  run: CleanupRun,
  store: Store,
  key: string,
): Promise<boolean> {
  if (run.result.deleted >= run.maxDeletes) {
    run.result.deleteCapReached = true;
    return false;
  }
  checkAborted(run);
  try {
    await store.delete(run.ctx, key);
    run.result.deleted++;
  } catch (err) {
    recordFailure(run, `delete ${key}`, err);
  }
  return true;
}

// reapStagedKeys classifies and ages every key under one staged
// prefix. Keys that fail classification are not candidates and
// are left untouched without counting as errors: foreign objects
// in the bucket are not this job's to judge.
async function reapStagedKeys(
  run: CleanupRun,
  store: Store,
  keys: string[],
): Promise<boolean> {
  for (const key of keys) {
    const updateId = stagedUploadUpdateId(key);
    if (updateId === null) {
      continue;
    }
    run.result.scanned++;
    const age = updateIdAgeNs(updateId, run.nowNs);
    if (age === null) {
      run.result.keptUnknownAge++;
      continue;
    }
    if (age <= run.maxAgeNs) {
      run.result.keptYoung++;
      continue;
    }
    if (!(await deleteCandidate(run, store, key))) {
      return false;
    }
  }
  return true;
}

// reapPendingKeys ages promote scratch by the store-reported
// creation time; the body is never read, the file is closed
// unread. Unknown or future creation times keep the object.
async function reapPendingKeys(
  run: CleanupRun,
  store: Store,
  keys: string[],
): Promise<boolean> {
  for (const key of keys) {
    if (!isPendingObjectKey(key)) {
      continue;
    }
    run.result.scanned++;
    checkAborted(run);
    let createdAt: bigint;
    try {
      const file = await store.get(run.ctx, key);
      if (file === null) {
        // Already gone (a concurrent promote finished): nothing
        // to reap, and no age to prove.
        run.result.keptUnknownAge++;
        continue;
      }
      createdAt = file.createdAt;
      try {
        await file.close();
      } catch {
        // Close of an unread file is best-effort, as at every
        // other bucket call site.
      }
    } catch (err) {
      recordFailure(run, `stat ${key}`, err);
      continue;
    }
    if (createdAt === zeroTime || createdAt > run.nowNs) {
      run.result.keptUnknownAge++;
      continue;
    }
    if (run.nowNs - createdAt <= run.maxAgeNs) {
      run.result.keptYoung++;
      continue;
    }
    if (!(await deleteCandidate(run, store, key))) {
      return false;
    }
  }
  return true;
}

// scanUpdateStaged walks {appId}/{branch}/{runtimeVersion}/{updateId}
// hierarchy and reaps each update's .uploads prefix. Young
// updates are not listed at all: their staged keys cannot be
// past the retention age, and skipping the list keeps the daily
// scan proportional to the hierarchy, not the asset count.
async function scanUpdateStaged(
  run: CleanupRun,
  store: Store,
  appId: string,
): Promise<boolean> {
  const branches = await listPrefixes(run, store, appId + "/");
  for (const branch of branches) {
    if (reservedBranchName(branch) || !validBranch(branch)) {
      continue;
    }
    const runtimes = await listPrefixes(
      run,
      store,
      `${appId}/${branch}/`,
    );
    for (const runtimeVersion of runtimes) {
      if (!validSegment("runtimeVersion", runtimeVersion)) {
        continue;
      }
      const updateIds = await listPrefixes(
        run,
        store,
        `${appId}/${branch}/${runtimeVersion}/`,
      );
      for (const updateId of updateIds) {
        const age = updateIdAgeNs(updateId, run.nowNs);
        if (age === null || age <= run.maxAgeNs) {
          continue;
        }
        const prefix =
          `${appId}/${branch}/${runtimeVersion}/${updateId}/` +
          uploadsDir +
          "/";
        const keys = await listKeys(run, store, prefix);
        if (!(await reapStagedKeys(run, store, keys))) {
          return false;
        }
      }
    }
  }
  return true;
}

// scanSourcemapStaged walks
// sourcemaps/{appId}/.uploads/{branch}/{runtimeVersion}/{updateId}
// and reaps the staged maps of updates past the retention age,
// then the promote scratch beside the final maps.
async function scanSourcemaps(
  run: CleanupRun,
  store: Store,
): Promise<boolean> {
  const appIds = await listPrefixes(run, store, sourcemapsDir + "/");
  for (const appId of appIds) {
    if (!validSegment("appId", appId)) {
      continue;
    }
    const stagedRoot = `${sourcemapsDir}/${appId}/${uploadsDir}/`;
    const branches = await listPrefixes(run, store, stagedRoot);
    for (const branch of branches) {
      if (!validBranch(branch)) {
        continue;
      }
      const runtimes = await listPrefixes(
        run,
        store,
        stagedRoot + branch + "/",
      );
      for (const runtimeVersion of runtimes) {
        if (!validSegment("runtimeVersion", runtimeVersion)) {
          continue;
        }
        const updateIds = await listPrefixes(
          run,
          store,
          `${stagedRoot}${branch}/${runtimeVersion}/`,
        );
        for (const updateId of updateIds) {
          const age = updateIdAgeNs(updateId, run.nowNs);
          if (age === null || age <= run.maxAgeNs) {
            continue;
          }
          const keys = await listKeys(
            run,
            store,
            `${stagedRoot}${branch}/${runtimeVersion}/${updateId}/`,
          );
          if (!(await reapStagedKeys(run, store, keys))) {
            return false;
          }
        }
      }
    }
    // Promote scratch beside the finals. Listing the app prefix
    // is recursive and includes the staged hierarchy; the strict
    // pending classification filters it back out.
    const keys = await listKeys(run, store, `${sourcemapsDir}/${appId}/`);
    if (!(await reapPendingKeys(run, store, keys))) {
      return false;
    }
  }
  return true;
}

async function scanStore(
  run: CleanupRun,
  store: Store,
): Promise<boolean> {
  const appIds = await listPrefixes(run, store, "");
  for (const appId of appIds) {
    if (appId === sourcemapsDir || !validSegment("appId", appId)) {
      continue;
    }
    if (!(await scanUpdateStaged(run, store, appId))) {
      return false;
    }
    // CAS promote scratch. Listing {appId}/cas/ enumerates blob
    // key names only; the pending classification decides.
    const keys = await listKeys(run, store, `${appId}/${casDir}/`);
    if (!(await reapPendingKeys(run, store, keys))) {
      return false;
    }
  }
  return scanSourcemaps(run, store);
}

// runStagedUploadCleanup is one cleanup pass. It attempts every
// store and prefix even when some fail, then throws a summary so
// the job retries; deletes already performed are idempotent.
// An aborted context stops the run immediately and deletes
// nothing further.
export async function runStagedUploadCleanup(
  ctx: AbortSignal,
  deps: StagedUploadCleanupDeps,
): Promise<StagedUploadCleanupResult> {
  const maxAgeNs = deps.maxAgeNs ?? stagedUploadMaxAgeNs;
  if (maxAgeNs <= 0n) {
    throw new PortError(
      "staged-upload cleanup: retention age must be positive",
    );
  }
  const maxDeletes =
    deps.maxDeletesPerRun ?? stagedUploadCleanupMaxDeletesPerRun;
  if (!Number.isInteger(maxDeletes) || maxDeletes <= 0) {
    throw new PortError(
      "staged-upload cleanup: delete cap must be a positive integer",
    );
  }
  if (deps.stores.length === 0) {
    throw new PortError("staged-upload cleanup: no store configured");
  }
  const run: CleanupRun = {
    ctx,
    nowNs: (deps.clock ?? systemClock).nowWallNs(),
    maxAgeNs,
    maxDeletes,
    result: {
      scanned: 0,
      deleted: 0,
      keptYoung: 0,
      keptUnknownAge: 0,
      errors: 0,
      deleteCapReached: false,
    },
    failures: [],
  };
  const stores = [...new Set(deps.stores)];
  for (const store of stores) {
    if (!(await scanStore(run, store))) {
      break;
    }
  }
  const logPrintf =
    deps.logPrintf ??
    ((message: string) => configLogger().printf("%s", message));
  logPrintf(
    sprintf(
      "[staged-upload-cleanup] scanned=%d deleted=%d keptYoung=%d " +
        "keptUnknownAge=%d errors=%d deleteCapReached=%v",
      run.result.scanned,
      run.result.deleted,
      run.result.keptYoung,
      run.result.keptUnknownAge,
      run.result.errors,
      run.result.deleteCapReached,
    ),
  );
  if (run.failures.length > 0) {
    throw new PortError(
      sprintf(
        "staged-upload cleanup: %d failure(s), first: %s",
        run.failures.length,
        run.failures[0],
      ),
    );
  }
  return run.result;
}

// registerStagedUploadCleanupWorker adds the worker to the
// registry, before Start, like every other worker.
export function registerStagedUploadCleanupWorker(
  workers: Workers,
  deps: StagedUploadCleanupDeps,
): void {
  addWorker(workers, {
    kind: stagedUploadCleanupJobKind,
    decodeArgs: decodeStagedUploadCleanupArgs,
    // Listing a large hierarchy is I/O-bound; 15 minutes matches
    // the other heavy worker and the delete cap bounds the run.
    timeout: () => 15n * 60n * 1_000_000_000n,
    work: async (ctx) => {
      await runStagedUploadCleanup(ctx, deps);
    },
  });
}

// stagedUploadCleanupPeriodicJob is the daily schedule the
// composition root registers with addPeriodic. Single-fire is
// the periodic contract's unique insert, not a leader election.
export function stagedUploadCleanupPeriodicJob(): PeriodicJob {
  return newPeriodicJob(
    periodicInterval(stagedUploadCleanupIntervalNs),
    () => ({ args: new StagedUploadCleanupArgs() }),
    { id: stagedUploadCleanupJobKind },
  );
}
