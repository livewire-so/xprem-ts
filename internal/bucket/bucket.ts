// Package bucket is the layout of the updates bucket: one store per kind of
// object it holds, each owning its keys, over a raw object store.
// Port of internal/bucket/bucket.go, plus the composition-root seams the
// port needs where Go reached for process globals: the injected clock
// and RNG (PORTING.md section 8), the local-filesystem surface the v2
// migration walks (section 15; mirrored code has no Node builtins), and the
// errgroup equivalent (section 6) shared by this package and
// internal/update. Context is the caller's AbortSignal throughout
// (section 7); a detached scope is a fresh never-aborting signal.
//
// BucketFile ownership: internal/types owns the type (types.BucketFile,
// reader nullable, createdAt bigint Unix nanoseconds); this shard only
// consumes it. internal/objectstore still carries a duplicate
// interface (non-null reader, plus a close() the types shape does
// not declare).
// TODO(integration): converge on one BucketFile -- objectstore
// returning types.BucketFile, with reader-close ownership settled
// in that single shape. Until then closeBucketFile prefers the
// store's close() when the runtime object carries one and falls
// back to cancelling the reader, and a null reader reaching this
// shard is a corrupt store result that fails closed
// (requireReader), never an empty file.

import type { Clock } from "../types/clock.ts";
import { systemClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { filepathBase, filepathJoin } from "../gostd/path_filepath.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import {
  modeLocal,
  open as openObjectStore,
  resolveMode,
  updatesLocation,
  type Mode,
  type Store,
  type UploadRequest,
} from "../objectstore/store.ts";
import { withPrefix } from "../objectstore/prefixed.ts";
import { Update, type BucketFile } from "../types/types.ts";
import { BlobStore } from "./blobs.ts";
import { InstanceStore } from "./instance.ts";
import { resolveKeyPrefix } from "./keys.ts";
import { PatchStore } from "./patches.ts";
import { UpdateStore } from "./updates.ts";

// BucketDeps is the composition-root seam. Every field is optional; the
// defaults are the system clock, WebCrypto randomness, and a
// hardware-concurrency-derived copy limit. migrationFs has no default:
// on a runtime without a filesystem the local v2 migration refuses
// rather than silently skipping the re-path.
export interface BucketDeps {
  clock?: Clock;
  randomBytes?: (length: number) => Uint8Array;
  numCpu?: number;
  migrationFs?: MigrationFs;
}

// MigrationFs is the os surface moveLocalRootEntriesUnder uses
// (v2_migration.go): directory listing sorted by filename (Go
// os.ReadDir order), mkdir -p, rename, and stat existence. Errors
// carry Go's os error text where the caller wraps them; isNotExist
// mirrors os.IsNotExist.
//
// Symlink contract (Go parity, security-relevant): readDir's isDir is
// DirEntry.IsDir() -- lstat semantics, so a symlink to a directory
// reports isDir=false and is never renamed as a branch; rename moves
// the named entry itself, never its target. stat is os.Stat (follows
// links), so a symlinked marker file still marks its update. A seam
// that resolves links in readDir would let a planted link move a
// directory outside the bucket root under {appId}/; do not wire one.
export interface MigrationFs {
  readDir(path: string): Promise<Array<{ name: string; isDir: boolean }>>;
  mkdirAll(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  stat(path: string): Promise<void>;
  isNotExist(err: unknown): boolean;
}

let bucketDeps: BucketDeps = {};

export function initBucketDeps(deps: BucketDeps): void {
  bucketDeps = deps;
}

export function resetBucketDepsForTest(): void {
  bucketDeps = {};
}

export function bucketClock(): Clock {
  return bucketDeps.clock ?? systemClock;
}

export function bucketRandomBytes(length: number): Uint8Array {
  if (bucketDeps.randomBytes !== undefined) {
    return bucketDeps.randomBytes(length);
  }
  return crypto.getRandomValues(new Uint8Array(length));
}

export function bucketNumCpu(): number {
  const configured = bucketDeps.numCpu;
  if (configured !== undefined && configured > 0) {
    return Math.trunc(configured);
  }
  // runtime.NumCPU() has no edge equivalent (PORTING.md section 6);
  // the limit is a performance knob here, never a correctness input.
  const hardware =
    typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined;
  return hardware !== undefined && hardware > 0 ? hardware : 4;
}

export function bucketMigrationFs(): MigrationFs | null {
  return bucketDeps.migrationFs ?? null;
}

// copyTimeout exists because Azure may report a copy as pending indefinitely.
export const copyTimeoutMs = 2 * 60 * 1000;

export async function copyObject(
  ctx: AbortSignal,
  objectStore: Store,
  from: string,
  to: string,
): Promise<void> {
  const timeout = AbortSignal.timeout(copyTimeoutMs);
  const bounded = AbortSignal.any([ctx, timeout]);
  await objectStore.copy(bounded, from, to);
}

// detachedContext is context.WithoutCancel: values are not carried by
// an AbortSignal, only cancellation is dropped, which is the part the
// call sites here depend on.
export function detachedContext(): AbortSignal {
  return new AbortController().signal;
}

// bytesReader is bytes.NewReader/strings.NewReader over one chunk.
export function bytesReader(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
}

export function stringReader(text: string): ReadableStream<Uint8Array> {
  return bytesReader(utf8Bytes(text));
}

// requireReader unwraps a BucketFile's reader, failing closed on the
// null the types-owned shape allows: a store that returns a file
// without a reader is corrupt, and treating it as empty would verify
// uploads and serve assets against bytes nobody read.
export function requireReader(file: BucketFile): ReadableStream<Uint8Array> {
  if (file.reader === null) {
    throw new PortError("bucket: store returned a file with no reader");
  }
  return file.reader;
}

// readAllBytes is io.ReadAll over a BucketFile reader. The caller
// still owns closing the reader (closeReader), as Go's defer does.
// The lock taken here is always released, including on a read error,
// so the caller's closeReader can actually cancel the stream.
export async function readAllBytes(
  reader: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const streamReader = reader.getReader();
  try {
    for (;;) {
      const { done, value } = await streamReader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      total += value.length;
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

// closeReader is file.Reader.Close() with Go's discarded error: a
// stream cancel, awaited so cleanup ordering matches the defer.
// The reader must be unlocked: cancel() on a locked stream rejects
// and the underlying source (a file descriptor in the local store)
// leaks. readAllBytes and hashCheckedReader release their locks on
// every path so this cancel lands; a caller holding its own lock
// must release it first.
export async function closeReader(
  reader: ReadableStream<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Go discards the Close error at every call site in this shard.
  }
}

// closeBucketFile is file.Reader.Close() for a whole BucketFile:
// the store's close() when present (it may release more than the
// stream, e.g. a connection), otherwise a reader cancel. Errors
// are discarded as Go discards them. The reader must be unlocked
// either way; readAllBytes/hashCheckedReader guarantee that.
export async function closeBucketFile(file: BucketFile): Promise<void> {
  const close = (file as { close?: unknown }).close;
  if (typeof close === "function") {
    try {
      await (close as () => Promise<void>).call(file);
    } catch {
      // Go discards the Close error.
    }
    return;
  }
  if (file.reader !== null) {
    await closeReader(file.reader);
  }
}

// Fail-closed store accessors. Bucket and the sub-stores carry
// nullable store fields (Go's nil pointers); optional chaining at a
// call site would turn a missing store into a skipped verification
// or an empty result -- the fail-open shape the review flagged.
// Every consumer resolves its store through one of these and throws
// before any try/catch that could swallow the refusal as a storage
// error or a cache-style miss.
export function requireObjectStore(bucket: Bucket): Store {
  if (bucket.objectStore === null) {
    throw new PortError("bucket: object store is not configured");
  }
  return bucket.objectStore;
}

export function requireBlobStore(bucket: Bucket): BlobStore {
  if (bucket.blobStore === null) {
    throw new PortError("bucket: blob store is not configured");
  }
  return bucket.blobStore;
}

export function requireUpdateStore(bucket: Bucket): UpdateStore {
  if (bucket.updateStore === null) {
    throw new PortError("bucket: update store is not configured");
  }
  return bucket.updateStore;
}

// requireStore is requireObjectStore for a sub-store's own field.
export function requireStore(store: Store | null, owner: string): Store {
  if (store === null) {
    throw new PortError(`bucket: ${owner} has no object store`);
  }
  return store;
}

export class Bucket {
  // ObjectStore is the raw store, for the layout migrations that reshape it.
  objectStore: Store | null = null;
  blobStore: BlobStore | null = null;
  updateStore: UpdateStore | null = null;
  patchStore: PatchStore | null = null;
  instanceStore: InstanceStore | null = null;
  // localRoot is the bucket's directory in local mode, empty otherwise.
  localRoot = "";

  constructor(init?: Partial<Bucket>) {
    Object.assign(this, init);
  }
}

// Open lays the stores out over location, under keyPrefix.
export function open(mode: Mode, location: string, keyPrefix: string): Bucket {
  const localUploads = mode === modeLocal;
  let localRoot = "";
  let objectStore: Store;
  if (localUploads) {
    // On disk the prefix is a directory, so spellings like ./tenant/ and
    // tenant// resolve to the same place, as they do when listed back.
    localRoot = filepathJoin(location, keyPrefix);
    objectStore = openObjectStore(mode, localRoot);
  } else {
    objectStore = withPrefix(openObjectStore(mode, location), keyPrefix);
  }
  return new Bucket({
    localRoot,
    objectStore,
    blobStore: new BlobStore({ objectStore, localUploads }),
    updateStore: new UpdateStore({ objectStore, localUploads }),
    patchStore: new PatchStore({ objectStore }),
    instanceStore: new InstanceStore({ objectStore }),
  });
}

let bucketInstance: Bucket | null = null;
let bucketOnceDone = false;

// GetBucket is the updates bucket the environment configures. Go's
// sync.Once semantics are preserved (PORTING.md section 6): if
// construction panics, the first caller gets the throw and later
// callers get the instance as left (null) without a re-run.
export function getBucket(): Bucket | null {
  if (!bucketOnceDone) {
    bucketOnceDone = true;
    if (bucketInstance === null) {
      const mode = resolveMode();
      bucketInstance = open(mode, updatesLocation(mode), resolveKeyPrefix());
    }
  }
  return bucketInstance;
}

// requireBucket is getBucket for callers that cannot proceed without
// one; Go would dereference the nil bucket and panic.
export function requireBucket(): Bucket {
  const bucket = getBucket();
  if (bucket === null) {
    throw new PortError("bucket: updates bucket is not available");
  }
  return bucket;
}

export function resetBucketInstance(): void {
  bucketInstance = null;
  bucketOnceDone = false;
}

// setBucketInstanceForTest installs a fake-harness bucket as the
// process instance, consuming the once so getBucket returns it
// instead of opening the environment bucket. Test seam only: the
// composition root never calls it, and resetBucketInstance clears it.
export function setBucketInstanceForTest(bucket: Bucket | null): void {
  bucketInstance = bucket;
  bucketOnceDone = true;
}

// TODO(marshal): FileUploadRequest has Go json tags
// (requestUploadUrl/fileName/filePath/originalFileName/hash, headers
// omitempty with null distinct from an empty map) but no generated
// marshal/decode pair yet (D-21: bucket.marshal.ts is the
// generator's output, never hand-written). Until it lands, callers
// must not JSON.stringify this class -- the field names differ from
// the wire names and a null headers map would serialize instead of
// being omitted. The handlers/services shard that first puts this
// on the wire owns generating the pair.
export class FileUploadRequest {
  requestUploadUrl = "";
  fileName = "";
  filePath = "";
  originalFileName = "";
  hash = "";
  // Headers must be sent verbatim by the uploader on its PUT to
  // RequestUploadUrl. Azure Put Blob rejects requests missing
  // x-ms-blob-type, and carrying the requirement in the response keeps
  // the CLI provider-agnostic. Local uploads carry their per-file token here.
  // null is Go's nil map, distinct from an empty map for JSON omitempty.
  headers: Map<string, string> | null = null;

  constructor(init?: Partial<FileUploadRequest>) {
    Object.assign(this, init);
  }
}

export class UploadFile {
  name = "";
  hash = "";
  // InUpdateFolder routes the presign to the update folder instead of
  // cas/{hash}. metadata.json differs on every publish by construction and
  // expoConfig.json is a kilobyte, so addressing them by content buys nothing
  // and would cost the manifest its only way to read them back.
  inUpdateFolder = false;

  constructor(init?: Partial<UploadFile>) {
    Object.assign(this, init);
  }
}

// RequestUploadUrlsForFileUpdates presigns one publish's uploads, routing each
// file by where it lives: cas/{hash} for content-addressed files, the update
// folder for the rest. A nil result (no files) stays null.
export async function requestUploadUrlsForFileUpdates(
  ctx: AbortSignal,
  appId: string,
  branch: string,
  runtimeVersion: string,
  updateId: string,
  files: UploadFile[],
): Promise<FileUploadRequest[] | null> {
  const resolvedBucket = requireBucket();
  // Resolve both stores up front: a missing store refuses the whole
  // presign instead of failing open per file kind.
  const updateStore = requireUpdateStore(resolvedBucket);
  const blobStore = requireBlobStore(resolvedBucket);
  const update = new Update({ appId, branch, runtimeVersion, updateId });
  let requests: FileUploadRequest[] | null = null;
  // Several files may name the same blob; presign it once.
  const presignedBlobs = new Set<string>();
  for (const file of files) {
    let upload: UploadRequest;
    if (file.inUpdateFolder) {
      upload = await updateStore.presignPut(
        ctx,
        appId,
        branch,
        runtimeVersion,
        updateId,
        file.name,
      );
    } else {
      if (presignedBlobs.has(file.hash)) {
        continue;
      }
      presignedBlobs.add(file.hash);
      upload = await blobStore.presignPut(
        ctx,
        update,
        file.hash,
      );
    }
    if (requests === null) {
      requests = [];
    }
    requests.push(
      new FileUploadRequest({
        requestUploadUrl: upload.url,
        fileName: filepathBase(file.name),
        filePath: file.name,
        originalFileName: file.name,
        hash: file.hash,
        headers: upload.headers,
      }),
    );
  }
  return requests;
}

// ErrGroup is errgroup.WithContext (PORTING.md section 6): tasks run
// concurrently up to the limit, the derived context is cancelled on
// the first task error and when wait() returns, wait() waits for
// every task and throws the first error by completion. go() resolves
// once the task is launched, blocking the launch loop while the
// limit is reached, as Go's Go does.
//
// Floating-promise trap: go() is async only because the limit can
// block the launch, and a caller that forgets to await it would
// otherwise race wait() -- wait could return before the launch even
// registered its task, losing the task and its error. Launches are
// therefore counted synchronously inside go(), before any await,
// and wait() drains pending launches as well as running tasks; the
// returned promise also carries an internal catch branch so a
// floated launch rejection is never an unhandled rejection (an
// awaiting caller still sees it). Misuse Go panics on -- setLimit
// after the first go(), go() after wait() -- throws synchronously
// here, so it cannot hide inside a floated promise either.
export class ErrGroup {
  readonly ctx: AbortSignal;
  private readonly controller: AbortController;
  private limit = -1;
  private running = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly tasks: Array<Promise<void>> = [];
  private readonly launches: Array<Promise<void>> = [];
  private pendingLaunches = 0;
  private launched = false;
  private waitStarted = false;
  private firstError: unknown = null;
  private hasError = false;

  constructor(parent: AbortSignal) {
    this.controller = new AbortController();
    this.ctx = AbortSignal.any([parent, this.controller.signal]);
  }

  setLimit(limit: number): void {
    if (this.launched || this.waitStarted) {
      throw new PortError(
        "bucket: ErrGroup.setLimit called after go(); the limit is fixed before launching",
      );
    }
    this.limit = limit;
  }

  go(task: (ctx: AbortSignal) => Promise<void>): Promise<void> {
    if (this.waitStarted) {
      throw new PortError("bucket: ErrGroup.go called after wait()");
    }
    this.launched = true;
    this.pendingLaunches++;
    const launch = (async (): Promise<void> => {
      try {
        if (this.limit >= 0) {
          while (this.running >= this.limit) {
            await new Promise<void>((resolve) => {
              this.waiters.push(resolve);
            });
          }
        }
        this.running++;
        const running = (async (): Promise<void> => {
          try {
            await task(this.ctx);
          } catch (err) {
            if (!this.hasError) {
              this.hasError = true;
              this.firstError = err;
              this.controller.abort(err);
            }
          } finally {
            this.running--;
            const waiter = this.waiters.shift();
            if (waiter !== undefined) {
              waiter();
            }
          }
        })();
        this.tasks.push(running);
      } finally {
        this.pendingLaunches--;
      }
    })();
    this.launches.push(launch);
    // Mark handled for a floated caller; awaiters still observe the
    // rejection through the returned promise itself.
    launch.catch(() => {});
    return launch;
  }

  async wait(): Promise<void> {
    this.waitStarted = true;
    try {
      // Drain launches first (a floated go() may still be blocked on
      // the limit), then every task they registered; loop because a
      // launch completing can register a task after the snapshot.
      for (;;) {
        await Promise.allSettled([...this.launches, ...this.tasks]);
        // A launch that was blocked on the limit registers its
        // task after the snapshot above; only stop when no launch
        // is pending AND no registered task is still running.
        if (this.pendingLaunches === 0 && this.running === 0) {
          break;
        }
      }
    } finally {
      // errgroup cancels the derived context when Wait returns, even
      // on success.
      this.controller.abort();
    }
    if (this.hasError) {
      throw this.firstError;
    }
  }
}
