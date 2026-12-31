// Port of internal/providers/aws/aws.go.
//
// No AWS SDK dependency is added: SigV4 signing is implemented here (pure
// HMAC-SHA256, verified against the Go SDK signer) and Secrets Manager is
// called over its JSON REST API through the fetch seam. The S3 data-plane
// client sits behind the S3Client seam (construction/config resolution
// ported; object operations belong to the objectstore shard).
// TODO(port): AWS credential chain beyond static env keys (shared
// config/credentials files, profile, IMDS/ECS/EKS role providers) and
// region resolution beyond AWS_REGION/AWS_DEFAULT_REGION, behind the
// resolveConfig seam (stage-5 integration)
// TODO(port): S3 object operations behind the S3Client seam (SigV4-signed
// REST), or a recorded dependency decision for an AWS SDK
// TODO(port): SDK retry with backoff for Secrets Manager reads; this
// port makes a single attempt and only classifies failures the way the
// Go standard retryer would (secretReadIsTransient)

import { getEnv } from "../../../config/config.ts";
import { Sha256, sha256Hex } from "../../gostd/crypto_sha256.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { bytesToHex } from "../../gostd/crypto_sha256.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { fields, stringFromUtf8, utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano } from "../../gostd/time.ts";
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

// S3Client is the s3.Client surface this package hands out: resolved
// config plus the client options applyS3ClientOptions sets.
export interface S3Client {
  region: string;
  credentials: AwsCredentials | null;
  baseEndpoint: string | null;
  usePathStyle: boolean;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<Response>;

// SecretCacheLike mirrors internal/secretcache.Cache (that shard has not
// landed in this base). The composition root may inject the real cache
// via initAwsProvider's newSecretCache factory; the default is a local
// implementation of the secretcache contract (memo, failure pause,
// stale-on-transient, failure logs), never a silent direct read.
// TODO(port): replace the local default with internal/secretcache once
// that shard lands (stage-5 integration)
export interface SecretCacheLike {
  get(name: string): Promise<string>;
  getWithoutRecordingFailure(name: string): Promise<string>;
  fresh(name: string): Promise<string>;
  reread(name: string): Promise<string>;
  clear(): void;
}

export interface AwsProviderDeps {
  clock?: Clock;
  fetch?: FetchLike;
  logPrintf?: (message: string) => void;
  // LoadDefaultConfig seam: resolves region/credentials/endpoints.
  // Default reads the env keys below through config.getEnv.
  resolveConfig?: () => AwsConfig;
  newSecretCache?: (
    ttlNs: bigint,
    read: (name: string) => Promise<string>,
    transient: (err: unknown) => boolean,
  ) => SecretCacheLike;
  // Test seam mirroring Go's secretAccessTimeout variable (nanoseconds).
  secretAccessTimeoutNs?: bigint;
}

const secretCacheTTLNs = 5n * 60n * 1_000_000_000n;
let secretAccessTimeoutNs = 10n * 1_000_000_000n;

let deps: {
  clock: Clock;
  fetch: FetchLike;
  logPrintf: (message: string) => void;
  resolveConfig: (() => AwsConfig) | null;
  newSecretCache: ((ttlNs: bigint, read: (name: string) => Promise<string>, transient: (err: unknown) => boolean) => SecretCacheLike) | null;
} = {
  clock: systemClock,
  fetch: (input, init) => fetch(input, init),
  logPrintf: (message) => console.error(message),
  resolveConfig: null,
  newSecretCache: null,
};

export function initAwsProvider(next: AwsProviderDeps): void {
  deps = {
    clock: next.clock ?? systemClock,
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    logPrintf: next.logPrintf ?? ((message) => console.error(message)),
    resolveConfig: next.resolveConfig ?? null,
    newSecretCache: next.newSecretCache ?? null,
  };
  // Restore the Go default when the seam does not override it: a test
  // that shortened the timeout must not leak into the next composition.
  secretAccessTimeoutNs =
    next.secretAccessTimeoutNs ?? 10n * 1_000_000_000n;
  s3Client = null;
  s3ClientErr = null;
  s3ClientInitialized = false;
  secretCache = makeSecretCache();
}

function defaultResolveConfig(): AwsConfig {
  const accessKey = getEnv("AWS_ACCESS_KEY_ID");
  const secretKey = getEnv("AWS_SECRET_ACCESS_KEY");
  return {
    region: getEnv("AWS_REGION") || getEnv("AWS_DEFAULT_REGION"),
    credentials:
      accessKey !== "" && secretKey !== ""
        ? {
            accessKeyId: accessKey,
            secretAccessKey: secretKey,
            sessionToken: getEnv("AWS_SESSION_TOKEN"),
          }
        : null,
    secretsManagerEndpoint: getEnv("AWS_ENDPOINT_URL_SECRETS_MANAGER"),
  };
}

function resolveConfig(): AwsConfig {
  return deps.resolveConfig !== null
    ? deps.resolveConfig()
    : defaultResolveConfig();
}

let s3Client: S3Client | null = null;
let s3ClientErr: PortError | null = null;
let s3ClientInitialized = false;

export function getS3Client(): S3Client {
  if (!s3ClientInitialized) {
    s3ClientInitialized = true;
    try {
      // Go: LoadDefaultConfig with WithRegion(AWS_REGION) and, when both
      // static keys are set, a static credentials provider.
      const cfg = resolveConfig();
      // Go's static credentials provider for S3 carries only the access
      // key pair: a session token in the environment is dropped, not
      // signed with. (Secrets Manager reads resolve config separately
      // and keep the token, as LoadDefaultConfig does.)
      const staticAccessKey = getEnv("AWS_ACCESS_KEY_ID");
      const staticSecretKey = getEnv("AWS_SECRET_ACCESS_KEY");
      const credentials =
        staticAccessKey !== "" && staticSecretKey !== ""
          ? {
              accessKeyId: staticAccessKey,
              secretAccessKey: staticSecretKey,
              sessionToken: "",
            }
          : cfg.credentials;
      const client: S3Client = {
        region: getEnv("AWS_REGION") || cfg.region,
        credentials,
        baseEndpoint: null,
        usePathStyle: false,
      };
      applyS3ClientOptions(client);
      s3Client = client;
    } catch (err) {
      s3ClientErr = new PortError(
        sprintf(
          "error loading AWS configuration: %v",
          err instanceof Error ? err.message : String(err),
        ),
        { causes: [err] },
      );
    }
  }
  if (s3ClientErr !== null) {
    throw s3ClientErr;
  }
  return s3Client as S3Client;
}

export function applyS3ClientOptions(o: S3Client): void {
  const baseEndpoint = getEnv("AWS_BASE_ENDPOINT");
  if (baseEndpoint !== "") {
    o.baseEndpoint = baseEndpoint;
  }
  o.usePathStyle = getEnv("AWS_S3_FORCE_PATH_STYLE") === "true";
}

// See secretcache for how long a value is served, and what happens while
// Secrets Manager does not answer.
function makeSecretCache(): SecretCacheLike {
  if (deps.newSecretCache !== null) {
    return deps.newSecretCache(
      secretCacheTTLNs,
      readSecretInternal,
      secretReadIsTransient,
    );
  }
  return newDefaultSecretCache(
    secretCacheTTLNs,
    readSecretInternal,
    secretReadIsTransient,
    () => deps.clock.nowWallNs(),
    (message) => deps.logPrintf(message),
  );
}

// newDefaultSecretCache is a local implementation of the
// internal/secretcache contract (that shard has not landed in this
// base), so the default composition memoizes exactly like Go instead
// of silently reading through on every call:
// - a known value is served for the TTL, then served at once while one
//   background refresh runs;
// - a transient refresh failure keeps the last value (retry after the
//   pause), a non-transient one drops it;
// - an unknown secret is read once for all concurrent callers
//   (singleflight), and its failure is answered to every caller until
//   the retry pause ends;
// - reads of one secret never overlap (per-name lock);
// - every failed settle logs, as secretcache does.
// TODO(port): delete this stand-in and inject internal/secretcache
// once that shard lands (stage-5 integration)
const secretCacheRetryPauseNs = 10n * 1_000_000_000n;

function newDefaultSecretCache(
  ttlNs: bigint,
  read: (name: string) => Promise<string>,
  transient: (err: unknown) => boolean,
  nowNs: () => bigint,
  logPrintf: (message: string) => void,
): SecretCacheLike {
  interface Entry {
    value: string;
    refreshAtNs: bigint;
    refreshing: boolean;
  }
  const entries = new Map<string, Entry>();
  const failures = new Map<string, { err: unknown; retryAtNs: bigint }>();
  const flights = new Map<string, Promise<string>>();
  const readLocks = new Map<string, Promise<void>>();

  async function withReadLock<T>(
    name: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = readLocks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    readLocks.set(name, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (readLocks.get(name) === chained) {
        readLocks.delete(name);
      }
    }
  }

  // settle makes one read and records its outcome; the caller holds
  // the secret's read lock.
  async function settle(name: string): Promise<string> {
    const known = entries.get(name);
    let value: string;
    try {
      value = await read(name);
    } catch (err) {
      if (known === undefined) {
        logPrintf(
          sprintf(
            "Failed to read secret %s: %v",
            name,
            err instanceof Error ? err.message : String(err),
          ),
        );
      } else if (transient(err)) {
        logPrintf(
          sprintf(
            "Failed to read secret %s, its last value stays in use: %v",
            name,
            err instanceof Error ? err.message : String(err),
          ),
        );
        entries.set(name, {
          value: known.value,
          refreshAtNs: nowNs() + secretCacheRetryPauseNs,
          refreshing: false,
        });
      } else {
        logPrintf(
          sprintf(
            "Failed to read secret %s, its last value is dropped: %v",
            name,
            err instanceof Error ? err.message : String(err),
          ),
        );
        entries.delete(name);
      }
      throw err;
    }
    entries.set(name, {
      value,
      refreshAtNs: nowNs() + ttlNs,
      refreshing: false,
    });
    failures.delete(name);
    return value;
  }

  return {
    async get(name: string): Promise<string> {
      const known = entries.get(name);
      if (known !== undefined) {
        if (nowNs() >= known.refreshAtNs && !known.refreshing) {
          known.refreshing = true;
          void withReadLock(name, async () => {
            // Refresh only if no other read settled it meanwhile.
            if (entries.get(name) === known) {
              await settle(name).catch(() => "");
            }
          });
        }
        return known.value;
      }
      const existing = flights.get(name);
      if (existing !== undefined) {
        return existing;
      }
      const flight = withReadLock(name, async () => {
        const settled = entries.get(name);
        if (settled !== undefined) {
          return settled.value;
        }
        const failure = failures.get(name);
        if (failure !== undefined && nowNs() < failure.retryAtNs) {
          throw failure.err;
        }
        // Counted from the start of the read: one that timed out has
        // already made its callers wait.
        const retryAtNs = nowNs() + secretCacheRetryPauseNs;
        try {
          return await settle(name);
        } catch (err) {
          failures.set(name, { err, retryAtNs });
          throw err;
        }
      });
      flights.set(name, flight);
      try {
        return await flight;
      } finally {
        if (flights.get(name) === flight) {
          flights.delete(name);
        }
      }
    },
    async getWithoutRecordingFailure(name: string): Promise<string> {
      const known = entries.get(name);
      if (known !== undefined) {
        return known.value;
      }
      return withReadLock(name, async () => {
        const settled = entries.get(name);
        if (settled !== undefined) {
          return settled.value;
        }
        return settle(name);
      });
    },
    fresh(name: string): Promise<string> {
      return withReadLock(name, () => settle(name));
    },
    reread(name: string): Promise<string> {
      return withReadLock(name, async () => {
        const value = await read(name);
        failures.delete(name);
        return value;
      });
    },
    clear(): void {
      entries.clear();
      failures.clear();
    },
  };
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
    deps.logPrintf(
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
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
}

// AwsNetworkError is a transport failure (no answer): connection refused,
// closed, DNS — the SDK-retryable class.
export class AwsNetworkError extends PortError {}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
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
  body: string;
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
  const bodyLength = utf8Bytes(input.body).length;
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
  const canonicalUri = parsed.pathname === "" ? "/" : parsed.pathname;
  // Duplicate keys sort by value within the key, as the SDK does.
  const canonicalQuery = [...parsed.searchParams.entries()]
    .sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
    )
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .join("&");
  const payloadHash = sha256Hex(utf8Bytes(input.body));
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

// classifyTransportError maps a fetch/body-read rejection onto the Go
// error classes secretReadIsTransient distinguishes. The criteria are
// explicit, never "any rejection is an outage":
// - TimeoutError (the deadline signal fired): context.DeadlineExceeded.
// - TypeError: fetch's network-failure rejection (no connection, or
//   one closed before the answer; the SDK-retryable connection class).
// Anything else (caller cancellation, a programming error in a seam)
// propagates unchanged and is not transient.
function classifyTransportError(err: unknown): unknown {
  if (err instanceof Error && err.name === "TimeoutError") {
    return new PortError(errContextDeadlineExceeded.message, {
      causes: [errContextDeadlineExceeded],
    });
  }
  if (err instanceof TypeError) {
    return new AwsNetworkError(err.message, { causes: [err] });
  }
  return err;
}

async function readSecretInternal(secretName: string): Promise<string> {
  // No deadline here: it would turn a slow metadata lookup, which the SDK
  // bounds by itself and ignores when it fails, into a failed read.
  let cfg: AwsConfig;
  try {
    cfg = resolveConfig();
  } catch (err) {
    throw new PortError(
      sprintf(
        "error loading AWS configuration: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  if (cfg.credentials === null || cfg.region === "") {
    // The Go SDK would walk the credential chain here; without the seam
    // providing credentials this fails closed instead of signing with an
    // empty key.
    throw new PortError(
      "error loading AWS configuration: no credentials or region resolved",
    );
  }
  const endpoint =
    cfg.secretsManagerEndpoint !== ""
      ? cfg.secretsManagerEndpoint.replace(/\/$/, "") + "/"
      : `https://secretsmanager.${cfg.region}.amazonaws.com/`;
  const body = JSON.stringify({ SecretId: secretName });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-amz-json-1.1",
    "X-Amz-Target": "secretsmanager.GetSecretValue",
  };
  Object.assign(
    headers,
    signSigV4({
      method: "POST",
      url: endpoint,
      headers,
      body,
      service: "secretsmanager",
      region: cfg.region,
      credentials: cfg.credentials,
      nowNs: deps.clock.nowWallNs(),
    }),
  );
  // Bounded: every caller of an unknown secret waits on this one read.
  const timeoutMs = Number(secretAccessTimeoutNs / 1_000_000n);
  let resp: Response;
  try {
    resp = await deps.fetch(endpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw classifyTransportError(err);
  }
  // A body that stalls past the deadline or breaks mid-read classifies
  // like the request failure itself (transient); it is not an answer.
  let responseBytes: Uint8Array;
  try {
    responseBytes = new Uint8Array(await resp.arrayBuffer());
  } catch (err) {
    throw classifyTransportError(err);
  }
  if (resp.status !== 200) {
    let errorCode = "";
    let message = stringFromUtf8(responseBytes);
    try {
      const parsed = jsonUnmarshal(responseBytes) as Record<string, unknown>;
      if (typeof parsed["__type"] === "string") {
        errorCode = parsed["__type"].split("#").pop() ?? "";
      }
      if (typeof parsed["message"] === "string") {
        message = parsed["message"];
      } else if (typeof parsed["Message"] === "string") {
        message = parsed["Message"];
      }
    } catch {
      // Keep the raw body as the message.
    }
    throw new AwsApiError(resp.status, errorCode, message);
  }
  const parsed = jsonUnmarshal(responseBytes) as Record<string, unknown>;
  const secretString = parsed["SecretString"];
  if (typeof secretString !== "string" || secretString === "") {
    throw new PortError("the secret has no SecretString");
  }
  return secretString;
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
