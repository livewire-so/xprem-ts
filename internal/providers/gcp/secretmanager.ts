// Port of internal/providers/gcp/secretmanager.go.
//
// No Google SDK dependency is added: Secret Manager is called over its
// REST API through the fetch seam, authenticated by an OAuth2 access
// token obtained the way the Go client library does — service-account
// JWT exchange when GOOGLE_APPLICATION_CREDENTIALS_B64 is set, the GCE
// metadata server otherwise (Application Default Credentials).
// TODO(port): ADC sources beyond those two (GOOGLE_APPLICATION_CREDENTIALS
// file, gcloud well-known file, workload identity federation) behind the
// getAccessToken seam (stage-5 integration)

import { getEnv } from "../../../config/config.ts";
import { base64RawUrlEncode, base64StdDecode } from "../../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { stringFromUtf8, utf8Bytes } from "../../gostd/strings.ts";
import { errorsAs, errorsIs, PortError } from "../../types/errors.ts";
import { clientOptions, gcpProviderClock, loadGoogleCreds, pemToDer } from "./gcp.ts";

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
// landed in this base); see aws.ts for the same seam. The default reads
// through without memoization.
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
  getAccessToken: () => Promise<string>;
}

export interface SecretManagerDeps {
  fetch?: FetchLike;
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
  service: SecretManagerService | null;
  newSecretCache: ((ttlNs: bigint, read: (name: string) => Promise<string>, transient: (err: unknown) => boolean) => SecretCacheLike) | null;
} = {
  fetch: (input, init) => fetch(input, init),
  service: null,
  newSecretCache: null,
};

export function initSecretManager(next: SecretManagerDeps): void {
  deps = {
    fetch: next.fetch ?? ((input, init) => fetch(input, init)),
    service: next.service ?? null,
    newSecretCache: next.newSecretCache ?? null,
  };
  secretManagerService = null;
  secretManagerErr = null;
  secretManagerInitialized = false;
  cachedToken = null;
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
          getAccessToken: () => accessToken(),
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

let cachedToken: { value: string; expiresAtNs: bigint } | null = null;

async function accessToken(): Promise<string> {
  const nowNs = gcpProviderClock().nowWallNs();
  if (cachedToken !== null && nowNs < cachedToken.expiresAtNs) {
    return cachedToken.value;
  }
  const token =
    getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64") !== ""
      ? await serviceAccountToken()
      : await metadataToken();
  cachedToken = token;
  return token.value;
}

async function serviceAccountToken(): Promise<{
  value: string;
  expiresAtNs: bigint;
}> {
  const creds = loadGoogleCreds();
  const nowSeconds = Number(gcpProviderClock().nowWallNs() / 1_000_000_000n);
  const header = base64RawUrlEncode(
    utf8Bytes(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const claims = base64RawUrlEncode(
    utf8Bytes(
      JSON.stringify({
        iss: creds.clientEmail,
        scope: "https://www.googleapis.com/auth/cloud-platform",
        aud: "https://oauth2.googleapis.com/token",
        iat: nowSeconds,
        exp: nowSeconds + 3600,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(creds.privateKey) as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    utf8Bytes(signingInput) as BufferSource,
  );
  const assertion = `${signingInput}.${base64RawUrlEncode(new Uint8Array(signature))}`;
  const resp = await deps.fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body:
      "grant_type=" +
      encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") +
      "&assertion=" +
      encodeURIComponent(assertion),
  });
  return parseTokenResponse(resp);
}

async function metadataToken(): Promise<{
  value: string;
  expiresAtNs: bigint;
}> {
  const resp = await deps.fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { method: "GET", headers: { "Metadata-Flavor": "Google" } },
  );
  return parseTokenResponse(resp);
}

async function parseTokenResponse(resp: Response): Promise<{
  value: string;
  expiresAtNs: bigint;
}> {
  const bytes = new Uint8Array(await resp.arrayBuffer());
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
  return {
    get: (name) => readSecretInternal(name),
    getWithoutRecordingFailure: (name) => readSecretInternal(name),
    fresh: (name) => readSecretInternal(name),
    reread: (name) => readSecretInternal(name),
    clear: () => {},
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
// mode=database key does. (The log line itself is secretcache's; with
// the direct-read default there is no memo and no log.)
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
  const token = await service.getAccessToken();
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
    if (
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError")
    ) {
      throw new PortError(errContextDeadlineExceeded.message, {
        causes: [errContextDeadlineExceeded],
      });
    }
    throw new GoogleNetworkError(
      err instanceof Error ? err.message : String(err),
      { causes: [err] },
    );
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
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
  const payload = parsed["payload"] as Record<string, unknown> | undefined;
  if (payload === undefined || payload === null) {
    throw new PortError(
      sprintf("secret version %s has no payload", versionName),
    );
  }
  const data = typeof payload["data"] === "string" ? payload["data"] : "";
  let decoded: Uint8Array;
  try {
    decoded = base64StdDecode(data);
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
