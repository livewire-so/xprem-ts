// Port of internal/providers/aws/aws.go.
//
// Web-standard AWS credential resolution, Secrets Manager and S3 REST clients.

import { getEnv, getenv } from "../../../config/config.ts";
import { Sha256, sha256Hex, bytesToHex } from "../../gostd/crypto_sha256.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { md5 } from "../../gostd/crypto_md5.ts";
import { base64StdEncode } from "../../gostd/encoding_base64.ts";
import { parseUrl } from "../../gostd/net_url.ts";
import { Cache } from "../../secretcache/secretcache.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { fields, trimSuffix, stringFromUtf8, utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano, zeroTime } from "../../gostd/time.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { errorsIs, PortError } from "../../types/errors.ts";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

export interface AwsConfig {
  region: string;
  credentials: AwsCredentials | null;
  // AWS_ENDPOINT_URL_SECRETS_MANAGER equivalent; "" means the public
  // regional endpoint.
  secretsManagerEndpoint: string;
}

// The public config fields retain the synchronous getS3Client surface.
export interface S3ClientConfig {
  region: string;
  credentials: AwsCredentials | null;
  baseEndpoint: string | null;
  usePathStyle: boolean;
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

export interface ConfiguredS3Client extends S3ClientConfig, S3Client {
  resolveCredentials(signal?: AbortSignal): Promise<{ region: string; credentials: AwsCredentials }>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer>;
    redirect?: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<Response>;

export interface SecretCacheLike {
  get(name: string): Promise<string>;
  getWithoutRecordingFailure(name: string): Promise<string>;
  fresh(name: string): Promise<string>;
  reread(name: string): Promise<string>;
  clear(): void;
}

export interface AwsTransportDeps {
  clock?: Clock;
  fetch?: FetchLike;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  // The platform supplies file access and returns null for a missing file.
  readFile?: (path: string, signal: AbortSignal) => Promise<string | Uint8Array | null>;
}

export interface AwsProviderDeps extends AwsTransportDeps {
  logPrintf?: (message: string) => void;
  resolveConfig?: () => AwsConfig | Promise<AwsConfig>;
  newSecretCache?: (
    ttlNs: bigint,
    read: (name: string) => Promise<string>,
    transient: (err: unknown) => boolean,
  ) => SecretCacheLike;
  secretAccessTimeoutNs?: bigint;
}

const secretCacheTTLNs = 5n * 60n * 1_000_000_000n;
const neverAbort = new AbortController().signal;
let deps: AwsProviderDeps = {};
let s3Client: ConfiguredS3Client | undefined;
let s3ClientError: PortError | undefined;
let secretsConfig: ReturnType<typeof makeConfigResolver> | undefined;

export function initAwsProvider(next: AwsProviderDeps): void {
  deps = next;
  s3Client = undefined;
  s3ClientError = undefined;
  secretsConfig = undefined;
  secretCache = makeSecretCache();
}

export function getS3Client(): ConfiguredS3Client {
  if (s3ClientError !== undefined) throw s3ClientError;
  try {
    return s3Client ??= createS3Client();
  } catch (err) {
    s3ClientError = configurationError(err);
    throw s3ClientError;
  }
}

export function applyS3ClientOptions(o: Pick<S3ClientConfig, "baseEndpoint" | "usePathStyle">): void {
  const baseEndpoint = getEnv("AWS_BASE_ENDPOINT");
  if (baseEndpoint !== "") {
    o.baseEndpoint = baseEndpoint;
  }
  o.usePathStyle = getEnv("AWS_S3_FORCE_PATH_STYLE") === "true";
}

// See secretcache for how long a value is served, and what happens while
// Secrets Manager does not answer.
function makeSecretCache(): SecretCacheLike {
  const factory = deps.newSecretCache;
  return factory === undefined
    ? new Cache(secretCacheTTLNs, readSecretInternal, secretReadIsTransient, deps.clock ?? systemClock, deps.logPrintf)
    : factory(secretCacheTTLNs, readSecretInternal, secretReadIsTransient);
}

let secretCache: SecretCacheLike = makeSecretCache();

// fetchSecret reads one Secrets Manager secret, memoized for
// secretCacheTTL: signing paths call it per request.
//
// It returns "" when the secret cannot be read: callers must never use
// that as a key.
export async function fetchSecret(secretName: string): Promise<string> {
  try {
    return await readSecret(secretName);
  } catch {
    return "";
  }
}

// checkSecret fails when Secrets Manager answers that the secret is not
// readable. An outage is not a failure: a later fetchSecret reads again.
// A secret with a known value passes without a read (the cache's
// getWithoutRecordingFailure), exactly as in Go.
export async function checkSecret(secretName: string): Promise<void> {
  try {
    await readSecretWithoutRecordingFailure(secretName);
  } catch (err) {
    if (!secretReadIsTransient(err)) {
      throw new PortError(
        sprintf(
          "secret %s is not readable: %v",
          secretName,
          err instanceof Error ? err.message : String(err),
        ),
        { causes: [err] },
      );
    }
  }
}

export function readSecret(secretName: string): Promise<string> {
  return secretCache.get(secretName);
}

export function readSecretWithoutRecordingFailure(
  secretName: string,
): Promise<string> {
  return secretCache.getWithoutRecordingFailure(secretName);
}

// fetchFreshSecret leaves the memo alone: a refused read would forget a
// value in use.
export async function fetchFreshSecret(secretName: string): Promise<string> {
  try {
    return await secretCache.reread(secretName);
  } catch (err) {
    (deps.logPrintf ?? console.error)(
      sprintf(
        "Failed to read secret %s: %v",
        secretName,
        err instanceof Error ? err.message : String(err),
      ),
    );
    throw err;
  }
}

// errContextDeadlineExceeded mirrors context.DeadlineExceeded for the
// transient check (identity, not message).
export const errContextDeadlineExceeded = new PortError(
  "context deadline exceeded",
  { code: "DeadlineExceeded" },
);

// AwsApiError is a Secrets Manager error answer (__type + message).
export class AwsApiError extends PortError {
  status: number;
  errorCode: string;

  constructor(status: number, errorCode: string, message: string) {
    super(message, { code: errorCode || "Error" });
    this.status = status;
    this.errorCode = errorCode;
  }
}

// AwsNetworkError is a transport failure (no answer): connection refused,
// closed, DNS — the SDK-retryable class.
export class AwsNetworkError extends PortError {}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockSize = 64;
  let keyBlock = key;
  if (keyBlock.length > blockSize) {
    const h = new Sha256();
    h.update(keyBlock);
    keyBlock = h.digest();
  }
  const inner = new Uint8Array(blockSize + data.length);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    const k = i < keyBlock.length ? keyBlock[i] : 0;
    inner[i] = k ^ 0x36;
    outerPad[i] = k ^ 0x5c;
  }
  inner.set(data, blockSize);
  const innerHash = new Sha256();
  innerHash.update(inner);
  const outer = new Uint8Array(blockSize + 32);
  outer.set(outerPad, 0);
  outer.set(innerHash.digest(), blockSize);
  const outerHash = new Sha256();
  outerHash.update(outer);
  return outerHash.digest();
}

function formatAmzDate(unixNanos: bigint): { amzDate: string; dateStamp: string } {
  const seconds = unixNanos / 1_000_000_000n;
  const rfc3339 = formatRFC3339Nano(seconds * 1_000_000_000n);
  // 2026-01-02T03:04:05Z -> 20260102T030405Z / 20260102
  const amzDate = rfc3339.replace(/[-:]/g, "");
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

// uriEncode is the SigV4 UriEncode: only the unreserved set
// (A-Za-z0-9-_.~) stays literal. encodeURIComponent would also leave
// ! ' ( ) * unescaped, which signs a different canonical query.
export function uriEncode(value: string): string {
  let out = "";
  for (const byte of utf8Bytes(value)) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) {
      out += ch;
    } else {
      out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

// signSigV4 signs one request the way the AWS SDK v4 signer does and
// returns the headers to set (Authorization, X-Amz-Date, and
// X-Amz-Security-Token when the credentials carry one). Header names in
// `headers` are lowercased for the canonical form; host and
// content-length are added by the signer as the SDK does.
export function signSigV4(input: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | Uint8Array;
  payloadHash?: string;
  service: string;
  region: string;
  credentials: AwsCredentials;
  nowNs: bigint;
}): Record<string, string> {
  if (
    input.credentials.accessKeyId === "" ||
    input.credentials.secretAccessKey === "" ||
    input.region === "" ||
    input.service === ""
  ) {
    // Signing with an empty key or scope produces a request AWS always
    // refuses; fail closed instead, as the SDK credential chain does.
    throw new PortError(
      "signSigV4: empty credentials, region, or service",
    );
  }
  const { amzDate, dateStamp } = formatAmzDate(input.nowNs);
  const parsed = new URL(input.url);
  // Header names canonicalize to lowercase; names that differ only in
  // case are one header with several values, sorted and comma-joined
  // as the SDK signer does. Values trim and collapse whitespace runs
  // to one space (strings.Fields + join).
  const headerValues = new Map<string, string[]>();
  for (const [name, value] of Object.entries(input.headers)) {
    const key = name.toLowerCase();
    const values = headerValues.get(key) ?? [];
    values.push(fields(value).join(" "));
    headerValues.set(key, values);
  }
  const canonicalHeadersMap = new Map<string, string>();
  for (const [name, values] of headerValues) {
    canonicalHeadersMap.set(name, [...values].sort().join(","));
  }
  canonicalHeadersMap.set("host", parsed.host);
  const body = typeof input.body === "string" ? utf8Bytes(input.body) : input.body;
  const bodyLength = body.length;
  if (bodyLength > 0) {
    canonicalHeadersMap.set("content-length", String(bodyLength));
  } else {
    // An empty body signs no content-length, even if the caller set
    // one: the SDK does not send the header for a zero-length body.
    canonicalHeadersMap.delete("content-length");
  }
  canonicalHeadersMap.set("x-amz-date", amzDate);
  if (input.credentials.sessionToken !== "") {
    canonicalHeadersMap.set(
      "x-amz-security-token",
      input.credentials.sessionToken,
    );
  }
  const signedHeaderNames = [...canonicalHeadersMap.keys()].sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${canonicalHeadersMap.get(name)}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalUri = input.service === "s3" ? parsed.pathname : parsed.pathname.split("/").map(uriEncode).join("/");
  const canonicalQuery = encodeQuery(parsed.searchParams);
  const payloadHash = input.payloadHash ?? sha256Hex(body);
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(utf8Bytes(canonicalRequest)),
  ].join("\n");
  let signingKey = hmacSha256(
    utf8Bytes("AWS4" + input.credentials.secretAccessKey),
    utf8Bytes(dateStamp),
  );
  signingKey = hmacSha256(signingKey, utf8Bytes(input.region));
  signingKey = hmacSha256(signingKey, utf8Bytes(input.service));
  signingKey = hmacSha256(signingKey, utf8Bytes("aws4_request"));
  const signature = bytesToHex(
    hmacSha256(signingKey, utf8Bytes(stringToSign)),
  );
  const out: Record<string, string> = {
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "X-Amz-Date": amzDate,
  };
  if (input.credentials.sessionToken !== "") {
    out["X-Amz-Security-Token"] = input.credentials.sessionToken;
  }
  return out;
}

// The Go SDK standard retryer's default sets (aws/retry
// IsErrorRetryable): these HTTP statuses, the throttling error codes,
// and the transient error codes. InternalServiceError / InternalError /
// ServiceUnavailable are NOT in the code set; they classify only via
// their 500/503 status. A 501 or 505 answer is not retryable.
const retryableHttpStatusCodes = new Set([500, 502, 503, 504]);
const retryableErrorCodes = new Set([
  // Throttling codes.
  "Throttling",
  "ThrottlingException",
  "ThrottledException",
  "RequestThrottledException",
  "TooManyRequestsException",
  "ProvisionedThroughputExceededException",
  "TransactionInProgressException",
  "RequestLimitExceeded",
  "BandwidthLimitExceeded",
  "LimitExceededException",
  "RequestThrottled",
  "SlowDown",
  "PriorRequestNotComplete",
  "EC2ThrottledException",
  // Transient codes.
  "RequestTimeout",
  "RequestTimeoutException",
  "ConnectionError",
  "RequestTimeTooSkewed",
  "RequestExpired",
  "RequestInTheFuture",
]);

// secretReadIsTransient reports a failure known to be an outage: a read
// that timed out, or one the SDK itself retries (no connection, a 5xx
// answer, throttling). Access denied or a deleted secret are answers,
// not outages.
export function secretReadIsTransient(err: unknown): boolean {
  if (errorsIs(err, errContextDeadlineExceeded)) {
    return true;
  }
  if (err instanceof AwsNetworkError) {
    return true;
  }
  if (err instanceof AwsApiError) {
    return (
      retryableHttpStatusCodes.has(err.status) ||
      retryableErrorCodes.has(err.errorCode)
    );
  }
  return false;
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

export function s3Endpoint(options: {
  region: string;
  baseEndpoint: string;
  usePathStyle: boolean;
}, bucket: string, key: string | null): { scheme: string; host: string; path: string } {
  let scheme = "https";
  let endpointHost = `s3.${options.region}.${awsDnsSuffix(options.region)}`;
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
  const bucketPath = virtualHost ? endpointPath : `${endpointPath}/${uriEncode(bucket)}`;
  const path = key === null ? bucketPath || "/" : `${bucketPath}/${escapeKeyPath(key)}`;
  return { scheme, host, path };

}

export function encodeQuery(values: Iterable<[string, string]>): string {
  return Array.from(values, ([key, value]): [string, string] => [uriEncode(key), uriEncode(value)])
    .sort(([aKey, aValue], [bKey, bValue]) => {
      if (aKey !== bKey) return aKey < bKey ? -1 : 1;
      return aValue < bValue ? -1 : aValue > bValue ? 1 : 0;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function abortable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const cleanup = () => signal.removeEventListener("abort", abort);
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }).then(
      (result) => { cleanup(); resolve(result); },
      (err: unknown) => { cleanup(); reject(err); },
    );
  });
}

async function withDeadline<T>(
  parent: AbortSignal, ms: number, run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("context deadline exceeded", "TimeoutError")), ms);
  try {
    return await abortable(signal, () => run(signal));
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", abort);
  }
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function defaultRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000;
}

function transportError(err: unknown): unknown {
  if (err instanceof Error && err.name === "TimeoutError") {
    return errContextDeadlineExceeded;
  }
  if (err instanceof TypeError) {
    return new AwsNetworkError("AWS request: network connection failed");
  }
  return err;
}

async function request(
  options: AwsTransportDeps,
  url: string,
  init: NonNullable<Parameters<FetchLike>[1]>,
  signal: AbortSignal,
): Promise<Response> {
  const send: FetchLike = options.fetch ?? ((input, params) => fetch(input, params));
  signal.throwIfAborted();
  // Redirects require endpoint re-resolution and re-signing. Never forward
  // a session or metadata token to a redirect destination.
  const response = await send(url, { ...init, redirect: "manual", signal });
  signal.throwIfAborted();
  return response;
}

const retryCapMs = 20_000;
const skewCodes = new Set(["RequestTimeTooSkewed", "RequestExpired", "RequestInTheFuture"]);

function retryAfterMs(headers: Headers, nowMs: number): number {
  const value = headers.get("retry-after") ?? headers.get("x-amz-retry-after");
  if (value === null) return 0;
  // Retry-After accepts seconds or an HTTP date. The AWS-specific header
  // accepts a millisecond delay.
  const ms = /^\d+(?:\.\d+)?$/.test(value)
    ? Number(value) * (headers.has("retry-after") ? 1000 : 1)
    : Date.parse(value) - nowMs;
  return Number.isNaN(ms) ? 0 : Math.max(0, Math.min(ms, retryCapMs));
}

async function retry<T>(
  options: AwsTransportDeps,
  signal: AbortSignal,
  attempt: (nowNs: bigint, received: (response: Response) => void) => Promise<T>,
): Promise<T> {
  const clock = options.clock ?? systemClock;
  let skewNs = 0n;
  for (let number = 1; ; number++) {
    signal.throwIfAborted();
    let headers: Headers | undefined;
    try {
      return await attempt(clock.nowWallNs() + skewNs, (response) => {
        headers = response.headers;
      });
    } catch (error) {
      signal.throwIfAborted();
      const err = transportError(error);
      if (number === 3 || !secretReadIsTransient(err)) throw err;
      const nowNs = clock.nowWallNs();
      if (err instanceof AwsApiError && skewCodes.has(err.errorCode)) {
        const serverMs = Date.parse(headers?.get("date") ?? "");
        if (Number.isFinite(serverMs)) skewNs = BigInt(serverMs) * 1_000_000n - nowNs;
      }
      // Full jitter: floor(U[0,1) * min(20s, 25ms * 2^failedAttempt)),
      // with a capped server-advertised delay as the minimum. The short
      // base and absence of the SDK's shared retry quota are divergences.
      const jitter = Math.floor((options.random ?? defaultRandom)() * 25 * 2 ** number);
      const requested = headers === undefined ? 0 : retryAfterMs(headers, Number(nowNs / 1_000_000n));
      await abortable(signal, () => (options.sleep ?? defaultSleep)(Math.max(jitter, requested), signal));
    }
  }
}

// Control responses are bounded. Successful GetObject bodies go straight
// to the caller. PutObject buffers once for retries, unlike seekable SDK
// readers, and rejects streams over 64 MiB before contacting S3.
const maxControlBytes = 8 * 1024 * 1024;
const maxUploadBytes = 64 * 1024 * 1024;

async function readBytes(
  stream: ReadableStream<Uint8Array>, signal: AbortSignal, limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await abortable(signal, () => reader.read());
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) throw new PortError(`AWS body exceeds the ${limit}-byte limit`);
      chunks.push(next.value.slice());
    }
  } catch (err) {
    // Cancellation starts immediately even if a producer's cleanup stalls.
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function responseBytes(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  return response.body === null ? new Uint8Array() : readBytes(response.body, signal, maxControlBytes);
}

function discardBody(body: ReadableStream<Uint8Array> | null): void {
  if (body !== null) void body.cancel().catch(() => {});
}

function envCredentials(): AwsCredentials | null {
  const accessKeyId = getenv("AWS_ACCESS_KEY_ID");
  const secretAccessKey = getenv("AWS_SECRET_ACCESS_KEY");
  return accessKeyId !== "" && secretAccessKey !== ""
    ? { accessKeyId, secretAccessKey, sessionToken: getenv("AWS_SESSION_TOKEN") }
    : null;
}

function redact(message: string, values: readonly string[]): string {
  for (const value of values) {
    if (value !== "") message = message.replaceAll(value, "[redacted]");
  }
  return message;
}

function credentialValues(credentials: AwsCredentials): string[] {
  return [credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken];
}

type Profile = Map<string, string>;
type CredentialResult = { credentials: AwsCredentials | null; expirationMs?: number };
type ChainConfig = AwsConfig & { expirationMs?: number };

function parseProfiles(text: string, configFile: boolean): Map<string, Profile> {
  const profiles = new Map<string, Profile>();
  let profile: Profile | undefined;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || /^[#;]/.test(trimmed)) continue;
    if (trimmed.startsWith("[")) {
      const section = /^\[([^\]]+)\]\s*(?:[#;].*)?$/.exec(trimmed)?.[1].trim();
      if (section === undefined) throw new PortError("invalid AWS shared profile section");
      const name = configFile && section !== "default" ? /^profile\s+(.+)$/.exec(section)?.[1] : section;
      profile = name === undefined ? undefined : profiles.get(name) ?? new Map();
      if (name !== undefined && profile !== undefined) profiles.set(name, profile);
      continue;
    }
    if (profile === undefined) continue;
    // Ignore nested service settings such as s3 addressing options.
    const entry = /^([\w-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (entry === null) throw new PortError("invalid AWS shared profile setting");
    let value = entry[2].replace(/\s+[;#].*$/, "").trim();
    if (/^"(.*)"$|^'(.*)'$/.test(value)) value = value.slice(1, -1);
    profile.set(entry[1].toLowerCase(), value);
  }
  return profiles;
}

async function fileText(options: AwsTransportDeps, path: string, signal: AbortSignal): Promise<string | null> {
  // Shared files and token files are available only through platform wiring.
  if (options.readFile === undefined || path === "") return null;
  try {
    const result = await options.readFile(path, signal);
    return result instanceof Uint8Array ? stringFromUtf8(result) : result;
  } catch {
    signal.throwIfAborted();
    throw new PortError("unable to read AWS configuration or token file");
  }
}

async function profilesFromFiles(options: AwsTransportDeps): Promise<{
  config: Map<string, Profile>;
  profile: (name: string) => Profile;
}> {
  const home = getenv("HOME") || getenv("USERPROFILE");
  const signal = neverAbort;
  const config = parseProfiles(await fileText(options,
    getenv("AWS_CONFIG_FILE") || (home ? `${home}/.aws/config` : ""), signal) ?? "", true);
  const credentials = parseProfiles(await fileText(options,
    getenv("AWS_SHARED_CREDENTIALS_FILE") || (home ? `${home}/.aws/credentials` : ""), signal) ?? "", false);
  return {
    config,
    profile: (name) => new Map([...(config.get(name) ?? []), ...(credentials.get(name) ?? [])]),
  };
}

function temporaryCredentials(data: Record<string, unknown>, tokenKey: string): CredentialResult {
  const { AccessKeyId, SecretAccessKey, Expiration } = data;
  const token = data[tokenKey];
  const expirationMs = typeof Expiration === "string" ? Date.parse(Expiration) : NaN;
  if (typeof AccessKeyId !== "string" || !AccessKeyId ||
      typeof SecretAccessKey !== "string" || !SecretAccessKey ||
      typeof token !== "string" || !token || !Number.isFinite(expirationMs)) {
    throw new PortError("AWS credential provider returned invalid temporary credentials");
  }
  return { credentials: { accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: token }, expirationMs };
}

function metadata<T>(
  options: AwsTransportDeps,
  url: string,
  init: NonNullable<Parameters<FetchLike>[1]>,
  decode: (text: string) => T,
  signal = neverAbort,
): Promise<T> {
  // One bounded attempt per metadata step; never fall back to IMDSv1.
  return withDeadline(signal, 1000, async (ctx) => {
    const response = await request(options, url, init, ctx);
    if (!response.ok) {
      discardBody(response.body);
      throw new PortError(`AWS metadata request failed (HTTP ${response.status})`);
    }
    return decode(stringFromUtf8(await responseBytes(response, ctx)));
  });
}

function decodeMetadataCredentials(text: string): CredentialResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new PortError("AWS metadata returned invalid credentials JSON");
  }
  if (typeof data !== "object" || data === null) {
    throw new PortError("AWS metadata returned invalid credentials JSON");
  }
  return temporaryCredentials(data as Record<string, unknown>, "Token");
}

async function containerCredentials(options: AwsTransportDeps): Promise<CredentialResult | null> {
  const relative = getenv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
  const full = getenv("AWS_CONTAINER_CREDENTIALS_FULL_URI");
  if (!relative && !full) return null;
  let url: URL;
  try {
    if (relative && (!relative.startsWith("/") || relative.startsWith("//"))) {
      throw new PortError("");
    }
    url = relative ? new URL("http://169.254.170.2" + relative) : new URL(full);
    const allowedHttp = ["localhost", "[::1]", "169.254.170.2", "169.254.170.23", "[fd00:ec2::23]"].includes(url.hostname)
      || /^127\./.test(url.hostname) && /^\d+(\.\d+){3}$/.test(url.hostname);
    if (url.username || url.password || url.hash ||
        (relative && url.origin !== "http://169.254.170.2") ||
        !(url.protocol === "https:" || (url.protocol === "http:" && allowedHttp))) {
      throw new PortError("");
    }
  } catch {
    throw new PortError("invalid AWS container credentials endpoint");
  }
  const tokenPath = getenv("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE");
  const token = tokenPath
    ? await fileText(options, tokenPath, neverAbort)
    : getenv("AWS_CONTAINER_AUTHORIZATION_TOKEN");
  if (token === null || /[\r\n]/.test(token.trim())) {
    throw new PortError("AWS container authorization token is unavailable or invalid");
  }
  try {
    return await metadata(options, url.href, { headers: token.trim() ? { Authorization: token.trim() } : {} }, decodeMetadataCredentials);
  } catch {
    throw new PortError("AWS container credentials could not be loaded");
  }
}

async function instanceCredentials(options: AwsTransportDeps, region: string): Promise<{
  result: CredentialResult; region: string;
}> {
  const unavailable = { result: { credentials: null }, region };
  if (getenv("AWS_EC2_METADATA_DISABLED").toLowerCase() === "true") return unavailable;
  const base = "http://169.254.169.254/latest";
  let token: string;
  try {
    token = await metadata(options, `${base}/api/token`, {
      method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
    }, (text) => text.trim());
    if (token === "") return unavailable;
  } catch {
    return unavailable;
  }
  const headers = { "X-aws-ec2-metadata-token": token };
  const rolePath = `${base}/meta-data/iam/security-credentials/`;
  let result: CredentialResult = unavailable.result;
  try {
    const role = await metadata(options, rolePath, { headers }, (text) => text.trim());
    if (/^[\w+=,.@-]+$/.test(role)) {
      result = await metadata(options, rolePath + uriEncode(role), { headers }, decodeMetadataCredentials);
    }
  } catch {
    // IMDS is the last best-effort source in the default chain.
  }
  if (!region) {
    try {
      const resolved = await metadata(options, `${base}/meta-data/placement/region`, { headers }, (text) => text.trim());
      if (validRegion(resolved)) region = resolved;
    } catch {
      // A caller that needs a signing region reports the missing region.
    }
  }
  return { result, region };
}

function validRegion(region: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(region);
}

function awsDnsSuffix(region: string): string {
  return region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
}

interface XmlElement {
  name: string;
  text: string;
  children: XmlElement[];
}

function invalidXml(): PortError {
  return new PortError("invalid AWS XML response");
}

function decodeXmlText(text: string): string {
  if (/&(?![^&<>;]+;)|[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw invalidXml();
  return text.replace(/&([^&<>;]+);/g, (_match, entity: string) => {
    switch (entity) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
    }
    const point = /^#x[\da-f]+$/i.test(entity) ? Number.parseInt(entity.slice(2), 16)
      : /^#\d+$/.test(entity) ? Number(entity.slice(1)) : NaN;
    if (!(point === 9 || point === 10 || point === 13 ||
          (point >= 32 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) ||
          (point >= 0x10000 && point <= 0x10ffff))) throw invalidXml();
    return String.fromCodePoint(point);
  });
}

// A bounded document parser for S3 and STS shapes, with exact nesting,
// namespaces on element names, and no DTD or external entities.
function parseXml(document: string): XmlElement {
  const xml = document.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const tokens = /<\?xml\s+[^?]*\?>|<!--(?:(?!--)[\s\S])*-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/[A-Za-z_][\w.:-]*\s*>|<[A-Za-z_][\w.:-]*(?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy;
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let offset = 0;
  while (offset < xml.length) {
    const next = tokens.exec(xml);
    if (next === null) throw invalidXml();
    const token = next[0];
    const position = offset;
    offset = tokens.lastIndex;
    const parent = stack.at(-1);
    if (token.startsWith("<?")) {
      if (position !== 0) throw invalidXml();
    } else if (token.startsWith("<!--")) {
      continue;
    } else if (token.startsWith("<![CDATA[")) {
      if (parent === undefined) throw invalidXml();
      parent.text += token.slice(9, -3);
    } else if (token.startsWith("</")) {
      if (stack.pop()?.name !== token.slice(2, -1).trim()) throw invalidXml();
    } else if (token.startsWith("<")) {
      const name = token.slice(1).split(/[\s/>]/, 1)[0];
      const element = { name, text: "", children: [] };
      if (parent !== undefined) parent.children.push(element);
      else if (root !== undefined) throw invalidXml();
      else root = element;
      if (!token.endsWith("/>")) stack.push(element);
      if (stack.length > 64) throw invalidXml();
    } else if (parent !== undefined) {
      if (token.includes("]]>")) throw invalidXml();
      parent.text += decodeXmlText(token);
    } else if (token.trim() !== "") {
      throw invalidXml();
    }
  }
  if (root === undefined || stack.length) throw invalidXml();
  return root;
}

function xmlName(element: XmlElement): string {
  return element.name.split(":").at(-1) ?? "";
}

function xmlChildren(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter((child) => xmlName(child) === name);
}

function xmlField(element: XmlElement, name: string): string {
  const fields = xmlChildren(element, name);
  if (fields.length > 1 || fields[0]?.children.length) throw invalidXml();
  return fields[0]?.text ?? "";
}

function xmlError(response: Response, xml: XmlElement | undefined, sensitive: string[]): AwsApiError {
  if (xml !== undefined && xmlName(xml) === "ErrorResponse") xml = xmlChildren(xml, "Error")[0];
  const rawCode = xml !== undefined && xmlName(xml) === "Error" ? xmlField(xml, "Code").trim() : "";
  const code = /^[\w.-]+$/.test(rawCode) ? rawCode : "";
  const message = xml !== undefined && xmlName(xml) === "Error" ? xmlField(xml, "Message") : "";
  const fallback = `AWS request failed (HTTP ${response.status})`;
  // An embedded CopyObject error can be retryable despite HTTP 200.
  const status = response.ok && (rawCode === "InternalError" || rawCode === "ServiceUnavailable") ? 500 : response.status;
  return new AwsApiError(status, code, redact(code ? `${code}: ${message || fallback}` : fallback, sensitive));
}

async function parseResponseError(response: Response, signal: AbortSignal, sensitive: string[]): Promise<AwsApiError> {
  const body = stringFromUtf8(await responseBytes(response, signal));
  try {
    return xmlError(response, parseXml(body), sensitive);
  } catch {
    return xmlError(response, undefined, sensitive);
  }
}

async function stsCredentials(
  options: AwsTransportDeps, region: string, form: URLSearchParams, source: AwsCredentials | null,
): Promise<CredentialResult> {
  const action = form.get("Action") ?? "";
  const signingRegion = region || "us-east-1";
  if (!validRegion(signingRegion)) throw new PortError("invalid AWS STS region");
  const url = `https://sts.${signingRegion}.${awsDnsSuffix(signingRegion)}/`;
  form.set("Version", "2011-06-15");
  const body = form.toString();
  const sensitive = source === null ? [form.get("WebIdentityToken") ?? ""] : credentialValues(source);
  return withDeadline(neverAbort, 10_000, (signal) => retry(options, signal, async (nowNs, received) => {
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    if (source !== null) {
      Object.assign(headers, signSigV4({
        method: "POST", url, headers, body, service: "sts", region: signingRegion, credentials: source, nowNs,
      }));
    }
    const response = await request(options, url, { method: "POST", headers, body }, signal);
    received(response);
    if (!response.ok) throw await parseResponseError(response, signal, sensitive);
    const root = parseXml(stringFromUtf8(await responseBytes(response, signal)));
    const result = xmlChildren(root, action + "Result")[0];
    const credentials = result && xmlChildren(result, "Credentials")[0];
    if (xmlName(root) !== action + "Response" || credentials === undefined) throw invalidXml();
    return temporaryCredentials({
      AccessKeyId: xmlField(credentials, "AccessKeyId"),
      SecretAccessKey: xmlField(credentials, "SecretAccessKey"),
      SessionToken: xmlField(credentials, "SessionToken"),
      Expiration: xmlField(credentials, "Expiration"),
    }, "SessionToken");
  }));
}

async function webIdentity(
  options: AwsTransportDeps, path: string, arn: string, session: string, region: string,
): Promise<CredentialResult> {
  if (!path || !arn) throw new PortError("AWS web identity requires a token file and role ARN");
  const token = (await fileText(options, path, neverAbort))?.trim();
  if (!token) throw new PortError("AWS web identity token file is unavailable or empty");
  return stsCredentials(options, region, new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity", RoleArn: arn,
    RoleSessionName: session || "web-identity", WebIdentityToken: token,
  }), null);
}

async function defaultConfig(
  options: AwsProviderDeps,
  selectedEnv: AwsCredentials | null,
  override?: () => Promise<AwsCredentials | null>,
): Promise<ChainConfig> {
  // Use the raw SDK env keys so the application default cannot mask a
  // profile or IMDS region. A missing resolved region fails at signing.
  const envRegion = getenv("AWS_REGION") || getenv("AWS_DEFAULT_REGION");
  const secretsManagerEndpoint = getenv("AWS_ENDPOINT_URL_SECRETS_MANAGER");
  const webTokenFile = getenv("AWS_WEB_IDENTITY_TOKEN_FILE");
  if (selectedEnv !== null && envRegion) {
    return { region: envRegion, secretsManagerEndpoint, credentials: selectedEnv };
  }
  const name = getenv("AWS_PROFILE") || getenv("AWS_DEFAULT_PROFILE") || "default";
  const profiles = await profilesFromFiles(options);
  let region = envRegion || profiles.config.get(name)?.get("region") || "";
  const config = (result: CredentialResult): ChainConfig => ({ region, secretsManagerEndpoint, ...result });

  async function fromProfile(name: string, visited: ReadonlySet<string>): Promise<CredentialResult | null> {
    if (visited.has(name) || visited.size >= 20) throw new PortError("invalid AWS source_profile chain");
    const profile = profiles.profile(name);
    if ([...profile.keys()].some((key) => key.startsWith("sso_"))) {
      // The headless port has no SSO device flow or cached SSO session loader.
      throw new PortError("AWS SSO profiles are unsupported");
    }
    const arn = profile.get("role_arn");
    const webFile = profile.get("web_identity_token_file");
    if (webFile) return webIdentity(options, webFile, arn ?? "", profile.get("role_session_name") ?? "", region);
    const accessKeyId = profile.get("aws_access_key_id");
    const secretAccessKey = profile.get("aws_secret_access_key");
    const staticKeys = accessKeyId && secretAccessKey
      ? { accessKeyId, secretAccessKey, sessionToken: profile.get("aws_session_token") ?? "" } : null;
    if (arn) {
      if (profile.has("mfa_serial")) throw new PortError("AWS assume-role profile feature mfa_serial is unsupported");
      const sourceName = profile.get("source_profile");
      const sourceType = profile.get("credential_source");
      if (sourceName && sourceType) throw new PortError("AWS assume-role profile specifies two credential sources");
      let source: AwsCredentials | null = null;
      if (sourceName) {
        source = sourceName === name && staticKeys !== null ? staticKeys
          : (await fromProfile(sourceName, new Set([...visited, name])))?.credentials ?? null;
      } else if (sourceType === "Environment") {
        source = envCredentials();
      } else if (sourceType === "EcsContainer") {
        source = (await containerCredentials(options))?.credentials ?? null;
      } else if (sourceType === "Ec2InstanceMetadata") {
        const instance = await instanceCredentials(options, region);
        source = instance.result.credentials;
        region = instance.region;
      } else if (sourceType) {
        throw new PortError("AWS assume-role profile credential_source is unsupported");
      }
      if (source === null) throw new PortError("AWS assume-role profile has no usable source credentials");
      const form = new URLSearchParams({
        Action: "AssumeRole", RoleArn: arn, RoleSessionName: profile.get("role_session_name") || "assume-role",
      });
      const externalID = profile.get("external_id");
      const duration = profile.get("duration_seconds");
      if (externalID) form.set("ExternalId", externalID);
      if (duration) form.set("DurationSeconds", duration);
      return stsCredentials(options, region, form, source);
    }
    if (profile.has("credential_process")) {
      throw new PortError("AWS profile feature credential_process is unsupported");
    }
    return staticKeys === null ? null : { credentials: staticKeys };
  }

  if (selectedEnv !== null) return config({ credentials: selectedEnv });
  if (override !== undefined) return config({ credentials: await override() });
  if (webTokenFile) {
    return config(await webIdentity(options, webTokenFile, getenv("AWS_ROLE_ARN"), getenv("AWS_ROLE_SESSION_NAME"), region));
  }
  const result = await fromProfile(name, new Set()) ?? await containerCredentials(options);
  if (result !== null) return config(result);
  const instance = await instanceCredentials(options, region);
  region = instance.region;
  return config(instance.result);
}

function makeConfigResolver(
  options: AwsProviderDeps,
  staticS3: AwsCredentials | null = null,
  override?: () => Promise<AwsCredentials | null>,
): (signal?: AbortSignal) => Promise<AwsConfig> {
  let cached: { config: AwsConfig; refreshAt?: bigint } | undefined;
  let flight: Promise<AwsConfig> | undefined;
  const clock = options.clock ?? systemClock;
  return async (signal = neverAbort) => {
    signal.throwIfAborted();
    if (cached !== undefined && (cached.refreshAt === undefined || clock.nowMonotonicNs() < cached.refreshAt)) {
      return cached.config;
    }
    // Cancellation only detaches the waiter. Shared network providers
    // have their own deadlines and can complete for other waiters.
    flight ??= Promise.resolve().then(async () => {
      const config: ChainConfig = options.resolveConfig
        ? await options.resolveConfig()
        : await defaultConfig(options, staticS3 ?? envCredentials(), override);
      const resolved = staticS3 === null ? config : {
        ...config, credentials: staticS3, region: getenv("AWS_REGION") || config.region,
      };
      if (resolved.expirationMs !== undefined) {
        const now = clock.now();
        const remaining = BigInt(resolved.expirationMs) * 1_000_000n - now.wallNs;
        if (remaining <= 0n) throw new PortError("AWS credential provider returned expired credentials");
        // Refresh up to 60 seconds early, or halfway through a shorter
        // lifetime. The paired sample keeps refresh stable across wall steps.
        const window = 60n * 1_000_000_000n;
        cached = { config: resolved, refreshAt: now.monotonicNs + remaining - (remaining >= 2n * window ? window : remaining / 2n) };
      } else if (resolved.credentials !== null && override === undefined && options.resolveConfig === undefined) {
        cached = { config: resolved };
      }
      return resolved;
    }).finally(() => { flight = undefined; });
    const pending = flight;
    return abortable(signal, () => pending);
  };
}

function configurationError(err: unknown): PortError {
  const message = err instanceof Error ? err.message : "AWS configuration could not be resolved";
  return new PortError(`error loading AWS configuration: ${message}`, { causes: [err] });
}

async function loadConfig(
  resolve: ReturnType<typeof makeConfigResolver>, signal?: AbortSignal,
): Promise<AwsConfig> {
  try {
    return await resolve(signal);
  } catch (err) {
    signal?.throwIfAborted();
    throw configurationError(err);
  }
}

async function readSecretInternal(secretName: string): Promise<string> {
  const options = deps;
  const config = await loadConfig(secretsConfig ??= makeConfigResolver(options));
  if (config.credentials === null || !validRegion(config.region)) {
    throw new PortError("error loading AWS configuration: no credentials or region resolved");
  }
  const credentials = config.credentials;
  const rawEndpoint = config.secretsManagerEndpoint ||
    `https://secretsmanager.${config.region}.${awsDnsSuffix(config.region)}/`;
  let url: string;
  try {
    const endpoint = new URL(rawEndpoint);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash) throw new PortError("");
    endpoint.pathname = endpoint.pathname.replace(/\/?$/, "/");
    url = endpoint.href;
  } catch {
    throw new PortError("invalid AWS Secrets Manager endpoint");
  }
  const body = JSON.stringify({ SecretId: secretName });
  const timeout = Number((options.secretAccessTimeoutNs ?? 10n * 1_000_000_000n) / 1_000_000n);
  try {
    return await withDeadline(neverAbort, timeout, (signal) => retry(options, signal, async (nowNs, received) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "secretsmanager.GetSecretValue",
      };
      Object.assign(headers, signSigV4({
        method: "POST", url, headers, body, service: "secretsmanager", region: config.region, credentials, nowNs,
      }));
      const response = await request(options, url, { method: "POST", headers, body }, signal);
      received(response);
      const bytes = await responseBytes(response, signal);
      let parsed: Record<string, unknown> = {};
      try {
        const payload: unknown = jsonUnmarshal(bytes);
        if (typeof payload === "object" && payload !== null) parsed = payload as Record<string, unknown>;
      } catch {
        if (response.ok) throw new PortError("Secrets Manager returned invalid JSON");
      }
      if (!response.ok) {
        const type = typeof parsed["__type"] === "string" ? parsed["__type"].split("#").at(-1) ?? "" : "";
        const detail = parsed["message"] ?? parsed["Message"];
        const sensitive = credentialValues(credentials);
        if (typeof parsed["SecretString"] === "string") sensitive.push(parsed["SecretString"]);
        const code = /^[\w.-]+$/.test(type) ? type : "";
        const message = redact(typeof detail === "string" ? detail : code || `HTTP ${response.status}`, sensitive);
        throw new AwsApiError(response.status, code, message);
      }
      const secret = parsed["SecretString"];
      if (typeof secret !== "string" || secret === "") throw new PortError("the secret has no SecretString");
      return secret;
    }));
  } catch (err) {
    throw transportError(err);
  }
}

export function createS3Client(
  overrides: AwsTransportDeps = {},
  credentialsProvider?: () => Promise<AwsCredentials | null>,
): ConfiguredS3Client {
  const options: AwsProviderDeps = { ...deps, ...overrides };
  const accessKeyId = getEnv("AWS_ACCESS_KEY_ID");
  const secretAccessKey = getEnv("AWS_SECRET_ACCESS_KEY");
  // The explicit Go S3 static provider drops the env session token.
  const staticKeys = accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken: "" } : null;
  const explicitRegion = getenv("AWS_REGION");
  const config: S3ClientConfig = {
    region: explicitRegion || getenv("AWS_DEFAULT_REGION"),
    credentials: staticKeys,
    baseEndpoint: null,
    usePathStyle: false,
  };
  applyS3ClientOptions(config);
  // Preserve the synchronous config fields when the composition root
  // provides immediate config. Async config is shared and applied at use.
  if (options.resolveConfig !== undefined) {
    const supplied = options.resolveConfig();
    if ("then" in supplied) {
      void supplied.catch(() => {});
    } else {
      config.region = explicitRegion || supplied.region;
      config.credentials = staticKeys ?? supplied.credentials;
    }
    options.resolveConfig = async () => {
      const resolved = await supplied;
      return { ...resolved, region: explicitRegion || resolved.region };
    };
  }
  const resolve = makeConfigResolver(options, staticKeys, credentialsProvider);

  async function resolveCredentials(signal?: AbortSignal): Promise<{ region: string; credentials: AwsCredentials }> {
    const resolved = await loadConfig(resolve, signal);
    config.region = resolved.region;
    config.credentials = resolved.credentials;
    if (resolved.credentials === null) {
      throw new PortError("no AWS credentials available: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY or wire a credentials provider");
    }
    return { region: resolved.region, credentials: resolved.credentials };
  }

  async function send<T>(
    signal: AbortSignal, method: string, bucket: string, key: string | null,
    consume: (response: Response, sensitive: string[]) => Promise<T>,
    params: [string, string][] = [], requestHeaders: Record<string, string> = {},
    body?: Uint8Array<ArrayBuffer>,
  ): Promise<T> {
    if (!bucket) throw new PortError("input member Bucket must not be empty");
    if (key === "") throw new PortError("input member Key must not be empty");
    const { region, credentials } = await resolveCredentials(signal);
    if (!validRegion(region)) throw new PortError("s3: region is not set or invalid (AWS_REGION)");
    const endpoint = s3Endpoint({ region, baseEndpoint: config.baseEndpoint ?? "", usePathStyle: config.usePathStyle }, bucket, key);
    const query = encodeQuery(params);
    const url = `${endpoint.scheme}://${endpoint.host}${endpoint.path}${query === "" ? "" : "?" + query}`;
    // WHATWG URL path normalization would silently address a different
    // object for dot segments. Such keys require a raw-target transport.
    if (new URL(url).pathname !== endpoint.path) throw new PortError("S3 path cannot be represented by fetch");
    const bytes = body ?? new Uint8Array();
    // Sign the SHA-256 of the exact bytes sent. PutObject has already
    // buffered its stream so retries can reuse both hash and bytes.
    const payloadHash = sha256Hex(bytes);
    const sensitive = credentialValues(credentials);
    return retry(options, signal, async (nowNs, received) => {
      const headers = { ...requestHeaders, "X-Amz-Content-Sha256": payloadHash };
      Object.assign(headers, signSigV4({ method, url, headers, body: bytes, payloadHash, service: "s3", region, credentials, nowNs }));
      const response = await request(options, url, { method, headers, body }, signal);
      received(response);
      if (method === "HEAD" && response.status === 404) {
        discardBody(response.body);
        throw new S3NotFoundError("NotFound", { code: "NotFound" });
      }
      if (!response.ok) {
        const err = await parseResponseError(response, signal, sensitive);
        if (method === "GET" && key !== null && err.errorCode === "NoSuchKey") {
          throw new S3NoSuchKeyError(err.message, { code: err.code, causes: [err] });
        }
        throw err;
      }
      return consume(response, sensitive);
    });
  }

  async function document(
    response: Response, signal: AbortSignal, sensitive: string[], root: string,
  ): Promise<XmlElement> {
    const xml = parseXml(stringFromUtf8(await responseBytes(response, signal)));
    // CopyObject can send an Error document after sending HTTP 200.
    if (xmlName(xml) === "Error") throw xmlError(response, xml, sensitive);
    if (xmlName(xml) !== root) throw invalidXml();
    return xml;
  }

  async function ignoreBody(response: Response): Promise<void> {
    discardBody(response.body);
  }

  return {
    get region() { return config.region; },
    get credentials() { return config.credentials; },
    get baseEndpoint() { return config.baseEndpoint; },
    set baseEndpoint(value) { config.baseEndpoint = value; },
    get usePathStyle() { return config.usePathStyle; },
    set usePathStyle(value) { config.usePathStyle = value; },
    resolveCredentials,
    headObject: (signal, bucket, key) => send(signal, "HEAD", bucket, key, ignoreBody),
    getObject: (signal, bucket, key) => send(signal, "GET", bucket, key, async (response) => {
      const lastModified = Date.parse(response.headers.get("Last-Modified") ?? "");
      const lastModifiedNs = Number.isFinite(lastModified) ? BigInt(lastModified) * 1_000_000n : zeroTime;
      const body = response.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      return { body, lastModifiedNs };
    }),
    async putObject(signal, bucket, key, body) {
      try {
        const bytes = await readBytes(body, signal, maxUploadBytes);
        await send(signal, "PUT", bucket, key, ignoreBody, [], {}, bytes);
      } catch (err) {
        discardBody(body);
        throw err;
      }
    },
    deleteObject: (signal, bucket, key) => send(signal, "DELETE", bucket, key, ignoreBody),
    async deleteObjects(signal, bucket, keys) {
      const entries = keys.map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`).join("");
      const body = utf8Bytes(`<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${entries}<Quiet>true</Quiet></Delete>`);
      const bytes = new Uint8Array(body);
      return send(signal, "POST", bucket, null, async (response, sensitive) => {
        const xml = await document(response, signal, sensitive, "DeleteResult");
        return xmlChildren(xml, "Error").map((error) => ({
          key: xmlField(error, "Key"),
          code: redact(xmlField(error, "Code"), sensitive),
          message: redact(xmlField(error, "Message"), sensitive),
        }));
      }, [["delete", ""]], { "Content-Type": "application/xml", "Content-MD5": base64StdEncode(md5(bytes)) }, bytes);
    },
    async copyObject(signal, bucket, copySource, key) {
      await send(signal, "PUT", bucket, key, async (response, sensitive) => {
        await document(response, signal, sensitive, "CopyObjectResult");
      }, [], { "X-Amz-Copy-Source": copySource });
    },
    listObjectsV2: (signal, bucket, prefix, delimiter, continuationToken) => {
      const params: [string, string][] = [["list-type", "2"], ["prefix", prefix]];
      if (delimiter !== "") params.push(["delimiter", delimiter]);
      if (continuationToken) params.push(["continuation-token", continuationToken]);
      return send(signal, "GET", bucket, null, async (response, sensitive) => {
        const xml = await document(response, signal, sensitive, "ListBucketResult");
        const truncated = xmlField(xml, "IsTruncated").trim();
        const token = xmlField(xml, "NextContinuationToken");
        if ((truncated === "true" && !token) || !["", "true", "false"].includes(truncated)) throw invalidXml();
        return {
          keys: xmlChildren(xml, "Contents").map((object) => xmlField(object, "Key")),
          commonPrefixes: xmlChildren(xml, "CommonPrefixes").map((common) => xmlField(common, "Prefix")),
          nextContinuationToken: truncated === "false" ? null : token || null,
        };
      }, params);
    },
  };
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;");
}
