// Port of internal/bucketmigration/migration.go.
//
// The bucket and objectstore packages are not ported yet, so the Bucket
// and ObjectStore shapes below are the seam this package compiles
// against, taken from the Go types at the call sites here
// (bucket.Bucket.ObjectStore, Bucket.MoveRootEntriesUnder,
// objectstore.Store.Get/Put, types.BucketFile.Reader). Integration
// replaces them with imports from the mirrored packages when those
// land; the shapes are structural so a conforming Bucket class needs
// no adapter. Context parameters are AbortSignal (PORTING.md section
// 7); every call site in this package passes a never-aborting signal,
// matching Go's context.Background(). Timestamps are bigint
// nanoseconds since the Unix epoch (PORTING.md section 8).

export interface BucketFile {
  // Reader is the object body as an async byte stream. Closing it
  // releases the underlying response/file; close errors are ignored by
  // callers here, as Go ignores the deferred Close error.
  reader: AsyncIterable<Uint8Array> & { close(): void | Promise<void> };
  createdAt: bigint;
}

export interface ObjectStore {
  // get returns null when the key does not exist (Go: nil, nil).
  get(signal: AbortSignal, key: string): Promise<BucketFile | null>;
  put(signal: AbortSignal, key: string, body: Uint8Array): Promise<void>;
}

export interface Bucket {
  objectStore: ObjectStore;
  moveRootEntriesUnder(signal: AbortSignal, appId: string): Promise<void>;
}

export interface Migration {
  id(): string;
  timestamp(): bigint;
  up(b: Bucket): Promise<void>;
  down(b: Bucket): Promise<void>;
}

// backgroundSignal is context.Background(): no deadline, no
// cancellation. A fresh controller per call keeps callers from sharing
// (or aborting) one another's signal.
export function backgroundSignal(): AbortSignal {
  return new AbortController().signal;
}
