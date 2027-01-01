// Port of internal/objectstore/s3.go. Presigning is a pure SigV4
// implementation (no AWS SDK): canonical request, credential scope
// and HMAC chain reproduced byte-for-byte, including the SDK's
// x-id=GetObject/PutObject query parameter and its host-style
// selection (virtual-host only for DNS-label buckets, path style
// otherwise, endpoint path prefix preserved). Golden vectors in
// s3.test.ts were produced with the pinned Go SDK signer at a fixed
// signing time. The S3 client is supplied by the AWS provider by default.

import { sha256 } from "../gostd/crypto_sha256.ts";
import { bytesToHex } from "../gostd/crypto_sha256.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { queryEscape } from "../gostd/net_url.ts";
import { trimPrefix, trimSuffix, utf8Bytes } from "../gostd/strings.ts";
import { PortError, errorsAs } from "../types/errors.ts";
import {
  createS3Client, encodeQuery, hmacSha256, s3Endpoint, S3NotFoundError, S3NoSuchKeyError,
  type AwsCredentials, type S3Client, type S3DeleteError, type S3ListPage,
} from "../providers/aws/aws.ts";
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

export {
  hmacSha256, S3NotFoundError, S3NoSuchKeyError,
  type AwsCredentials, type S3Client, type S3DeleteError, type S3ListPage,
} from "../providers/aws/aws.ts";

let defaultClient: ReturnType<typeof createS3Client> | undefined;
let configuredDeps: ReturnType<typeof objectStoreDeps> | undefined;

function providerClient(): ReturnType<typeof createS3Client> {
  const deps = objectStoreDeps();
  if (configuredDeps !== deps || defaultClient === undefined) {
    defaultClient = createS3Client(deps, deps.awsCredentialsProvider);
    configuredDeps = deps;
  }
  return defaultClient;
}

export function resetS3ConfigForTest(): void {
  defaultClient = undefined;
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
  const { scheme, host, path } = s3Endpoint(options, bucket, key);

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
  const encodedQuery = encodeQuery(query);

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
  signal?: AbortSignal,
): Promise<string> {
  if (bucket === "") {
    throw new PortError("input member Bucket must not be empty");
  }
  if (key === "") {
    throw new PortError("input member Key must not be empty");
  }
  const client = providerClient();
  const { region, credentials } = await client.resolveCredentials(signal);
  return presignS3Url({
    method,
    bucket,
    key,
    expiresSeconds,
    region,
    baseEndpoint: client.baseEndpoint ?? "",
    usePathStyle: client.usePathStyle,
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
    return objectStoreDeps().s3Client ?? providerClient();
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
    requireListedKeysWithinPrefix(keys ?? [], prefix);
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

  async presignPut(ctx: AbortSignal, key: string): Promise<UploadRequest> {
    if (this.bucket === "") {
      throw new PortError("s3 store: bucket name not set");
    }
    let url: string;
    try {
      url = await presignS3ObjectUrl("PUT", this.bucket, key, 15 * 60, ctx);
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
