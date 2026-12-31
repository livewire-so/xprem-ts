// Package bucket is the layout of the updates bucket: one store per kind of
// object it holds, each owning its keys, over a raw object store.
// Port of internal/bucket/bucket.go, plus the composition-root seams the
// port needs where Go reached for process globals: the injected clock
// and RNG (PORTING.md section 8), the local-filesystem surface the v2
// migration walks (section 15; mirrored code has no Node builtins), and the
// errgroup equivalent (section 6) shared by this package and
// internal/update. Context is the caller's AbortSignal throughout
// (section 7); a detached scope is a fresh never-aborting signal.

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
import { Update } from "../types/types.ts";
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

// readAllBytes is io.ReadAll over a BucketFile reader. The caller
// still owns closing the reader (closeReader), as Go's defer does.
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
export async function closeReader(
  reader: ReadableStream<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Go discards the Close error at every call site in this shard.
  }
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
  const update = new Update({ appId, branch, runtimeVersion, updateId });
  let requests: FileUploadRequest[] | null = null;
  // Several files may name the same blob; presign it once.
  const presignedBlobs = new Set<string>();
  for (const file of files) {
    let upload: UploadRequest;
    if (file.inUpdateFolder) {
      upload = await (resolvedBucket.updateStore as UpdateStore).presignPut(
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
      upload = await (resolvedBucket.blobStore as BlobStore).presignPut(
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
export class ErrGroup {
  readonly ctx: AbortSignal;
  private readonly controller: AbortController;
  private limit = -1;
  private running = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly tasks: Array<Promise<void>> = [];
  private firstError: unknown = null;
  private hasError = false;

  constructor(parent: AbortSignal) {
    this.controller = new AbortController();
    this.ctx = AbortSignal.any([parent, this.controller.signal]);
  }

  setLimit(limit: number): void {
    this.limit = limit;
  }

  async go(task: (ctx: AbortSignal) => Promise<void>): Promise<void> {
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
  }

  async wait(): Promise<void> {
    try {
      await Promise.all(this.tasks);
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
