// Port of internal/objectstore/s3.go. Presigning is a pure SigV4
// implementation (no AWS SDK): canonical request, credential scope
// and HMAC chain reproduced byte-for-byte, including the SDK's
// x-id=GetObject/PutObject query parameter and its host-style
// selection (virtual-host only for DNS-label buckets, path style
// otherwise, endpoint path prefix preserved). Golden vectors in
// s3.test.ts were produced with the pinned Go SDK signer at a fixed
// signing time. The data plane sits behind the S3Client seam.

import { getEnv } from "../../config/config.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import { bytesToHex } from "../gostd/crypto_sha256.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { parseUrl, queryEscape } from "../gostd/net_url.ts";
import { trimPrefix, trimSuffix, utf8Bytes } from "../gostd/strings.ts";
import { PortError, errorsAs } from "../types/errors.ts";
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

// AwsCredentials is the static credential pair providers/aws reads
// from the environment, plus an optional session token from the
// injected provider chain.
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

// S3NotFoundError / S3NoSuchKeyError are s3types.NotFound /
// s3types.NoSuchKey at the seam: HeadObject reports the former,
// GetObject the latter, and Exists accepts either.
export class S3NotFoundError extends PortError {}
export class S3NoSuchKeyError extends PortError {}

export interface S3ListPage {
  keys: string[];
  commonPrefixes: string[];
  // Continuation token for the next page, null when exhausted
  // (the SDK paginator's HasMorePages/NextPage loop).
  nextContinuationToken: string | null;
}

export interface S3DeleteError {
  key: string;
  code: string;
  message: string;
}

// S3Client is the aws-sdk-go-v2 s3.Client surface s3.go uses. The
// seam client owns endpoint/region/credential resolution for data
// operations and must honor the AbortSignal; error text it throws
// reaches logs wrapped by the messages below, so it should carry
// the service error code and message.
//
// Seam contracts: putObject is atomic — a failed or cancelled put
// leaves no partial object at the key (the previous object or its
// absence stands) and cancels the body it did not consume;
// getObject's body is caller-owned through BucketFile.close(),
// which cancels it; listObjectsV2 returns a null or empty
// continuation token exactly when the listing is exhausted and
// never repeats a token it already returned.
export interface S3Client {
  headObject(ctx: AbortSignal, bucket: string, key: string): Promise<void>;
  getObject(
    ctx: AbortSignal,
    bucket: string,
    key: string,
  ): Promise<{ body: ReadableStream<Uint8Array>; lastModifiedNs: bigint }>;
  putObject(
    ctx: AbortSignal,
    bucket: string,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void>;
  deleteObject(ctx: AbortSignal, bucket: string, key: string): Promise<void>;
  // DeleteObjects with Quiet=true: resolves with the per-key errors
  // a 200 response still lists.
  deleteObjects(
    ctx: AbortSignal,
    bucket: string,
    keys: string[],
  ): Promise<S3DeleteError[]>;
  copyObject(
    ctx: AbortSignal,
    bucket: string,
    copySource: string,
    key: string,
  ): Promise<void>;
  listObjectsV2(
    ctx: AbortSignal,
    bucket: string,
    prefix: string,
    delimiter: string,
    continuationToken: string | null,
  ): Promise<S3ListPage>;
}

// The resolved client configuration, captured once per process like
// providers/aws GetS3Client's sync.Once: later env changes do not
// rebuild the client.
interface S3Config {
  region: string;
  baseEndpoint: string;
  usePathStyle: boolean;
  // Static env credentials; null when the pair is not both set, in
  // which case the injected provider chain is consulted per presign
  // (the SDK resolves its default chain lazily the same way).
  staticCredentials: AwsCredentials | null;
}

let s3Config: S3Config | null = null;

function resolveS3Config(): S3Config {
  if (s3Config === null) {
    const accessKey = getEnv("AWS_ACCESS_KEY_ID");
    const secretKey = getEnv("AWS_SECRET_ACCESS_KEY");
    s3Config = {
      region: getEnv("AWS_REGION"),
      baseEndpoint: getEnv("AWS_BASE_ENDPOINT"),
      usePathStyle: getEnv("AWS_S3_FORCE_PATH_STYLE") === "true",
      staticCredentials:
        accessKey !== "" && secretKey !== ""
          ? { accessKeyId: accessKey, secretAccessKey: secretKey, sessionToken: "" }
          : null,
    };
  }
  return s3Config;
}

export function resetS3ConfigForTest(): void {
  s3Config = null;
}

async function resolveCredentials(
  config: S3Config,
): Promise<AwsCredentials> {
  if (config.staticCredentials !== null) {
    return config.staticCredentials;
  }
  const provided = await objectStoreDeps().awsCredentialsProvider?.();
  if (provided === undefined || provided === null) {
    throw new PortError(
      "no AWS credentials available: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY or wire a credentials provider",
    );
  }
  return provided;
}

// hmacSha256 is crypto/hmac over the gostd SHA-256, synchronous so
// signing never colors callers async (D-22). Package-internal;
// azure.ts shares it.
export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockSize = 64;
  let keyBlock = key;
  if (keyBlock.length > blockSize) {
    keyBlock = sha256(keyBlock);
  }
  const inner = new Uint8Array(blockSize + data.length);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    const b = i < keyBlock.length ? keyBlock[i] : 0;
    inner[i] = b ^ 0x36;
    outerPad[i] = b ^ 0x5c;
  }
  inner.set(data, blockSize);
  const innerHash = sha256(inner);
  const outer = new Uint8Array(blockSize + innerHash.length);
  outer.set(outerPad);
  outer.set(innerHash, blockSize);
  return sha256(outer);
}

// AWS UriEncode: unreserved bytes stay, everything else is %XX
// uppercase; space is %20, never +.
function uriEncode(value: string): string {
  let out = "";
  for (const b of utf8Bytes(value)) {
    const unreserved =
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e; // ~
    out += unreserved
      ? String.fromCharCode(b)
      : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

// escapeKeyPath encodes a key per segment, keeping the slashes.
function escapeKeyPath(key: string): string {
  return key.split("/").map(uriEncode).join("/");
}

// The SDK signs virtual-host style only when the bucket is a valid
// DNS label it can prepend to the endpoint host; dotted or uppercase
// buckets fall back to path style against the regional endpoint.
function isVirtualHostableBucket(bucket: string): boolean {
  // Measured against the SDK: 3-63 chars of [a-z0-9-] (hyphen edges
  // included) go virtual-host; dots, underscores, uppercase and
  // shorter/longer names go path style.
  return /^[a-z0-9-]{3,63}$/.test(bucket);
}

// isIpEndpointHost reports whether the endpoint host is an IP
// literal (127.0.0.1:9000, [::1]:9000): bucket.<ip> is not a DNS
// name the SDK can virtual-host, so IP endpoints sign path style.
// Abbreviated IPv4 spellings count too: resolvers accept inet_aton
// forms like 127.1 and 127.0.1 (and hex/octal parts) for
// 127.0.0.1, so bucket.127.1 would not name the endpoint the
// operator configured. Any all-numeric host of one to four dotted
// parts (2130706433 is inet_aton for 127.0.0.1 too) signs path
// style — the safe fallback even for a numeric name that is not a
// valid address.
function isIpEndpointHost(host: string): boolean {
  if (host.startsWith("[")) {
    return true;
  }
  const colon = host.lastIndexOf(":");
  const name = (
    colon >= 0 && /^[0-9]+$/.test(host.slice(colon + 1))
      ? host.slice(0, colon)
      : host
  ).replace(/\.$/, "");
  const parts = name.split(".");
  return (
    parts.length <= 4 &&
    parts.every((part) => /^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(part))
  );
}

// escapeEndpointPath re-encodes a decoded endpoint path the way
// Go's URL.EscapedPath does (encodePath: sub-delims and :@ stay
// literal, space becomes %20), so a configured prefix survives
// signing byte-for-byte instead of leaking a literal space into
// the canonical URI and the returned URL.
function escapeEndpointPath(path: string): string {
  let out = "";
  const chars = Array.from(path);
  for (let i = 0; i < chars.length; i++) {
    // A valid configured escape (%20) is preserved byte-for-byte;
    // everything else is re-encoded, so a literal space in the
    // configured prefix cannot leak into the signed path either.
    if (
      chars[i] === "%" &&
      /^[0-9A-Fa-f]{2}$/.test(chars.slice(i + 1, i + 3).join(""))
    ) {
      out += chars.slice(i, i + 3).join("");
      i += 2;
      continue;
    }
    for (const b of utf8Bytes(chars[i])) {
      const ch = String.fromCharCode(b);
      const literal =
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a) ||
        (b >= 0x30 && b <= 0x39) ||
        "-_.~!$&'()*+,;=:@/".includes(ch);
      out += literal
        ? ch
        : "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

function formatAmzDate(wallNs: bigint): string {
  // YYYYMMDDTHHMMSSZ from the bigint nanosecond scalar.
  const seconds = wallNs / 1_000_000_000n;
  const date = new Date(Number(seconds * 1000n));
  const pad = (v: number): string => String(v).padStart(2, "0");
  return (
    `${String(date.getUTCFullYear()).padStart(4, "0")}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

export interface PresignS3Options {
  method: "GET" | "PUT";
  bucket: string;
  key: string;
  expiresSeconds: number;
  region: string;
  baseEndpoint: string;
  usePathStyle: boolean;
  credentials: AwsCredentials;
  // Signing time, bigint Unix nanoseconds (injected clock).
  nowNs: bigint;
}

// presignS3Url is the pure SigV4 query-string presign the SDK's
// PresignGetObject/PresignPutObject produce: UNSIGNED-PAYLOAD, host
// the only signed header, x-id naming the operation.
//
// Fail-closed validation: a missing or malformed region is refused
// even when a custom endpoint is set (the credential scope still
// names the region, so signing without one mints a URL no server
// can verify), as are an empty bucket or key, incomplete
// credentials, a negative, fractional or over-long expiry, and a
// base endpoint without an http(s) scheme and host or carrying a
// query, fragment or userinfo. SigV4 query-string presigning caps
// X-Amz-Expires at 604800 seconds (seven days); a larger or
// fractional value would mint a URL S3 rejects, so it is refused
// here instead of truncated. An expiry of exactly 0 takes the
// SDK's 900-second default, as PresignOptions.Expires does.
export function presignS3Url(options: PresignS3Options): string {
  const { method, bucket, key, credentials } = options;
  if (bucket === "") {
    throw new PortError("input member Bucket must not be empty");
  }
  if (key === "") {
    throw new PortError("input member Key must not be empty");
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.region)) {
    throw new PortError(
      "s3 presign: region is not set or invalid (AWS_REGION)",
    );
  }
  if (credentials.accessKeyId === "" || credentials.secretAccessKey === "") {
    throw new PortError("s3 presign: credentials are incomplete");
  }
  if (!Number.isFinite(options.expiresSeconds) || options.expiresSeconds < 0) {
    throw new PortError("s3 presign: expires must not be negative");
  }
  if (
    !Number.isInteger(options.expiresSeconds) ||
    options.expiresSeconds > 604_800
  ) {
    throw new PortError(
      "s3 presign: expires must be an integer no greater than 604800 seconds",
    );
  }
  const expiresSeconds =
    options.expiresSeconds === 0 ? 900 : options.expiresSeconds;
  let scheme = "https";
  let endpointHost = `s3.${options.region}.amazonaws.com`;
  let endpointPath = "";
  if (options.baseEndpoint !== "") {
    let endpoint: ReturnType<typeof parseUrl>;
    try {
      endpoint = parseUrl(options.baseEndpoint);
    } catch {
      throw new PortError(
        "s3 presign: invalid base endpoint (AWS_BASE_ENDPOINT): an http(s) scheme and host are required and query, fragment and userinfo are not allowed",
      );
    }
    if (
      (endpoint.scheme !== "http" && endpoint.scheme !== "https") ||
      endpoint.host === "" ||
      endpoint.opaque !== "" ||
      endpoint.user !== null ||
      endpoint.rawQuery !== "" ||
      endpoint.forceQuery ||
      endpoint.fragment !== ""
    ) {
      // The endpoint value is not echoed: it may carry userinfo.
      throw new PortError(
        "s3 presign: invalid base endpoint (AWS_BASE_ENDPOINT): an http(s) scheme and host are required and query, fragment and userinfo are not allowed",
      );
    }
    scheme = endpoint.scheme;
    endpointHost = endpoint.host;
    // Keep the configured prefix's escaping (%20 stays %20); the
    // decoded path alone would sign and return a literal space.
    endpointPath = trimSuffix(
      escapeEndpointPath(
        endpoint.rawPath !== "" ? endpoint.rawPath : endpoint.path,
      ),
      "/",
    );
  }
  const virtualHost =
    !options.usePathStyle &&
    isVirtualHostableBucket(bucket) &&
    !isIpEndpointHost(endpointHost);
  const host = virtualHost ? `${bucket}.${endpointHost}` : endpointHost;
  const path = virtualHost
    ? `${endpointPath}/${escapeKeyPath(key)}`
    : `${endpointPath}/${uriEncode(bucket)}/${escapeKeyPath(key)}`;

  const amzDate = formatAmzDate(options.nowNs);
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${options.region}/s3/aws4_request`;
  const query: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${credentials.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
    ["x-id", method === "GET" ? "GetObject" : "PutObject"],
  ];
  if (credentials.sessionToken !== "") {
    query.push(["X-Amz-Security-Token", credentials.sessionToken]);
  }
  // Canonical query: bytewise-sorted by encoded name, then value.
  const encodedQuery = query
    .map(([name, value]): [string, string] => [uriEncode(name), uriEncode(value)])
    .sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join("&");

  const canonicalRequest = [
    method,
    path,
    encodedQuery,
    `host:${host}`,
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    bytesToHex(sha256(utf8Bytes(canonicalRequest))),
  ].join("\n");
  const kDate = hmacSha256(
    utf8Bytes("AWS4" + credentials.secretAccessKey),
    utf8Bytes(dateStamp),
  );
  const kRegion = hmacSha256(kDate, utf8Bytes(options.region));
  const kService = hmacSha256(kRegion, utf8Bytes("s3"));
  const kSigning = hmacSha256(kService, utf8Bytes("aws4_request"));
  const signature = bytesToHex(
    hmacSha256(kSigning, utf8Bytes(stringToSign)),
  );
  return `${scheme}://${host}${path}?${encodedQuery}&X-Amz-Signature=${signature}`;
}

// presignS3ObjectUrl resolves config and credentials the way
// providers/aws + the SDK presign client do, then signs. Errors are
// raw; callers wrap with their Go message.
export async function presignS3ObjectUrl(
  method: "GET" | "PUT",
  bucket: string,
  key: string,
  expiresSeconds: number,
): Promise<string> {
  if (bucket === "") {
    throw new PortError("input member Bucket must not be empty");
  }
  if (key === "") {
    throw new PortError("input member Key must not be empty");
  }
  const config = resolveS3Config();
  const credentials = await resolveCredentials(config);
  return presignS3Url({
    method,
    bucket,
    key,
    expiresSeconds,
    region: config.region,
    baseEndpoint: config.baseEndpoint,
    usePathStyle: config.usePathStyle,
    credentials,
    nowNs: objectStoreClock().nowWallNs(),
  });
}

// Go's s3Store; exported only because store.ts is a separate module
// (recorded rename).
export class S3Store implements Store {
  bucket: string;

  constructor(partial?: Partial<S3Store>) {
    this.bucket = partial?.bucket ?? "";
  }

  private client(): S3Client {
    if (this.bucket === "") {
      throw new PortError("s3 store: bucket name not set");
    }
    const client = objectStoreDeps().s3Client;
    if (client === undefined) {
      throw new PortError(
        "s3 store: data-plane client seam not configured (providers/aws client not wired)",
      );
    }
    return client;
  }

  async exists(ctx: AbortSignal, key: string): Promise<boolean> {
    const client = this.client();
    try {
      await client.headObject(ctx, this.bucket, key);
    } catch (err) {
      if (
        errorsAs(err, S3NotFoundError) !== null ||
        errorsAs(err, S3NoSuchKeyError) !== null
      ) {
        return false;
      }
      throw errorf("HeadObject error: %w", err);
    }
    return true;
  }

  async get(ctx: AbortSignal, key: string): Promise<BucketFile | null> {
    const client = this.client();
    let resp: Awaited<ReturnType<S3Client["getObject"]>>;
    try {
      resp = await client.getObject(ctx, this.bucket, key);
    } catch (err) {
      if (errorsAs(err, S3NoSuchKeyError) !== null) {
        return null;
      }
      throw errorf("GetObject error: %w", err);
    }
    return bucketFile(resp.body, resp.lastModifiedNs);
  }

  async put(
    ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    let client: S3Client;
    try {
      client = this.client();
    } catch (err) {
      await cancelBodyQuietly(body);
      throw err;
    }
    try {
      await client.putObject(ctx, this.bucket, key, body);
    } catch (err) {
      await cancelBodyQuietly(body);
      throw errorf("PutObject error: %w", err);
    }
  }

  async delete(ctx: AbortSignal, key: string): Promise<void> {
    const client = this.client();
    try {
      await client.deleteObject(ctx, this.bucket, key);
    } catch (err) {
      throw errorf("DeleteObject error: %w", err);
    }
  }

  async deletePrefix(ctx: AbortSignal, prefix: string): Promise<void> {
    requirePrefix(prefix);
    const client = this.client();
    const keys = await this.list(ctx, prefix);
    await deleteS3Objects(ctx, client, this.bucket, keys ?? []);
  }

  async copy(ctx: AbortSignal, from: string, to: string): Promise<void> {
    const client = this.client();
    try {
      await client.copyObject(
        ctx,
        this.bucket,
        this.bucket + "/" + escapeCopySourceKey(from),
        to,
      );
    } catch (err) {
      throw errorf("copy %s -> %s: %w", from, to, err);
    }
  }

  async list(ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    const client = this.client();
    let keys: string[] | null = null;
    let token: string | null = null;
    const seenTokens = new Set<string>();
    for (;;) {
      let page: S3ListPage;
      try {
        page = await client.listObjectsV2(ctx, this.bucket, prefix, "", token);
      } catch (err) {
        throw errorf("ListObjectsV2 error: %w", err);
      }
      for (const key of page.keys) {
        (keys ??= []).push(key);
      }
      token = nextPaginationToken(
        seenTokens,
        page.nextContinuationToken,
        "ListObjectsV2 error",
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
    const client = this.client();
    let names: string[] | null = null;
    let token: string | null = null;
    const seenTokens = new Set<string>();
    for (;;) {
      let page: S3ListPage;
      try {
        page = await client.listObjectsV2(
          ctx,
          this.bucket,
          prefix,
          "/",
          token,
        );
      } catch (err) {
        throw errorf("ListObjectsV2 error: %w", err);
      }
      for (const common of page.commonPrefixes) {
        (names ??= []).push(trimSuffix(trimPrefix(common, prefix), "/"));
      }
      token = nextPaginationToken(
        seenTokens,
        page.nextContinuationToken,
        "ListObjectsV2 error",
      );
      if (token === null) {
        return names;
      }
    }
  }

  async presignPut(_ctx: AbortSignal, key: string): Promise<UploadRequest> {
    if (this.bucket === "") {
      throw new PortError("s3 store: bucket name not set");
    }
    let url: string;
    try {
      url = await presignS3ObjectUrl("PUT", this.bucket, key, 15 * 60);
    } catch (err) {
      throw errorf("error presigning URL: %w", err);
    }
    return new UploadRequest({ url, method: "PUT" });
  }
}

// deleteS3Objects batches at the DeleteObjects 1000-key limit and
// aggregates the keys a 200 response refused, across batches: a
// refused key does not stop later batches. Package-internal in Go;
// exported for its test.
export async function deleteS3Objects(
  ctx: AbortSignal,
  client: S3Client,
  bucket: string,
  keys: string[],
): Promise<void> {
  const batchSize = 1000;
  const refused: S3DeleteError[] = [];
  for (let start = 0; start < keys.length; start += batchSize) {
    const end = Math.min(start + batchSize, keys.length);
    let errors: S3DeleteError[];
    try {
      errors = await client.deleteObjects(ctx, bucket, keys.slice(start, end));
    } catch (err) {
      throw errorf("DeleteObjects error: %w", err);
    }
    // A 200 response still lists the keys S3 did not delete.
    refused.push(...errors);
  }
  if (refused.length > 0) {
    const first = refused[0];
    throw new PortError(
      sprintf(
        "DeleteObjects error: %d of %d objects not deleted, first %s: %s: %s",
        refused.length,
        keys.length,
        first.key,
        first.code,
        first.message,
      ),
    );
  }
}

// escapeCopySourceKey escapes a key per segment: CopySource takes
// "bucket/key" with the slashes between segments left as they are,
// and S3 decodes it like a query string, so a literal "+" must be
// encoded. Package-internal in Go; exported for its test.
export function escapeCopySourceKey(key: string): string {
  const segments = key.split("/");
  for (let i = 0; i < segments.length; i++) {
    segments[i] = queryEscape(segments[i]);
  }
  return segments.join("/");
}
