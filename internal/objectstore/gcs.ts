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
import {
  errObjectNotExist,
  getClient,
  type GcsClient,
  type GcsListPage,
  type GcsWriter,
} from "../providers/gcp/gcp.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import {
  UploadRequest,
  bucketFile,
  cancelBodyQuietly,
  nextPaginationToken,
  objectStoreClock,
  objectStoreDeps,
  requireListedKeysWithinPrefix,
  requirePrefix,
  type BucketFile,
  type Store,
} from "./store.ts";

export { errObjectNotExist } from "../providers/gcp/gcp.ts";
export type { GcsClient, GcsListPage, GcsWriter } from "../providers/gcp/gcp.ts";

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
    const options = objectStoreDeps();
    return options.gcsClient ?? getClient(options);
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
    // Cancellation must reach a stalled source: without it, put()
    // waits on reader.read() forever, the resumable session is
    // never aborted, and the partial upload stays outstanding.
    // Cancelling the reader resolves the pending read as done;
    // the aborted check below then routes to writer.abort().
    const cancelOnAbort = (): void => {
      void reader?.cancel().catch(() => undefined);
    };
    if (ctx.aborted) {
      cancelOnAbort();
    } else {
      ctx.addEventListener("abort", cancelOnAbort, { once: true });
    }
    try {
      reader = body.getReader();
      if (ctx.aborted) {
        cancelOnAbort();
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        await writer.write(value);
      }
      ctx.throwIfAborted();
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
    } finally {
      ctx.removeEventListener("abort", cancelOnAbort);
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
    requireListedKeysWithinPrefix(keys, prefix);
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
  type: string;
}

const googleCredsFields: JsonField<GoogleCredsJson>[] = [
  {
    name: "type",
    decode: (d, t) => {
      t.type = d.readString(t.type);
    },
  },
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
  // An explicit signing override takes precedence over the B64 key.
  // ADC is for API access. Go's signer uses the B64 key directly.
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
  const target: GoogleCredsJson = { client_email: "", private_key: "", type: "" };
  let parsed: GoogleCredsJson;
  try {
    parsed = jsonDecode(creds, (d) =>
      d.readStruct(target, "googleCreds", "gcp.googleCreds", googleCredsFields),
    );
  } catch (err) {
    throw errorf("parse GOOGLE_APPLICATION_CREDENTIALS: %w", err);
  }
  if (parsed.type === "authorized_user") {
    throw new PortError("authorized_user credentials cannot sign GCS URLs");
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

