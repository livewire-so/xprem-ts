// Port of internal/objectstore/gcs.go. Signed URLs are a pure
// GOOG4-RSA-SHA256 implementation (no Google SDK): canonical request
// and string-to-sign reproduced from cloud.google.com/go/storage's
// SigningSchemeV4, signed with the service-account key through
// WebCrypto. The data plane sits behind the GcsClient seam.

import { getEnv } from "../../config/config.ts";
import { parseRSAPrivateKeyPEM } from "../crypto/crypto.ts";
import { bytesToHex, sha256 } from "../gostd/crypto_sha256.ts";
import { base64StdDecode } from "../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../gostd/encoding_json.ts";
import { errorf } from "../gostd/fmt.ts";
import { queryEscape } from "../gostd/net_url.ts";
import { trimPrefix, trimSuffix, utf8Bytes } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import {
  UploadRequest,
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
  // Close commits the object; after a failed copy the store still
  // closes (discarding the error) exactly as Go does.
  close(): Promise<void>;
}

export interface GcsListPage {
  // Object names and, with a delimiter, common prefixes; either may
  // be "" on an item, which the store skips as Go does.
  items: { name: string; prefix: string }[];
  nextPageToken: string | null;
}

// GcsClient is the cloud.google.com/go/storage surface gcs.go uses,
// scoped to one bucket per call. It must honor the AbortSignal.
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
    return { reader, createdAt };
  }

  async put(
    ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const bucketHandle = this.handle();
    const writer = bucketHandle.newWriter(ctx, this.bucket, key);
    try {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        await writer.write(value);
      }
    } catch (err) {
      await writer.close().catch(() => undefined);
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
        throw errorf("delete %s: %w", key, err);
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
          keys = [...(keys ?? []), item.name];
        }
      }
      token = page.nextPageToken;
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
          names = [
            ...(names ?? []),
            trimSuffix(trimPrefix(item.prefix, prefix), "/"),
          ];
        }
      }
      token = page.nextPageToken;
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
  const limit = Math.max(1, Math.trunc(objectStoreDeps().concurrencyLimit ?? 8));
  const derived = new AbortController();
  const onAbort = (): void => derived.abort(ctx.reason);
  if (ctx.aborted) {
    derived.abort(ctx.reason);
  } else {
    ctx.addEventListener("abort", onAbort, { once: true });
  }
  let firstError: unknown = null;
  let running = 0;
  const waiters: (() => void)[] = [];
  const tasks: Promise<void>[] = [];
  const launch = async (key: string): Promise<void> => {
    running++;
    try {
      await deleteOne(derived.signal, key);
    } catch (err) {
      if (firstError === null) {
        firstError = err;
        derived.abort(err);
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
  if (firstError !== null) {
    throw firstError;
  }
}

interface GoogleCreds {
  clientEmail: string;
  privateKey: string;
}

// loadGoogleCreds mirrors providers/gcp: the service-account JSON
// arrives base64-encoded in GOOGLE_APPLICATION_CREDENTIALS_B64.
function loadGoogleCreds(): GoogleCreds {
  const injected = objectStoreDeps().gcsCredentials;
  if (injected !== undefined) {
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
  let parsed: unknown;
  try {
    parsed = jsonUnmarshal(creds);
  } catch (err) {
    throw errorf("parse GOOGLE_APPLICATION_CREDENTIALS: %w", err);
  }
  const record =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  const clientEmail =
    typeof record["client_email"] === "string" ? record["client_email"] : "";
  const privateKey =
    typeof record["private_key"] === "string" ? record["private_key"] : "";
  if (clientEmail === "" || privateKey === "") {
    throw new PortError("credentials missing client_email or private_key");
  }
  return { clientEmail, privateKey };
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
  const upperMethod = method.toUpperCase();
  if (!["DELETE", "GET", "HEAD", "POST", "PUT"].includes(upperMethod)) {
    throw new PortError(
      "storage: HTTP method should be one of [DELETE GET HEAD POST PUT]",
    );
  }
  // Go rejects an expiry at or past seven days (plus a second of
  // slack) from now.
  if (expiresNs >= 604_801n * 1_000_000_000n) {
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
    headersWithValue.push("content-type:" + contentType);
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

  const canonicalRequest = [
    upperMethod,
    `/${pathEncodeV4(bucket + "/" + key)}`,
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
  return `https://storage.googleapis.com/${pathEncodeV4(bucket + "/" + key)}?${finalQuery}`;
}

