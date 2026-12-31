// Port of internal/providers/gcp/secretmanager.go.
//
// No Google SDK dependency is added: Secret Manager is called over its
// REST API through the fetch seam, authenticated by the shared ADC
// access-token source in gcp.ts (B64 credentials, credentials file via
// the platform readFile seam, well-known ADC file, authorized_user
// refresh, GCE metadata; external_account/impersonated types fail
// closed there as a recorded divergence).

import { base64StdDecode } from "../../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { stringFromUtf8 } from "../../gostd/strings.ts";
import { Cache } from "../../secretcache/secretcache.ts";
import { errorsAs, errorsIs, PortError } from "../../types/errors.ts";
import {
  classifyTransportError as classifyGoogleTransportError,
  clientOptions,
  cloudPlatformScope,
  createAccessTokenSource,
  errContextDeadlineExceeded,
  gcpProviderClock,
  GoogleApiError,
  GoogleNetworkError,
  type GcpAuthDeps,
} from "./gcp.ts";

// Error identities live in gcp.ts (the SDK surface home); re-exported
// here because this file's consumers/tests import them from the
// secretmanager module. One identity per class, never a copy.
export { errContextDeadlineExceeded, GoogleApiError, GoogleNetworkError };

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

// SecretCacheLike is the internal/secretcache.Cache surface; the
// default composition constructs the home-package Cache, and the
// composition root may inject another implementation of the same
// contract via newSecretCache.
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

export interface SecretManagerDeps extends GcpAuthDeps {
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
  auth: GcpAuthDeps;
  fetch: FetchLike;
  logPrintf: (message: string) => void;
  service: SecretManagerService | null;
  newSecretCache: ((ttlNs: bigint, read: (name: string) => Promise<string>, transient: (err: unknown) => boolean) => SecretCacheLike) | null;
} = {
  auth: {},
  fetch: (input, init) => fetch(input, init),
  logPrintf: (message) => console.error(message),
  service: null,
  newSecretCache: null,
};

export function initSecretManager(next: SecretManagerDeps): void {
  deps = {
    auth: {
      clock: next.clock,
      fetch: next.fetch,
      readFile: next.readFile,
      adcFilePath: next.adcFilePath,
    },
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    logPrintf: next.logPrintf ?? ((message) => console.error(message)),
    service: next.service ?? null,
    newSecretCache: next.newSecretCache ?? null,
  };
  secretManagerService = null;
  secretManagerErr = null;
  secretManagerInitialized = false;
  // A new composition root is a new process: drop the token source so
  // its cached token and in-flight exchange cannot serve the new
  // composition (the source closure owns both).
  tokenSource = null;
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
          getAccessToken: (signal) => accessTokenSource()(signal),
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
  if (
    (err instanceof Error && err.name === "TimeoutError") ||
    err instanceof TypeError
  ) {
    return classifyGoogleTransportError(err);
  }
  return err;
}

// The shared ADC token source (gcp.ts) owns caching, singleflight and
// the generation guard: each composition gets its own closure, and
// initSecretManager drops it whole. Scope is cloud-platform, as the Go
// secretmanager client requests.
let tokenSource: ((signal: AbortSignal) => Promise<string>) | null = null;

function accessTokenSource(): (signal: AbortSignal) => Promise<string> {
  tokenSource ??= createAccessTokenSource(cloudPlatformScope, deps.auth);
  return tokenSource;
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
  return new Cache(
    secretCacheTTLNs,
    readSecretInternal,
    secretReadIsTransient,
    gcpProviderClock(),
    (message) => deps.logPrintf(message),
  );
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
// mode=database key does. The failure log line is secretcache's.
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
