// Port of internal/objectstore/gcs.go. Signed URLs are a pure
// GOOG4-RSA-SHA256 implementation (no Google SDK): canonical request
// and string-to-sign reproduced from cloud.google.com/go/storage's
// SigningSchemeV4, signed with the service-account key through
// WebCrypto. The data plane sits behind the GcsClient seam.

import { getEnv } from "../../config/config.ts";
import { parseRSAPrivateKeyPEM } from "../crypto/crypto.ts";
import { bytesToHex, sha256 } from "../gostd/crypto_sha256.ts";
import { base64StdDecode } from "../gostd/encoding_base64.ts";
import { jsonDecode, type JsonField } from "../gostd/encoding_json.ts";
import { errorf } from "../gostd/fmt.ts";
import { queryEscape } from "../gostd/net_url.ts";
import { trimPrefix, trimSuffix, utf8Bytes } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import {
  UploadRequest,
  bucketFile,
  cancelBodyQuietly,
  nextPaginationToken,
  objectStoreClock,
  objectStoreDeps,
  requirePrefix,
  type BucketFile,
  type Store,
} from "./store.ts";

// errObjectNotExist is storage.ErrObjectNotExist, the sentinel the
// seam throws (or wraps) for a missing object.
export const errObjectNotExist = new PortError(
  "storage: object doesn't exist",
  { code: "ErrObjectNotExist" },
);

export interface GcsWriter {
  write(chunk: Uint8Array): Promise<void>;
  // Close commits the object atomically: the full object becomes
  // visible at the key, or — when close rejects — no partial
  // object does.
  close(): Promise<void>;
  // Abort discards everything written so far without committing:
  // after a failed copy the store aborts instead of closing, so a
  // truncated object never becomes visible at the key. (Go closes
  // the writer on copy error, which commits the partial object;
  // refusing that partial-object outcome is a recorded fail-closed
  // divergence.) Abort is idempotent and its error is discarded
  // by the store in favor of the original copy error.
  abort(): Promise<void>;
}

export interface GcsListPage {
  // Object names and, with a delimiter, common prefixes; either may
  // be "" on an item, which the store skips as Go does.
  items: { name: string; prefix: string }[];
  nextPageToken: string | null;
}

// GcsClient is the cloud.google.com/go/storage surface gcs.go uses,
// scoped to one bucket per call. It must honor the AbortSignal.
//
// Seam contracts: a writer commits only on close() and discards on
// abort() (see GcsWriter), so put is atomic and never leaves a
// partial object; newReader's stream is caller-owned through
// BucketFile.close(), which cancels it; list pages return a null
// or empty page token exactly when exhausted and never repeat one.
export interface GcsClient {
  attrs(
    ctx: AbortSignal,
    bucket: string,
    key: string,
  ): Promise<{ updatedNs: bigint }>;
  newReader(
    ctx: AbortSignal,
    bucket: string,
    key: string,
  ): Promise<ReadableStream<Uint8Array>>;
  newWriter(ctx: AbortSignal, bucket: string, key: string): GcsWriter;
  deleteObject(ctx: AbortSignal, bucket: string, key: string): Promise<void>;
  copyObject(
    ctx: AbortSignal,
    bucket: string,
    from: string,
    to: string,
  ): Promise<void>;
  listObjects(
    ctx: AbortSignal,
    bucket: string,
    prefix: string,
    delimiter: string,
    pageToken: string | null,
  ): Promise<GcsListPage>;
}

// Go's gcsStore; exported only because store.ts is a separate module
// (recorded rename).
export class GcsStore implements Store {
  bucket: string;

  constructor(partial?: Partial<GcsStore>) {
    this.bucket = partial?.bucket ?? "";
  }

  private handle(): GcsClient {
    if (this.bucket === "") {
      throw new PortError("gcs store: bucket name not set");
    }
    const client = objectStoreDeps().gcsClient;
    if (client === undefined) {
      throw new PortError(
        "gcs store: data-plane client seam not configured (providers/gcp client not wired)",
      );
    }
    return client;
  }

  async exists(ctx: AbortSignal, key: string): Promise<boolean> {
    const bucketHandle = this.handle();
    try {
      await bucketHandle.attrs(ctx, this.bucket, key);
    } catch (err) {
      if (errorsIs(err, errObjectNotExist)) {
        return false;
      }
      throw errorf("Attrs error: %w", err);
    }
    return true;
  }

  async get(ctx: AbortSignal, key: string): Promise<BucketFile | null> {
    const bucketHandle = this.handle();
    let reader: ReadableStream<Uint8Array>;
    try {
      reader = await bucketHandle.newReader(ctx, this.bucket, key);
    } catch (err) {
      if (errorsIs(err, errObjectNotExist)) {
        return null;
      }
      throw errorf("GetObject error: %w", err);
    }
    // Go discards the Attrs error: a failed attrs read leaves the
    // zero creation time, it does not fail the get.
    let createdAt = zeroTime;
    try {
      const attrs = await bucketHandle.attrs(ctx, this.bucket, key);
      createdAt = attrs.updatedNs;
    } catch {
      // Discarded, as in Go.
    }
    return bucketFile(reader, createdAt);
  }

  async put(
    ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    let writer: GcsWriter;
    try {
      writer = this.handle().newWriter(ctx, this.bucket, key);
    } catch (err) {
      await cancelBodyQuietly(body);
      throw err;
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        await writer.write(value);
      }
    } catch (err) {
      // Abort, never close: closing would commit the partial
      // object. The body reader is cancelled so its producer
      // stops; both cleanup errors yield to the original error.
      if (reader !== null) {
        await reader.cancel().catch(() => undefined);
      } else {
        await cancelBodyQuietly(body);
      }
      await writer.abort().catch(() => undefined);
      throw err;
    }
    await writer.close();
  }

  async delete(ctx: AbortSignal, key: string): Promise<void> {
    const bucketHandle = this.handle();
    try {
      await bucketHandle.deleteObject(ctx, this.bucket, key);
    } catch (err) {
      if (!errorsIs(err, errObjectNotExist)) {
        throw errorf(
          "delete %s: %w",
          key,
          err ?? new PortError("delete failed with a null error"),
        );
      }
    }
  }

  async deletePrefix(ctx: AbortSignal, prefix: string): Promise<void> {
    requirePrefix(prefix);
    const keys = (await this.list(ctx, prefix)) ?? [];
    await deleteKeysWithLimit(ctx, keys, (derived, key) =>
      this.delete(derived, key),
    );
  }

  async copy(ctx: AbortSignal, from: string, to: string): Promise<void> {
    const bucketHandle = this.handle();
    try {
      await bucketHandle.copyObject(ctx, this.bucket, from, to);
    } catch (err) {
      throw errorf("copy %s -> %s: %w", from, to, err);
    }
  }

  async list(ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    const bucketHandle = this.handle();
    let keys: string[] | null = null;
    let token: string | null = null;
    const seenTokens = new Set<string>();
    for (;;) {
      let page: GcsListPage;
      try {
        page = await bucketHandle.listObjects(
          ctx,
          this.bucket,
          prefix,
          "",
          token,
        );
      } catch (err) {
        throw errorf("list objects: %w", err);
      }
      for (const item of page.items) {
        if (item.name !== "") {
          (keys ??= []).push(item.name);
        }
      }
      token = nextPaginationToken(
        seenTokens,
        page.nextPageToken,
        "list objects",
      );
      if (token === null) {
        return keys;
      }
    }
  }

  async listPrefixes(
    ctx: AbortSignal,
    prefix: string,
  ): Promise<string[] | null> {
    const bucketHandle = this.handle();
    let names: string[] | null = null;
    let token: string | null = null;
    const seenTokens = new Set<string>();
    for (;;) {
      let page: GcsListPage;
      try {
        page = await bucketHandle.listObjects(
          ctx,
          this.bucket,
          prefix,
          "/",
          token,
        );
      } catch (err) {
        throw errorf("list prefixes: %w", err);
      }
      for (const item of page.items) {
        if (item.prefix !== "") {
          (names ??= []).push(
            trimSuffix(trimPrefix(item.prefix, prefix), "/"),
          );
        }
      }
      token = nextPaginationToken(
        seenTokens,
        page.nextPageToken,
        "list prefixes",
      );
      if (token === null) {
        return names;
      }
    }
  }

  async presignPut(_ctx: AbortSignal, key: string): Promise<UploadRequest> {
    if (this.bucket === "") {
      throw new PortError("gcs store: bucket name not set");
    }
    let url: string;
    try {
      url = await signedUrl(
        this.bucket,
        key,
        "PUT",
        "",
        15n * 60n * 1_000_000_000n,
      );
    } catch (err) {
      throw errorf("error generating signed URL: %w", err);
    }
    return new UploadRequest({ url, method: "PUT" });
  }
}

// deleteKeysWithLimit is errgroup.WithContext + SetLimit(NumCPU):
// at most limit deletes run at once, launching blocks while the
// limit is reached, the first error cancels the derived context for
// siblings, and Wait returns that first error after all finish
// (PORTING.md section 6). Shared with azure.ts.
export async function deleteKeysWithLimit(
  ctx: AbortSignal,
  keys: string[],
  deleteOne: (ctx: AbortSignal, key: string) => Promise<void>,
): Promise<void> {
  // A NaN or non-finite limit must not unbound the fan-out
  // (running >= NaN is always false): it falls back to the
  // documented default, as an absent limit does.
  const configuredLimit = objectStoreDeps().concurrencyLimit;
  const limit =
    configuredLimit === undefined || !Number.isFinite(configuredLimit)
      ? 8
      : Math.max(1, Math.trunc(configuredLimit));
  const derived = new AbortController();
  const onAbort = (): void => derived.abort(ctx.reason);
  if (ctx.aborted) {
    derived.abort(ctx.reason);
  } else {
    ctx.addEventListener("abort", onAbort, { once: true });
  }
  // Boxed so a deleteOne that throws null/undefined (a seam
  // contract violation Go's error return cannot express) still
  // counts as the first error: it cancels siblings and surfaces,
  // wrapped, instead of being swallowed as success.
  const firstError: { current: { error: unknown } | null } = { current: null };
  let running = 0;
  const waiters: (() => void)[] = [];
  const tasks: Promise<void>[] = [];
  const launch = async (key: string): Promise<void> => {
    running++;
    try {
      await deleteOne(derived.signal, key);
    } catch (err) {
      if (firstError.current === null) {
        const error =
          err === null || err === undefined
            ? new PortError("delete failed with a null error")
            : err;
        firstError.current = { error };
        derived.abort(error);
      }
    } finally {
      running--;
      waiters.shift()?.();
    }
  };
  try {
    for (const key of keys) {
      // Await a free slot before launching the next task so the
      // loop itself, not an unbounded queue, holds the backlog.
      while (running >= limit) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      tasks.push(launch(key));
      // Let the launched task claim its slot before counting again.
      await Promise.resolve();
    }
    await Promise.all(tasks);
  } finally {
    ctx.removeEventListener("abort", onAbort);
  }
  if (firstError.current !== null) {
    throw firstError.current.error;
  }
}

interface GoogleCreds {
  clientEmail: string;
  privateKey: string;
}

// The providers/gcp googleCreds struct shape, decoded with the
// gostd struct reader so a non-string client_email/private_key (or
// a non-object document) is Go's json type error — "json: cannot
// unmarshal number into Go struct field googleCreds.client_email
// of type string" — not a silent empty credential. Field names are
// the JSON tags; case-insensitive key fallback and duplicate-key
// last-wins come from the decoder, as in Go.
interface GoogleCredsJson {
  client_email: string;
  private_key: string;
}

const googleCredsFields: JsonField<GoogleCredsJson>[] = [
  {
    name: "client_email",
    decode: (d, t) => {
      t.client_email = d.readString(t.client_email);
    },
  },
  {
    name: "private_key",
    decode: (d, t) => {
      t.private_key = d.readString(t.private_key);
    },
  },
];

// loadGoogleCreds mirrors providers/gcp: the service-account JSON
// arrives base64-encoded in GOOGLE_APPLICATION_CREDENTIALS_B64.
function loadGoogleCreds(): GoogleCreds {
  const injected = objectStoreDeps().gcsCredentials;
  if (injected !== undefined) {
    if (injected.clientEmail === "" || injected.privateKey === "") {
      throw new PortError("credentials missing client_email or private_key");
    }
    return injected;
  }
  const b64Creds = getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64");
  if (b64Creds === "") {
    throw new PortError("GOOGLE_APPLICATION_CREDENTIALS_B64 not set");
  }
  let creds: Uint8Array;
  try {
    creds = base64StdDecode(b64Creds);
  } catch (err) {
    throw errorf("failed to decode GOOGLE_APPLICATION_CREDENTIALS_B64: %w", err);
  }
  const target: GoogleCredsJson = { client_email: "", private_key: "" };
  let parsed: GoogleCredsJson;
  try {
    parsed = jsonDecode(creds, (d) =>
      d.readStruct(target, "googleCreds", "gcp.googleCreds", googleCredsFields),
    );
  } catch (err) {
    throw errorf("parse GOOGLE_APPLICATION_CREDENTIALS: %w", err);
  }
  if (parsed.client_email === "" || parsed.private_key === "") {
    throw new PortError("credentials missing client_email or private_key");
  }
  return { clientEmail: parsed.client_email, privateKey: parsed.private_key };
}

// pathEncodeV4 is storage's segment QueryEscape with + folded to
// %20 (a literal + in a key arrives as %2B from QueryEscape).
function pathEncodeV4(path: string): string {
  return path
    .split("/")
    .map((segment) => queryEscape(segment).replaceAll("+", "%20"))
    .join("/");
}

function formatGoogDate(wallNs: bigint): string {
  const seconds = wallNs / 1_000_000_000n;
  const date = new Date(Number(seconds * 1000n));
  const pad = (v: number): string => String(v).padStart(2, "0");
  return (
    `${String(date.getUTCFullYear()).padStart(4, "0")}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

// signedUrl is providers/gcp SignedURL with SigningSchemeV4: a
// GOOG4-RSA-SHA256 query-signed URL on storage.googleapis.com,
// expiring expiresNs (a Go time.Duration) from the injected clock.
// Errors are raw; callers wrap with their Go message.
export async function signedUrl(
  bucket: string,
  key: string,
  method: string,
  contentType: string,
  expiresNs: bigint,
): Promise<string> {
  const creds = loadGoogleCreds();
  // storage.SignedURL's validateBucketName, before option
  // validation: an empty, slash-bearing or dot bucket is refused
  // with the SDK's own messages. An empty key is not refused — it
  // signs the bucket itself (canonical path "/<bucket>", below).
  if (bucket === "") {
    throw new PortError("storage: bucket must be non-empty");
  }
  if (bucket.includes("/")) {
    throw new PortError("storage: bucket must not contain '/'");
  }
  if (bucket === "." || bucket === "..") {
    throw new PortError(`storage: bucket name "${bucket}" is not valid`);
  }
  const upperMethod = method.toUpperCase();
  if (!["DELETE", "GET", "HEAD", "POST", "PUT"].includes(upperMethod)) {
    throw new PortError(
      "storage: HTTP method should be one of [DELETE GET HEAD POST PUT]",
    );
  }
  // Go rejects an expiry at or past now+604801s (seven days plus a
  // second of slack), where its "now" is read after the caller
  // computed Expires — so a duration of exactly 604801s still
  // passes there. The injected clock reads one instant for both,
  // so the boundary is inclusive here: 604801s passes, anything
  // past it is refused. A negative or zero duration is an expiry
  // at or before that same instant — already dead on arrival,
  // and Go's Expires-in-the-past check refuses it there too.
  if (expiresNs <= 0n) {
    throw new PortError("storage: expires must be in the future");
  }
  if (expiresNs > 604_801n * 1_000_000_000n) {
    throw new PortError("storage: expires must be within seven days from now");
  }
  const nowNs = objectStoreClock().nowWallNs();
  const timestamp = formatGoogDate(nowNs);
  const credentialScope = `${timestamp.slice(0, 8)}/auto/storage/goog4_request`;
  const expiresSeconds = expiresNs / 1_000_000_000n;

  const headerNames = ["host"];
  const headersWithValue = ["host:storage.googleapis.com"];
  if (contentType !== "") {
    headerNames.push("content-type");
    // Go folds canonical header whitespace with
    // strings.Join(strings.Fields(header), " "): runs of spaces,
    // tabs or newlines inside the content type collapse to one
    // space (and a leading run leaves "content-type: <value>").
    // Signing the raw value would diverge from the canonical
    // request GCS rebuilds.
    headersWithValue.push(
      ("content-type:" + contentType)
        .split(/\s+/)
        .filter((field) => field !== "")
        .join(" "),
    );
  }
  headerNames.sort();
  headersWithValue.sort();
  const signedHeaders = headerNames.join(";");

  const query: [string, string][] = [
    ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
    ["X-Goog-Credential", `${creds.clientEmail}/${credentialScope}`],
    ["X-Goog-Date", timestamp],
    ["X-Goog-Expires", String(expiresSeconds)],
    ["X-Goog-SignedHeaders", signedHeaders],
  ];
  // url.Values.Encode (QueryEscape, sorted), with + folded to %20.
  const encodeQuery = (pairs: [string, string][]): string =>
    [...pairs]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(
        ([name, value]) =>
          `${queryEscape(name)}=${queryEscape(value)}`.replaceAll("+", "%20"),
      )
      .join("&");
  const canonicalQuery = encodeQuery(query);

  // pathStyle.path: the bucket alone for an empty key (no
  // trailing slash), bucket/key otherwise — the canonical URI
  // and the returned URL carry the same encoded path.
  const encodedPath = pathEncodeV4(key === "" ? bucket : bucket + "/" + key);
  const canonicalRequest = [
    upperMethod,
    `/${encodedPath}`,
    canonicalQuery,
    headersWithValue.join("\n"),
    "",
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "GOOG4-RSA-SHA256",
    timestamp,
    credentialScope,
    bytesToHex(sha256(utf8Bytes(canonicalRequest))),
  ].join("\n");

  const privateKey = await parseRSAPrivateKeyPEM(creds.privateKey);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey.cryptoKey,
      utf8Bytes(stringToSign) as BufferSource,
    ),
  );
  const finalQuery = encodeQuery([
    ...query,
    ["X-Goog-Signature", bytesToHex(signature)],
  ]);
  return `https://storage.googleapis.com/${encodedPath}?${finalQuery}`;
}

