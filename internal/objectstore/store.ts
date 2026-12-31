// Port of internal/objectstore/store.go. The raw object layer every
// storage feature builds on: a key and its bytes, with no notion of
// apps, branches or updates. The staged-upload -> hash-verify -> CAS
// promote flow in internal/bucket builds on exactly these semantics:
// Put writes a staged key, Get streams it back for verification, Copy
// promotes it to the content-addressed key, DeletePrefix refuses the
// whole store. None of that may weaken here.
//
// Seams (no cloud SDK dependency, PORTING.md sections 1/12): the data
// plane of each cloud driver and the local filesystem sit behind the
// injected interfaces declared in the driver files, wired once by the
// composition root through initObjectStore. Signing is NOT a seam:
// S3 SigV4 presign (s3.ts), GCS V4 signed URLs (gcs.ts) and Azure SAS
// (azure.ts) are pure implementations. A driver whose seam is absent
// fails closed with an explicit error, never a silent fallback.
// TODO(port): runtime data-plane clients behind the S3/GCS/Azure
// seams and a platform LocalFileSystem (internal/providers/* and
// platform/* ports); until they land, cloud/local data operations
// refuse instead of pretending (gap: providers not yet ported)

import { getEnv } from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import {
  filepathClean,
  filepathIsAbs,
  filepathJoin,
} from "../gostd/path_filepath.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { AzureStore, type AzureClient } from "./azure.ts";
import { GcsStore, type GcsClient } from "./gcs.ts";
import { LocalStore, type LocalFileSystem } from "./local.ts";
import { S3Store, type AwsCredentials, type S3Client } from "./s3.ts";

// BucketFile is types.BucketFile: a readable byte stream plus the
// object's creation/modification time as bigint Unix nanoseconds
// (PORTING.md section 8; zeroTime when the backend reports none).
// TODO(port): move to internal/types/types.ts when that file ports;
// the shape is frozen here so callers do not fork it (D-22 seam rule)
//
// Close contract (Go's io.ReadCloser): the caller owns the file and
// must call close() exactly as Go callers defer Reader.Close() —
// after reading to EOF, after abandoning the stream unread, and on
// every error path in between. close() is idempotent: repeated
// calls return the same outcome and never throw a second, different
// error. For cloud streams close() cancels the underlying body, so
// an unread object does not pin a connection; for local files it
// runs the seam's descriptor close. If the caller locked reader
// with getReader(), the stream cannot be cancelled through
// BucketFile (ReadableStream.cancel rejects while locked, even
// after EOF or an error): close() absorbs that rejection and
// resolves without cancelling, and the lock holder stays
// responsible for cancelling or releasing its reader. A repeated
// close() returns that same resolved outcome; it does not retry
// the cancel after the lock is released. The local descriptor
// close still runs while locked, per the LocalFileSystem seam
// contract.
export interface BucketFile {
  reader: ReadableStream<Uint8Array>;
  createdAt: bigint;
  close(): Promise<void>;
}

// bucketFile builds a BucketFile whose close() runs closeOnce at
// most once, defaulting to cancelling the body stream. Package-
// internal in spirit; exported for the driver files.
export function bucketFile(
  reader: ReadableStream<Uint8Array>,
  createdAt: bigint,
  closeOnce?: () => Promise<void>,
): BucketFile {
  let closing: Promise<void> | null = null;
  return {
    reader,
    createdAt,
    close(): Promise<void> {
      closing ??= (async () => {
        if (closeOnce !== undefined) {
          await closeOnce();
          return;
        }
        try {
          await reader.cancel();
        } catch (err) {
          // A locked stream rejects cancel even after EOF: the
          // lock holder owns the reader (see the BucketFile close
          // contract), so that rejection is absorbed and close()
          // resolves. An unlocked stream's cancel failure is a
          // real close error and propagates, idempotently.
          if (!reader.locked) {
            throw err;
          }
        }
      })();
      return closing;
    },
  };
}

// cancelBodyQuietly cancels a put body the store took ownership of
// but will not (fully) consume, swallowing cancel errors so the
// original failure is the one that surfaces. A locked stream (a
// seam reader still holding it) rejects cancel; the seam contract
// requires that reader's owner to cancel it, this is the backstop.
export async function cancelBodyQuietly(
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  try {
    await body.cancel();
  } catch {
    // The original error wins.
  }
}

// nextPaginationToken is the list-loop guard every driver shares:
// an empty token means exhausted (the SDK paginators' More() /
// HasMorePages() answer for ""), and a token the seam already
// returned once is a contract violation that would otherwise loop
// forever re-listing (and, under deletePrefix, re-deleting) the
// same page. It fails closed instead.
export function nextPaginationToken(
  seen: Set<string>,
  token: string | null,
  label: string,
): string | null {
  if (token === null || token === "") {
    return null;
  }
  if (seen.has(token)) {
    throw new PortError(`${label}: pagination token repeated`);
  }
  seen.add(token);
  return token;
}

// Store is one bucket, container or directory. Keys are
// slash-separated and relative; a prefix argument names everything
// under it and ends with "/". Every method is async (cloud I/O) and
// takes the caller's AbortSignal first (PORTING.md section 7: Go's
// context.Context). List results are null exactly when Go returns a
// nil slice (no keys found on a backend that distinguishes it).
export interface Store {
  exists(ctx: AbortSignal, key: string): Promise<boolean>;
  // get returns null when the key does not exist (Go nil, nil). A
  // non-null file is caller-owned: close() it (see BucketFile).
  get(ctx: AbortSignal, key: string): Promise<BucketFile | null>;
  // put takes ownership of body in every outcome. Atomicity
  // contract: a failed or cancelled put never leaves a partial or
  // truncated object visible at key — the previous object (if any)
  // stays intact, otherwise the key stays absent — and the body is
  // cancelled so its producer stops. A successful put replaces the
  // object atomically; readers never observe a half-written value.
  // Every driver and every data-plane seam below it must uphold
  // this (temp-file-plus-rename locally, single-part/commit-at-end
  // uploads in the cloud seams); the staged-upload -> hash-verify
  // -> CAS promote flow depends on it.
  put(
    ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void>;
  delete(ctx: AbortSignal, key: string): Promise<void>;
  deletePrefix(ctx: AbortSignal, prefix: string): Promise<void>;
  copy(ctx: AbortSignal, from: string, to: string): Promise<void>;
  // list returns every key under prefix.
  list(ctx: AbortSignal, prefix: string): Promise<string[] | null>;
  // listPrefixes returns the bare names of the immediate children of
  // prefix that hold further keys.
  listPrefixes(ctx: AbortSignal, prefix: string): Promise<string[] | null>;
  // presignPut returns a request an uploader can PUT the object with.
  presignPut(ctx: AbortSignal, key: string): Promise<UploadRequest>;
}

// UploadRequest describes a PUT, including any per-file authorization
// headers. headers is null exactly when Go's map is nil (omitempty).
// TODO(port): marshal/decode pair is D-21 generated, not hand-written
export class UploadRequest {
  url: string;
  method: string;
  headers: Map<string, string> | null;

  constructor(partial?: Partial<UploadRequest>) {
    this.url = partial?.url ?? "";
    this.method = partial?.method ?? "";
    this.headers = partial?.headers ?? null;
  }
}

// requirePrefix refuses the empty prefix, which names every object of
// the store. Package-internal in Go; exported here only because the
// driver files are separate modules.
//
// Recorded fail-closed divergence: Go's requirePrefix lets "." and
// "./" through, and the local driver's RemoveAll(filepath.Join(root,
// ".")) then deletes the whole store — the exact outcome the guard
// exists to prevent, inherited from Go. The port refuses every
// prefix that cleans to the store root with the same message on
// every driver: filepathClean maps "", ".", "./", ".//", "./.",
// "././" and "a/.." to "." and "/", "//", "/.", "/./" to "/", so
// no respelling of the root can name every object. Prefixed runs
// this guard on the caller's prefix before prepending its own, so
// a root-spelling behind a tenant prefix is refused the same way.
export function requirePrefix(prefix: string): void {
  const cleaned = filepathClean(prefix);
  if (cleaned === "." || cleaned === "/") {
    throw new PortError("refusing to delete every object of the store");
  }
}

// Mode is the STORAGE_MODE value selecting the driver.
export type Mode = string;

export const modeS3: Mode = "s3";
export const modeGcs: Mode = "gcs";
export const modeAzure: Mode = "azure";
export const modeLocal: Mode = "local";

// ObjectStoreDeps is the composition-root seam. Every field is
// optional; absent data-plane seams fail closed per driver, while
// signing falls back to the config environment exactly as the Go
// providers read it.
export interface ObjectStoreDeps {
  // Signing clock (presign/SAS expiry); system clock by default.
  clock?: Clock;
  // Platform filesystem for the local driver.
  localFs?: LocalFileSystem;
  // Cloud data-plane clients.
  s3Client?: S3Client;
  gcsClient?: GcsClient;
  azureClient?: AzureClient;
  // Working directory for filepath.Abs in sameLocation; mirrored
  // code cannot read it. Absent: relative locations still compare
  // filepathClean-normalized (./data, data/ and data/../data are
  // the same dedicated-store location), so an unwired cwd cannot
  // smuggle the updates directory past openDedicated by spelling.
  cwd?: () => string;
  // DeletePrefix fan-out limit (Go runtime.NumCPU, PORTING.md
  // section 6: a platform-provided value). Default 8; a NaN or
  // non-finite value also falls back to 8 rather than unbounding
  // the fan-out.
  concurrencyLimit?: number;
  // Azure copy poll sleep; setTimeout by default. Must reject when
  // the signal aborts.
  sleep?: (ms: number, ctx: AbortSignal) => Promise<void>;
  // AWS credentials beyond the static env pair (instance role, SSO):
  // consulted only when AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are
  // not both set, mirroring providers/aws. Resolves null when the
  // chain finds nothing.
  awsCredentialsProvider?: () => Promise<AwsCredentials | null>;
  // GCS signing credentials beyond GOOGLE_APPLICATION_CREDENTIALS_B64.
  // An empty clientEmail or privateKey is refused, exactly as the
  // env-loaded credentials are.
  gcsCredentials?: { clientEmail: string; privateKey: string };
}

let deps: ObjectStoreDeps = {};

export function initObjectStore(objectStoreDeps: ObjectStoreDeps): void {
  deps = objectStoreDeps;
}

export function resetObjectStoreForTest(): void {
  deps = {};
}

// Package-internal accessor for the driver files.
export function objectStoreDeps(): ObjectStoreDeps {
  return deps;
}

export function objectStoreClock(): Clock {
  return deps.clock ?? systemClock;
}

// contextError is Go's ctx.Err(): "context canceled", or "context
// deadline exceeded" when the abort reason is a timeout. The reason
// rides in causes so errorsIs can still find it.
export function contextError(ctx: AbortSignal): PortError {
  const reason: unknown = ctx.reason;
  const message =
    reason instanceof Error && reason.name === "TimeoutError"
      ? "context deadline exceeded"
      : "context canceled";
  return new PortError(message, { causes: [reason] });
}

export function resolveMode(): Mode {
  switch (getEnv("STORAGE_MODE") as Mode) {
    case modeS3:
      return modeS3;
    case modeGcs:
      return modeGcs;
    case modeAzure:
      return modeAzure;
    default:
      return modeLocal;
  }
}

// open returns the store at location: a bucket name, a container name
// or a directory, depending on the mode. An unknown mode is a
// programmer-error panic in Go and throws at the same point here
// (PORTING.md section 5).
export function open(mode: Mode, location: string): Store {
  switch (mode) {
    case modeS3:
      return new S3Store({ bucket: location });
    case modeGcs:
      return new GcsStore({ bucket: location });
    case modeAzure:
      return new AzureStore({ container: location });
    case modeLocal:
      return new LocalStore({ root: location });
    default:
      throw new PortError(sprintf("objectstore: unknown mode %q", mode));
  }
}

// validateKey rejects keys that could escape a store's root on a
// filesystem.
export function validateKey(key: string): void {
  if (key === "") {
    throw new PortError("must not be empty");
  }
  if (key.includes("\\")) {
    throw new PortError("must not contain '\\' characters");
  }
  if (key.startsWith("/")) {
    throw new PortError("must not be absolute");
  }
  for (const segment of key.split("/")) {
    if (segment === "..") {
      throw new PortError("must not contain '..' segments");
    }
  }
}

const updatesLocationEnv = new Map<Mode, string>([
  [modeS3, "S3_BUCKET_NAME"],
  [modeGcs, "GCS_BUCKET_NAME"],
  [modeAzure, "AZURE_BLOB_CONTAINER_NAME"],
  [modeLocal, "LOCAL_BUCKET_BASE_PATH"],
]);

const locationKindByMode = new Map<Mode, string>([
  [modeS3, "bucket"],
  [modeGcs, "bucket"],
  [modeAzure, "container"],
  [modeLocal, "directory"],
]);

// updatesLocation is the configured location of the updates store.
export function updatesLocation(mode: Mode): string {
  return getEnv(updatesLocationEnv.get(mode) ?? "");
}

// openDedicated opens a store a feature keeps apart from the updates
// store, reading its location from the env var registered for the
// active mode. On disk the store is private to the server's user.
export function openDedicated(locationEnv: Map<Mode, string>): Store {
  const [store] = openFeatureStore(locationEnv, false);
  return store;
}

// openFeatureStore opens a feature's store at the location its env
// var names and reports whether that is the updates location, which
// is refused unless mayShareUpdatesLocation. On disk a directory of
// its own is private to the server's user. Go also returns
// sharesUpdates=true alongside the refusal error; the throw channel
// cannot carry it, so that one bit is lost on the error path
// (recorded divergence; no Go caller reads it there).
export function openFeatureStore(
  locationEnv: Map<Mode, string>,
  mayShareUpdatesLocation: boolean,
): [Store, boolean] {
  const mode = resolveMode();
  const envVar = locationEnv.get(mode) ?? "";
  const location = getEnv(envVar);
  if (location === "") {
    throw new PortError(sprintf("%s is not set", envVar));
  }
  const sharesUpdates = sameLocation(mode, location, updatesLocation(mode));
  if (sharesUpdates && !mayShareUpdatesLocation) {
    const kind = locationKindByMode.get(mode) ?? "";
    throw new PortError(
      sprintf(
        "%s must be a dedicated %s, not the updates %s (%s)",
        envVar,
        kind,
        kind,
        updatesLocationEnv.get(mode) ?? "",
      ),
    );
  }
  if (mode === modeLocal) {
    return [
      new LocalStore({ root: location, private: !sharesUpdates }),
      sharesUpdates,
    ];
  }
  return [open(mode, location), sharesUpdates];
}

// locationKind names what a location is in mode: a bucket, a
// container or a directory.
export function locationKind(mode: Mode): string {
  return locationKindByMode.get(mode) ?? "";
}

function sameLocation(mode: Mode, a: string, b: string): boolean {
  if (mode !== modeLocal) {
    return a === b;
  }
  const absA = filepathAbs(a);
  const absB = filepathAbs(b);
  if (absA === null || absB === null) {
    // No cwd seam to absolutize against: filepathClean still
    // collapses ./data, data/ and data/../data onto data, so the
    // dedicated-store refusal cannot be dodged by respelling the
    // updates directory. An absolute path never clean-equals a
    // relative one; that pairing needs the cwd seam to resolve.
    return filepathClean(a) === filepathClean(b);
  }
  return absA === absB;
}

// filepath.Abs: Clean of the path made absolute against the working
// directory; null stands in for Go's Getwd error.
function filepathAbs(path: string): string | null {
  if (filepathIsAbs(path)) {
    return filepathClean(path);
  }
  const cwd = deps.cwd?.();
  if (cwd === undefined || cwd === "") {
    return null;
  }
  return filepathJoin(cwd, path);
}
