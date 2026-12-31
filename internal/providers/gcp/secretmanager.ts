// Port of internal/providers/gcp/secretmanager.go.
//
// No Google SDK dependency is added: Secret Manager is called over its
// REST API through the fetch seam, authenticated by an OAuth2 access
// token obtained the way the Go client library does — service-account
// JWT exchange when GOOGLE_APPLICATION_CREDENTIALS_B64 is set, the GCE
// metadata server otherwise (Application Default Credentials).
// TODO(port): ADC sources beyond those two (GOOGLE_APPLICATION_CREDENTIALS
// file, gcloud well-known file, workload identity federation, and the
// authorized_user refresh-token flow for a B64 credentials JSON of that
// type) behind the getAccessToken seam (stage-5 integration)

import { getEnv } from "../../../config/config.ts";
import { base64RawUrlEncode, base64StdDecode } from "../../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { stringFromUtf8, utf8Bytes } from "../../gostd/strings.ts";
import { errorsAs, errorsIs, PortError } from "../../types/errors.ts";
import {
  clientOptions,
  gcpProviderClock,
  loadGoogleCreds,
  pemToPkcs8Der,
} from "./gcp.ts";

const secretCacheTTLNs = 5n * 60n * 1_000_000_000n;
const secretAccessTimeoutNs = 10n * 1_000_000_000n;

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
// landed in this base); see aws.ts for the same seam. The default is a
// local implementation of the secretcache contract (memo, failure
// pause, stale-on-transient, failure logs), never a silent direct read.
// TODO(port): replace the local default with internal/secretcache once
// that shard lands (stage-5 integration)
export interface SecretCacheLike {
  get(name: string): Promise<string>;
  getWithoutRecordingFailure(name: string): Promise<string>;
  fresh(name: string): Promise<string>;
  reread(name: string): Promise<string>;
  clear(): void;
}

// SecretManagerService is the secretmanager.Service surface this file
// uses: an endpoint plus a token source.
export interface SecretManagerService {
  endpoint: string;
  // The caller's deadline signal: token acquisition (metadata server /
  // OAuth2 exchange) is bounded by the same deadline as the secret
  // lookup it serves, as in Go where both ride the request context.
  getAccessToken: (signal: AbortSignal) => Promise<string>;
}

export interface SecretManagerDeps {
  fetch?: FetchLike;
  logPrintf?: (message: string) => void;
  // Full service override (tests point this at a fake, like Go's
  // option.WithEndpoint + WithoutAuthentication).
  service?: SecretManagerService;
  newSecretCache?: (
    ttlNs: bigint,
    read: (name: string) => Promise<string>,
    transient: (err: unknown) => boolean,
  ) => SecretCacheLike;
}

let deps: {
  fetch: FetchLike;
  logPrintf: (message: string) => void;
  service: SecretManagerService | null;
  newSecretCache: ((ttlNs: bigint, read: (name: string) => Promise<string>, transient: (err: unknown) => boolean) => SecretCacheLike) | null;
} = {
  fetch: (input, init) => fetch(input, init),
  logPrintf: (message) => console.error(message),
  service: null,
  newSecretCache: null,
};

export function initSecretManager(next: SecretManagerDeps): void {
  deps = {
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    logPrintf: next.logPrintf ?? ((message) => console.error(message)),
    service: next.service ?? null,
    newSecretCache: next.newSecretCache ?? null,
  };
  secretManagerService = null;
  secretManagerErr = null;
  secretManagerInitialized = false;
  // A new composition root is a new process: drop the cached token and
  // invalidate any token fetch still in flight from the previous one,
  // so it cannot repopulate the new cache when it lands.
  tokenGeneration++;
  cachedToken = null;
  tokenFlight = null;
  secretCache = makeSecretCache();
}

let secretManagerService: SecretManagerService | null = null;
let secretManagerErr: PortError | null = null;
let secretManagerInitialized = false;

function getSecretManager(): SecretManagerService {
  if (!secretManagerInitialized) {
    secretManagerInitialized = true;
    try {
      if (deps.service !== null) {
        secretManagerService = deps.service;
      } else {
        // Go: clientOptions() first (a malformed B64 fails construction),
        // then secretmanager.NewService.
        clientOptions();
        secretManagerService = {
          endpoint: "https://secretmanager.googleapis.com",
          getAccessToken: (signal) => accessToken(signal),
        };
      }
    } catch (err) {
      secretManagerErr =
        err instanceof PortError
          ? err
          : new PortError(
              sprintf(
                "error initializing Secret Manager client: %v",
                err instanceof Error ? err.message : String(err),
              ),
              { causes: [err] },
            );
    }
  }
  if (secretManagerErr !== null) {
    throw secretManagerErr;
  }
  return secretManagerService as SecretManagerService;
}

// --- OAuth2 token source -------------------------------------------------

// classifyTransportError maps a fetch/body-read rejection onto the Go
// error classes secretReadIsTransient distinguishes. The criteria are
// explicit, never "any rejection is an outage":
// - TimeoutError (the deadline signal fired): context.DeadlineExceeded.
// - TypeError: fetch's network-failure rejection (no connection, or one
//   closed before the answer; Go's *net.OpError / url.Error-with-EOF).
// Anything else (caller cancellation, a programming error in a seam)
// propagates unchanged and is not transient.
function classifyTransportError(err: unknown): unknown {
  if (err instanceof Error && err.name === "TimeoutError") {
    return new PortError(errContextDeadlineExceeded.message, {
      causes: [errContextDeadlineExceeded],
    });
  }
  if (err instanceof TypeError) {
    return new GoogleNetworkError(err.message, { causes: [err] });
  }
  return err;
}

let cachedToken: { value: string; expiresAtNs: bigint } | null = null;
// Singleflight: concurrent lookups share one token fetch. The
// generation guard keeps a fetch started before initSecretManager
// replaced the composition from writing into the new cache.
let tokenGeneration = 0;
let tokenFlight: {
  generation: number;
  promise: Promise<{ value: string; expiresAtNs: bigint }>;
} | null = null;

async function accessToken(signal: AbortSignal): Promise<string> {
  const nowNs = gcpProviderClock().nowWallNs();
  if (cachedToken !== null && nowNs < cachedToken.expiresAtNs) {
    return cachedToken.value;
  }
  if (tokenFlight === null || tokenFlight.generation !== tokenGeneration) {
    const generation = tokenGeneration;
    const promise = (async () => {
      const token =
        getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64") !== ""
          ? await serviceAccountToken(signal)
          : await metadataToken(signal);
      if (generation === tokenGeneration) {
        cachedToken = token;
      }
      return token;
    })();
    tokenFlight = { generation, promise };
    const flight = tokenFlight;
    void promise.then(
      () => {
        if (tokenFlight === flight) tokenFlight = null;
      },
      () => {
        if (tokenFlight === flight) tokenFlight = null;
      },
    );
  }
  // A caller joining another caller's flight still honors its own
  // deadline: it stops waiting when its signal fires, even though the
  // shared fetch continues for the caller that started it.
  const token = await raceWithSignal(tokenFlight.promise, signal);
  return token.value;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(classifyTransportError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(classifyTransportError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function serviceAccountToken(signal: AbortSignal): Promise<{
  value: string;
  expiresAtNs: bigint;
}> {
  const creds = loadGoogleCreds();
  const nowSeconds = Number(gcpProviderClock().nowWallNs() / 1_000_000_000n);
  // token_uri from the credentials JSON is both the JWT audience and
  // the exchange endpoint, as in the Go oauth2 library; private_key_id
  // becomes the JWT kid header when present.
  const tokenUri =
    creds.tokenUri !== "" ? creds.tokenUri : "https://oauth2.googleapis.com/token";
  const headerFields: Record<string, string> = { alg: "RS256", typ: "JWT" };
  if (creds.privateKeyId !== "") {
    headerFields["kid"] = creds.privateKeyId;
  }
  const header = base64RawUrlEncode(utf8Bytes(JSON.stringify(headerFields)));
  const claims = base64RawUrlEncode(
    utf8Bytes(
      JSON.stringify({
        iss: creds.clientEmail,
        scope: "https://www.googleapis.com/auth/cloud-platform",
        aud: tokenUri,
        iat: nowSeconds,
        exp: nowSeconds + 3600,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  let signature: ArrayBuffer;
  try {
    const key = await crypto.subtle.importKey(
      "pkcs8",
      pemToPkcs8Der(creds.privateKey) as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      utf8Bytes(signingInput) as BufferSource,
    );
  } catch (err) {
    throw new PortError(
      sprintf(
        "oauth2: cannot sign JWT: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  const assertion = `${signingInput}.${base64RawUrlEncode(new Uint8Array(signature))}`;
  return fetchTokenResponse(
    tokenUri,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body:
        "grant_type=" +
        encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") +
        "&assertion=" +
        encodeURIComponent(assertion),
    },
    signal,
  );
}

async function metadataToken(signal: AbortSignal): Promise<{
  value: string;
  expiresAtNs: bigint;
}> {
  return fetchTokenResponse(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { method: "GET", headers: { "Metadata-Flavor": "Google" } },
    signal,
  );
}

// fetchTokenResponse runs one token request under the caller's deadline
// signal. Network and body-read failures classify exactly like secret
// lookup failures (timeout / no connection are transient outages; an
// HTTP error answer or an undecodable body is an answer).
async function fetchTokenResponse(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  signal: AbortSignal,
): Promise<{ value: string; expiresAtNs: bigint }> {
  let resp: Response;
  try {
    resp = await deps.fetch(url, { ...init, signal });
  } catch (err) {
    throw classifyTransportError(err);
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await resp.arrayBuffer());
  } catch (err) {
    throw classifyTransportError(err);
  }
  if (resp.status !== 200) {
    throw new GoogleApiError(
      resp.status,
      sprintf(
        "oauth2: cannot fetch token: %d %s",
        resp.status,
        stringFromUtf8(bytes),
      ),
    );
  }
  const parsed = jsonUnmarshal(bytes) as Record<string, unknown>;
  const value = parsed["access_token"];
  const expiresIn =
    typeof parsed["expires_in"] === "number" ? parsed["expires_in"] : 3600;
  if (typeof value !== "string" || value === "") {
    throw new PortError("oauth2: token response carries no access_token");
  }
  // Refresh a minute early, as the Go token source does.
  const expiresAtNs =
    gcpProviderClock().nowWallNs() +
    BigInt(Math.max(0, expiresIn - 60)) * 1_000_000_000n;
  return { value, expiresAtNs };
}

// --- Secret reads --------------------------------------------------------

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
    () => gcpProviderClock().nowWallNs(),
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


// See secretcache for how long a value is served, and what happens while
// Secret Manager does not answer.
let secretCache: SecretCacheLike = makeSecretCache();

// fetchSecret reads one Secret Manager secret version, memoized for
// secretCacheTTL: signing paths call it per request.
//
// It does not exit the process on failure, since one app's unreadable
// secret would otherwise stop the server for every app. It logs and
// returns "", which fails that app's signing the same way an unsealable
// mode=database key does. The failure log line is secretcache's (the
// local default cache emits it; see newDefaultSecretCache).
export async function fetchSecret(versionName: string): Promise<string> {
  try {
    return await secretCache.get(versionName);
  } catch {
    return "";
  }
}

export function readSecretWithoutRecordingFailure(
  versionName: string,
): Promise<string> {
  return secretCache.getWithoutRecordingFailure(versionName);
}

// fetchFreshSecret reads one secret version from Secret Manager whatever
// the memo holds, for a caller that must not act on an old value.
export function fetchFreshSecret(versionName: string): Promise<string> {
  return secretCache.fresh(versionName);
}

async function readSecretInternal(versionName: string): Promise<string> {
  const service = getSecretManager();
  const timeoutMs = Number(secretAccessTimeoutNs / 1_000_000n);
  return accessSecretVersion(
    AbortSignal.timeout(timeoutMs),
    service,
    versionName,
  );
}

// GoogleApiError mirrors googleapi.Error: the HTTP status code plus the
// API's message.
export class GoogleApiError extends PortError {
  // Go's Code field; statusCode here because PortError.code is the
  // string diagnostic code (PORTING.md section 5).
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

// GoogleNetworkError is a transport failure (no connection, or one closed
// before the answer): Go's *net.OpError / *url.Error-with-EOF class.
export class GoogleNetworkError extends PortError {}

// errContextDeadlineExceeded mirrors context.DeadlineExceeded for the
// transient check (identity, not message).
export const errContextDeadlineExceeded = new PortError(
  "context deadline exceeded",
  { code: "DeadlineExceeded" },
);

// secretReadIsTransient reports a failure known to be an outage: a read
// that timed out, no connection or one closed before the answer, a 5xx
// answer or throttling. Access denied or a deleted version are answers,
// not outages.
export function secretReadIsTransient(err: unknown): boolean {
  const apiErr = errorsAs(err, GoogleApiError);
  if (apiErr !== null) {
    return apiErr.statusCode >= 500 || apiErr.statusCode === 429;
  }
  if (errorsIs(err, errContextDeadlineExceeded)) {
    return true;
  }
  // Only as the failure of the request itself: an empty answer that
  // cannot be decoded is an EOF too, and that one is an answer. Fetch
  // surfaces the former as a rejected promise (GoogleNetworkError here)
  // and the latter as a JSON decode error, so the distinction holds.
  return errorsAs(err, GoogleNetworkError) !== null;
}

export async function accessSecretVersion(
  signal: AbortSignal,
  service: SecretManagerService,
  versionName: string,
): Promise<string> {
  const token = await service.getAccessToken(signal);
  const headers: Record<string, string> = {};
  if (token !== "") {
    headers["Authorization"] = "Bearer " + token;
  }
  let resp: Response;
  try {
    resp = await deps.fetch(
      `${service.endpoint.replace(/\/$/, "")}/v1/${versionName}:access`,
      { method: "GET", headers, signal },
    );
  } catch (err) {
    throw classifyTransportError(err);
  }
  // A body that stalls past the deadline or breaks mid-read classifies
  // like the request failure itself (transient); it is not an answer.
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await resp.arrayBuffer());
  } catch (err) {
    throw classifyTransportError(err);
  }
  if (resp.status !== 200) {
    // googleapi.Error message shape: "googleapi: Error 403: Permission
    // denied" (details omitted when the body carries none).
    let message = stringFromUtf8(bytes);
    try {
      const parsed = jsonUnmarshal(bytes) as Record<string, unknown>;
      const error = parsed["error"] as Record<string, unknown> | undefined;
      if (error !== undefined && typeof error["message"] === "string") {
        message = error["message"];
      }
    } catch {
      // Keep the raw body.
    }
    throw new GoogleApiError(
      resp.status,
      sprintf("googleapi: Error %d: %s", resp.status, message),
    );
  }
  const parsed = jsonUnmarshal(bytes) as Record<string, unknown>;
  const payload = parsed["payload"];
  if (payload === undefined || payload === null) {
    throw new PortError(
      sprintf("secret version %s has no payload", versionName),
    );
  }
  if (typeof payload !== "object" || Array.isArray(payload)) {
    // Go's struct decode rejects a non-object payload; it must not
    // read as an empty secret.
    throw new PortError(
      sprintf(
        "secret version %s payload is not an object: cannot unmarshal into the secret payload",
        versionName,
      ),
    );
  }
  const data = (payload as Record<string, unknown>)["data"];
  if (typeof data !== "string") {
    // A present-but-non-string data field is a decode error in Go
    // (cannot unmarshal into string), never an empty secret. An absent
    // field decodes as "" in Go and stays that way.
    if (data !== undefined) {
      throw new PortError(
        sprintf(
          "secret version %s payload data is not a string: cannot unmarshal into the secret payload",
          versionName,
        ),
      );
    }
  }
  const dataString = typeof data === "string" ? data : "";
  let decoded: Uint8Array;
  try {
    decoded = base64StdDecode(dataString);
  } catch (err) {
    throw new PortError(
      sprintf(
        "secret version %s payload is not base64: %v",
        versionName,
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  return stringFromUtf8(decoded);
}
