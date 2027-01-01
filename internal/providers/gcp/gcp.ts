// Port of internal/providers/gcp/gcp.go.
//
// No Google SDK dependency is added: V4 signed URLs are implemented here
// (GOOG4-RSA-SHA256 canonical request verified against the Go storage
// SDK's signature; RSA signing is a WebCrypto boundary, so signedUrl is
// async). Object operations use the GCS JSON API.

import { getEnv } from "../../../config/config.ts";
import { sha256Hex } from "../../gostd/crypto_sha256.ts";
import { base64RawUrlEncode, base64StdDecode } from "../../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { bytesToHex } from "../../gostd/crypto_sha256.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { queryEscape } from "../../gostd/net_url.ts";
import { fields, utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano, parseRFC3339Nano, zeroTime } from "../../gostd/time.ts";
import { parseRSAPrivateKeyPEM } from "../../crypto/crypto.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { PortError } from "../../types/errors.ts";

export interface GoogleFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
}

type GoogleFetch = (url: string, init?: GoogleFetchInit) => Promise<Response>;
type AuthFetch = (url: string, init?: Omit<GoogleFetchInit, "body"> & { body?: string }) => Promise<Response>;

export interface GcpAuthDeps {
  clock?: Clock;
  fetch?: AuthFetch;
  // The platform supplies filesystem access and the well-known path
  // for its user (including CLOUDSDK_CONFIG, where applicable).
  readFile?: (path: string, signal: AbortSignal) => Promise<string | Uint8Array | null>;
  adcFilePath?: string;
}

export interface GcpTransportDeps extends GcpAuthDeps {
  fetch?: GoogleFetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface GcpProviderDeps extends GcpTransportDeps {
  newClient?: (credentialsJson: Uint8Array | null) => ConfiguredGcsClient;
}

let deps: GcpProviderDeps = {};
let clients = new WeakMap<GcpTransportDeps, ConfiguredGcsClient | PortError>();
const defaultTransport: GcpTransportDeps = {};

export function initGcpProvider(next: GcpProviderDeps): void {
  deps = { ...next };
  clients = new WeakMap();
}

export function gcpProviderClock(): Clock {
  return deps.clock ?? systemClock;
}

export function getClient(options: GcpTransportDeps = defaultTransport): ConfiguredGcsClient {
  const existing = clients.get(options);
  if (existing instanceof PortError) throw existing;
  if (existing !== undefined) return existing;
  try {
    const credentials = clientOptions();
    const client = deps.newClient === undefined
      ? new GcsClient(credentials, { ...deps, ...options })
      : deps.newClient(credentials);
    clients.set(options, client);
    return client;
  } catch (err) {
    const failure = err instanceof PortError ? err : new PortError("error initializing GCS client");
    clients.set(options, failure);
    throw failure;
  }
}

// clientOptions authenticates with GOOGLE_APPLICATION_CREDENTIALS_B64 when
// it is set, and with Application Default Credentials otherwise. Returns
// the credentials JSON bytes, or null for ADC.
export function clientOptions(): Uint8Array | null {
  const b64Creds = getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64");
  if (b64Creds === "") {
    return null;
  }
  try {
    return base64StdDecode(b64Creds);
  } catch (err) {
    throw new PortError(
      sprintf(
        "error decoding GOOGLE_APPLICATION_CREDENTIALS_B64: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
}

export class GoogleCreds {
  clientEmail = "";
  privateKey = "";
  // token_uri / private_key_id from the service-account JSON; the JWT
  // exchange in secretmanager.ts honors both (aud + kid) the way the Go
  // oauth2 library does.
  tokenUri = "";
  privateKeyId = "";
  // Credential "type" field ("service_account", "authorized_user", ...).
  type = "";

  constructor(init?: Partial<GoogleCreds>) {
    Object.assign(this, init);
  }
}

export function loadGoogleCreds(): GoogleCreds {
  const b64Creds = getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64");
  if (b64Creds === "") {
    throw new PortError("GOOGLE_APPLICATION_CREDENTIALS_B64 not set");
  }
  let creds: Uint8Array;
  try {
    creds = base64StdDecode(b64Creds);
  } catch (err) {
    throw new PortError(
      sprintf(
        "failed to decode GOOGLE_APPLICATION_CREDENTIALS_B64: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = jsonUnmarshal(creds) as Record<string, unknown>;
  } catch (err) {
    throw new PortError(
      sprintf(
        "parse GOOGLE_APPLICATION_CREDENTIALS: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  parsed = responseObject(parsed, "parse GOOGLE_APPLICATION_CREDENTIALS");
  const c = new GoogleCreds({
    clientEmail:
      typeof parsed["client_email"] === "string" ? parsed["client_email"] : "",
    privateKey:
      typeof parsed["private_key"] === "string" ? parsed["private_key"] : "",
    tokenUri:
      typeof parsed["token_uri"] === "string" ? parsed["token_uri"] : "",
    privateKeyId:
      typeof parsed["private_key_id"] === "string"
        ? parsed["private_key_id"]
        : "",
    type: typeof parsed["type"] === "string" ? parsed["type"] : "",
  });
  // Go calls storage.SignedURL directly with the base64 key. Its
  // signing path never delegates to a storage client or IAM signBlob.
  if (c.type === "authorized_user") {
    throw new PortError("authorized_user credentials cannot sign GCS URLs");
  }
  if (c.clientEmail === "" || c.privateKey === "") {
    throw new PortError("credentials missing client_email or private_key");
  }
  return c;
}

// parsePemPrivateKey extracts the DER body and label of a PEM private
// key. The BEGIN/END labels must match.
function parsePemPrivateKey(pem: string): { label: string; der: Uint8Array } {
  const match = pem.match(
    /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----/,
  );
  if (match === null) {
    throw new PortError("private key is not a PEM block");
  }
  return {
    label: match[1],
    der: base64StdDecode(match[2].replace(/\s/g, "")),
  };
}

// pemToDer returns the DER body exactly as encoded (PKCS#8 for a
// "PRIVATE KEY" block, PKCS#1 for an "RSA PRIVATE KEY" block).
export function pemToDer(pem: string): Uint8Array {
  return parsePemPrivateKey(pem).der;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) {
    bytes.unshift(n & 0xff);
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  const length = derLength(content.length);
  const out = new Uint8Array(1 + length.length + content.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.length);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// pemToPkcs8Der returns PKCS#8 DER for WebCrypto importKey. A PKCS#1
// "RSA PRIVATE KEY" block is wrapped the way Go's signer accepts it
// (x509.ParsePKCS1PrivateKey fallback in the storage SDK): SEQUENCE {
// INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING(pkcs1) }.
export function pemToPkcs8Der(pem: string): Uint8Array {
  const { label, der } = parsePemPrivateKey(pem);
  if (label === "PRIVATE KEY") {
    return der;
  }
  const version = derTlv(0x02, new Uint8Array([0]));
  // OID 1.2.840.113549.1.1.1 (rsaEncryption) + NULL parameters.
  const algorithm = derTlv(
    0x30,
    concatBytes([
      derTlv(
        0x06,
        new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]),
      ),
      derTlv(0x05, new Uint8Array(0)),
    ]),
  );
  return derTlv(
    0x30,
    concatBytes([version, algorithm, derTlv(0x04, der)]),
  );
}

function formatGoogDate(unixNanos: bigint): { googDate: string; dateStamp: string } {
  const seconds = unixNanos / 1_000_000_000n;
  const rfc3339 = formatRFC3339Nano(seconds * 1_000_000_000n);
  const googDate = rfc3339.replace(/[-:]/g, "");
  return { googDate, dateStamp: googDate.slice(0, 8) };
}

// pathEncodeV4 is the storage SDK's V4 path encoding: each segment is
// QueryEscape'd (sub-delims like + ! ' ( ) * , ; = @ all escape, unlike
// PathEscape which leaves most of them literal), then the "+" that
// QueryEscape produced for a space becomes %20. A literal "+" in the
// key therefore signs as %2B: "a+b.png" -> "a%2Bb.png".
export function pathEncodeV4(path: string): string {
  return path
    .split("/")
    .map((segment) => queryEscape(segment).replaceAll("+", "%20"))
    .join("/");
}

// signedUrl is storage.SignedURL with SigningSchemeV4. expiresNs is Go's
// time.Duration; the wrapper passes time.Now().Add(expires) and the SDK
// truncates the remaining lifetime to whole seconds for X-Goog-Expires,
// which for a positive duration is the truncation below.
export async function signedUrl(
  bucket: string,
  key: string,
  method: string,
  contentType: string,
  expiresNs: bigint,
): Promise<string> {
  const creds = loadGoogleCreds();
  // The Go storage SDK uppercases the method and accepts only these
  // five for V4 signed URLs; anything else is an error, never signed.
  const normalizedMethod = method.toUpperCase();
  if (
    !["DELETE", "GET", "HEAD", "POST", "PUT"].includes(normalizedMethod)
  ) {
    throw new PortError(
      sprintf("storage: method %q is not supported for signed URLs", method),
    );
  }
  // V4 signatures are valid for at most seven days (X-Goog-Expires
  // <= 604800); the SDK rejects a later expiry instead of signing it.
  if (expiresNs > 7n * 24n * 60n * 60n * 1_000_000_000n) {
    throw new PortError(
      "storage: V4 signed URL expiration must be no more than 7 days",
    );
  }
  // strings.Fields + join: runs of whitespace in the content type
  // collapse to one space before signing (the SDK canonicalizes the
  // signed header value this way); an all-whitespace type signs no
  // content-type header at all.
  const normalizedContentType = fields(contentType).join(" ");
  const nowNs = gcpProviderClock().nowWallNs();
  const { googDate, dateStamp } = formatGoogDate(nowNs);
  const expiresSeconds = Number(expiresNs / 1_000_000_000n);
  const credentialScope = `${dateStamp}/auto/storage/goog4_request`;
  const signedHeaders =
    normalizedContentType !== "" ? "content-type;host" : "host";
  const queryParams: [string, string][] = [
    ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
    ["X-Goog-Credential", `${creds.clientEmail}/${credentialScope}`],
    ["X-Goog-Date", googDate],
    ["X-Goog-Expires", String(expiresSeconds)],
    ["X-Goog-SignedHeaders", signedHeaders],
  ];
  const canonicalQuery = [...queryParams]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
  const canonicalUri =
    "/" + pathEncodeV4(bucket) + "/" + pathEncodeV4(key);
  const canonicalHeaders =
    (normalizedContentType !== ""
      ? `content-type:${normalizedContentType}\n`
      : "") + "host:storage.googleapis.com\n";
  const canonicalRequest = [
    normalizedMethod,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "GOOG4-RSA-SHA256",
    googDate,
    credentialScope,
    sha256Hex(utf8Bytes(canonicalRequest)),
  ].join("\n");
  const signature = await signRsaSha256Hex(creds.privateKey, stringToSign);
  // The SDK emits the query in alphabetical order with X-Goog-Signature
  // between X-Goog-Expires and X-Goog-SignedHeaders.
  const finalParams: [string, string][] = [
    ...queryParams.slice(0, 4),
    ["X-Goog-Signature", signature],
    queryParams[4],
  ];
  const query = finalParams
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
  return `https://storage.googleapis.com${canonicalUri}?${query}`;
}

async function signRsaSha256Hex(
  privateKeyPem: string,
  data: string,
): Promise<string> {
  const der = pemToPkcs8Der(privateKeyPem);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      der as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (err) {
    throw new PortError(
      sprintf(
        "signing URL: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    utf8Bytes(data) as BufferSource,
  );
  return bytesToHex(new Uint8Array(signature));
}


// These defaults come from the pinned Go storage and Secret Manager clients.
export const cloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform";
const storageScope = "https://www.googleapis.com/auth/devstorage.full_control " + cloudPlatformScope;
const defaultTokenUri = "https://oauth2.googleapis.com/token";
const metadataHeaders = { "Metadata-Flavor": "Google" };
const tokenSkewNs = 60_000_000_000n;
const nsPerSecond = 1_000_000_000n;

export class GoogleApiError extends PortError {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export class GoogleNetworkError extends PortError {}

export const errContextDeadlineExceeded = new PortError(
  "context deadline exceeded",
  { code: "DeadlineExceeded" },
);

export function classifyTransportError(err: unknown): PortError {
  if (err instanceof Error && err.name === "TimeoutError") {
    return errContextDeadlineExceeded;
  }
  if (err instanceof TypeError) {
    return new GoogleNetworkError("Google request: network connection failed");
  }
  return new PortError("Google request failed");
}

export function responseObject(value: unknown, error: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PortError(error);
  }
  return value as Record<string, unknown>;
}

// Bound control responses independently of streaming object bodies.
export async function googleResponseText(response: Response, limit = 8 * 1024 * 1024): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (err) {
        throw classifyTransportError(err);
      }
      if (result.done) return text + decoder.decode();
      length += result.value.byteLength;
      if (length > limit) {
        void reader.cancel().catch(() => undefined);
        throw new PortError("Google response exceeds its size limit");
      }
      text += decoder.decode(result.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function googleResponseJson(response: Response, error: string, limit?: number): Promise<Record<string, unknown>> {
  return parseCredentialDocument(await googleResponseText(response, limit), error);
}

function parseCredentialDocument(text: string | Uint8Array, error: string): Record<string, unknown> {
  try {
    return responseObject(JSON.parse(typeof text === "string" ? text : new TextDecoder().decode(text)), error);
  } catch {
    throw new PortError(error);
  }
}

// Waiting callers can cancel independently of the bounded shared exchange.
function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(classifyTransportError(signal.reason));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(resolve, reject).then(
      () => signal.removeEventListener("abort", abort),
      () => signal.removeEventListener("abort", abort),
    );
  });
}

interface AccessToken {
  value: string;
  refreshAtNs: bigint;
}

type Exchange = (signal: AbortSignal) => Promise<AccessToken>;

// Each composition owns its own source and cache. An old in-flight exchange
// can settle only its own closure, including after Secret Manager is reinitialized.
export function createAccessTokenSource(
  scope: string,
  options: GcpAuthDeps = {},
  explicit = clientOptions(),
): (signal: AbortSignal) => Promise<string> {
  const config = { ...deps, ...options };
  const clock = config.clock ?? systemClock;
  const fetcher = config.fetch ?? ((url, init) => fetch(url, init));
  const envFile = getEnv("GOOGLE_APPLICATION_CREDENTIALS");
  const metadataHost = getEnv("GCE_METADATA_HOST");
  const explicitBytes = explicit === null ? null : new Uint8Array(explicit);
  let exchange: Exchange | undefined;
  let cached: AccessToken | undefined;
  let flight: Promise<AccessToken> | undefined;

  async function send(url: string, init: Parameters<AuthFetch>[1], signal: AbortSignal): Promise<Response> {
    try {
      signal.throwIfAborted();
      return await waitFor(fetcher(url, { ...init, signal, redirect: "error" }), signal);
    } catch (err) {
      if (err instanceof PortError) throw err;
      throw classifyTransportError(err);
    }
  }

  async function tokenResponse(url: string, init: Parameters<AuthFetch>[1], signal: AbortSignal, metadata = false): Promise<AccessToken> {
    const started = clock.nowMonotonicNs();
    const response = await send(url, init, signal);
    if (response.status !== 200 || (metadata && response.headers.get("Metadata-Flavor") !== "Google")) {
      discardResponse(response);
      throw new GoogleApiError(response.status, `oauth2: cannot fetch token: HTTP ${response.status}`);
    }
    const token = await waitFor(googleResponseJson(response, "oauth2: invalid token response", 64 * 1024), signal);
    const value = token["access_token"];
    const expiresIn = token["expires_in"];
    const tokenType = token["token_type"];
    if (typeof value !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(value) ||
        typeof expiresIn !== "number" || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 ||
        (tokenType !== undefined && (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer"))) {
      throw new PortError("oauth2: invalid token response");
    }
    const expiresNs = BigInt(expiresIn) * nsPerSecond;
    // Use a smaller skew for short-lived tokens so they still memoize.
    const skew = expiresNs / 10n < tokenSkewNs ? expiresNs / 10n : tokenSkewNs;
    if (clock.nowMonotonicNs() >= started + expiresNs) {
      throw new PortError("oauth2: token already expired");
    }
    return { value, refreshAtNs: started + expiresNs - skew };
  }

  function post(url: string, body: URLSearchParams, signal: AbortSignal): Promise<AccessToken> {
    return tokenResponse(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }, signal);
  }

  async function resolveCredentials(signal: AbortSignal): Promise<Exchange> {
    const source = explicitBytes ?? await adcFile(config, envFile, signal);
    if (source === null) {
      const endpoint = metadataEndpoint(metadataHost);
      const request = { method: "GET", headers: metadataHeaders };
      // Probe for the default account with a short deadline before requesting
      // a token. A reachable non-GCE host must also return Metadata-Flavor.
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
      const probe = await send(endpoint + "/email", request, probeSignal);
      if (probe.status !== 200 || probe.headers.get("Metadata-Flavor") !== "Google") {
        discardResponse(probe);
        throw new GoogleApiError(probe.status, "ADC: GCE metadata service account unavailable");
      }
      const email = await waitFor(googleResponseText(probe, 4096), probeSignal);
      if (!/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
        throw new PortError("ADC: invalid GCE metadata service-account email");
      }
      return (signal) => tokenResponse(
        endpoint + "/token", request, AbortSignal.any([signal, AbortSignal.timeout(1000)]), true,
      );
    }

    const credential = parseCredentialDocument(source, "ADC: invalid credential JSON");
    const type = credential["type"];
    if (type === "authorized_user") {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: credentialString(credential, "client_id"),
        client_secret: credentialString(credential, "client_secret"),
        refresh_token: credentialString(credential, "refresh_token"),
      });
      return (signal) => post(defaultTokenUri, body, signal);
    }
    // The Go SDK can exchange these credential types. This port fails
    // closed until the corresponding federation/impersonation flows exist.
    if (type === "external_account" || type === "impersonated_service_account") {
      throw new PortError(`ADC: unsupported credential type ${type}`);
    }
    if (type !== "service_account") throw new PortError("ADC: unknown or missing credential type");

    const email = credentialString(credential, "client_email");
    const uri = credential["token_uri"] === undefined || credential["token_uri"] === ""
      ? defaultTokenUri : credentialString(credential, "token_uri");
    validateTokenUri(uri);
    const headerFields: Record<string, string> = { alg: "RS256", typ: "JWT" };
    if (credential["private_key_id"] !== undefined && credential["private_key_id"] !== "") {
      headerFields["kid"] = credentialString(credential, "private_key_id");
    }
    let key: CryptoKey;
    try {
      key = (await parseRSAPrivateKeyPEM(credentialString(credential, "private_key"))).cryptoKey;
    } catch {
      throw new PortError("oauth2: invalid service-account private key");
    }
    const header = base64RawUrlEncode(utf8Bytes(JSON.stringify(headerFields)));
    return async (signal) => {
      const now = Number(clock.nowWallNs() / nsPerSecond);
      const claims = base64RawUrlEncode(utf8Bytes(JSON.stringify({
        iss: email, scope, aud: uri, iat: now, exp: now + 3600,
      })));
      const input = `${header}.${claims}`;
      let signature: ArrayBuffer;
      try {
        signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8Bytes(input) as BufferSource);
      } catch {
        throw new PortError("oauth2: cannot sign JWT");
      }
      return post(uri, new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${input}.${base64RawUrlEncode(new Uint8Array(signature))}`,
      }), signal);
    };
  }

  return async (signal) => {
    if (signal.aborted) throw classifyTransportError(signal.reason);
    if (cached !== undefined && clock.nowMonotonicNs() < cached.refreshAtNs) return cached.value;
    if (flight === undefined) {
      const deadline = AbortSignal.timeout(10_000);
      const pending = (async () => {
        exchange ??= await waitFor(resolveCredentials(deadline), deadline);
        return cached = await waitFor(exchange(deadline), deadline);
      })();
      flight = pending;
      const settled = () => { flight = undefined; };
      void pending.then(settled, settled);
    }
    return (await waitFor(flight, signal)).value;
  };
}

function credentialString(credential: Record<string, unknown>, field: string): string {
  const value = credential[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new PortError(`ADC: missing or invalid ${field}`);
  }
  return value;
}

async function adcFile(config: GcpAuthDeps, envFile: string, signal: AbortSignal): Promise<string | Uint8Array | null> {
  const path = envFile || config.adcFilePath;
  if (!path) return null;
  // Explicit configuration must succeed. A missing well-known file is normal.
  if (config.readFile === undefined) {
    if (envFile !== "") throw new PortError("ADC: GOOGLE_APPLICATION_CREDENTIALS requires platform file access");
    return null;
  }
  let file: string | Uint8Array | null;
  try {
    file = await config.readFile(path, signal);
  } catch {
    throw new PortError("ADC: cannot read credential file");
  }
  if (file === null && envFile !== "") throw new PortError("ADC: GOOGLE_APPLICATION_CREDENTIALS file is missing");
  return file;
}

function validateTokenUri(uri: string): void {
  try {
    const url = new URL(uri);
    if (url.protocol === "https:" && url.username === "" && url.password === "" && url.hash === "") return;
  } catch {
    // Report configuration errors without including the URL.
  }
  throw new PortError("ADC: invalid token_uri (HTTPS is required)");
}

function metadataEndpoint(host: string): string {
  const authority = host || "metadata.google.internal";
  try {
    const url = new URL(`http://${authority}/`);
    if (!/[\s/@?#\\]/.test(authority) && url.hostname !== "") {
      return url.origin + "/computeMetadata/v1/instance/service-accounts/default";
    }
  } catch {
    // Report configuration errors without including the host.
  }
  throw new PortError("ADC: invalid GCE_METADATA_HOST");
}

function discardResponse(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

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

const storageOrigin = "https://storage.googleapis.com";
const storageApi = storageOrigin + "/storage/v1";
const uploadApi = storageOrigin + "/upload/storage/v1";
const chunkSize = 256 * 1024;
const maxAttempts = 5;
const maxRewriteRequests = 1024;

type SendRequest = (url: string, init: GoogleFetchInit, signal: AbortSignal) => Promise<Response>;
type RetryDelay = (attempt: number, signal: AbortSignal) => Promise<void>;

function retryable(err: unknown): boolean {
  if (err instanceof GoogleNetworkError) return true;
  if (!(err instanceof GoogleApiError)) return false;
  const status = err.statusCode;
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

async function retry<T>(action: () => Promise<T>, delay: RetryDelay, signal: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await action();
    } catch (err) {
      if (signal.aborted || attempt >= maxAttempts || !retryable(err)) throw err;
      await delay(attempt, signal);
    }
  }
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function objectPath(bucket: string, key: string): string {
  if (key === "" || key === "." || key === ".." || /[\uD800-\uDFFF]/u.test(key)) {
    throw new PortError("storage: invalid object name");
  }
  return `${bucketPath(bucket)}/o/${encodeURIComponent(key)}`;
}

function bucketPath(bucket: string): string {
  if (bucket === "" || bucket === "." || bucket === ".." || /[\uD800-\uDFFF]/u.test(bucket)) {
    throw new PortError("storage: invalid bucket name");
  }
  return `/b/${encodeURIComponent(bucket)}`;
}

function storageFailure(response: Response, missingObject = false): never {
  discardResponse(response);
  if (response.status === 404 && missingObject) throw errObjectNotExist;
  throw new GoogleApiError(response.status, `GCS request failed: HTTP ${response.status}`);
}

export interface ConfiguredGcsClient extends GcsClient {
  readonly hasCredentials: boolean;
}

// The interface stays structural for callers injecting the GCS seam. The
// constructor still accepts explicit credential bytes and exposes only their presence.
export const GcsClient = class implements ConfiguredGcsClient {
  readonly #hasCredentials: boolean;
  readonly #send: SendRequest;
  readonly #authorized: SendRequest;
  readonly #delay: RetryDelay;

  constructor(credentialsJson: Uint8Array | null, options: GcpTransportDeps = deps) {
    this.#hasCredentials = credentialsJson !== null;
    const token = createAccessTokenSource(storageScope, options, credentialsJson);
    const fetcher = options.fetch ?? ((url, init) => fetch(url, init));
    this.#send = async (url, init, signal) => {
      signal.throwIfAborted();
      try {
        return await fetcher(url, { ...init, signal, redirect: "manual" });
      } catch (err) {
        signal.throwIfAborted();
        throw classifyTransportError(err);
      }
    };
    this.#authorized = async (url, init, signal) => this.#send(url, {
      ...init,
      headers: { ...init.headers, Authorization: "Bearer " + await token(signal) },
    }, signal);
    this.#delay = async (attempt, signal) => {
      signal.throwIfAborted();
      const sample = options.random?.() ?? crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000;
      const max = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      const ms = Number.isFinite(sample) ? Math.floor(Math.max(0, Math.min(1, sample)) * max) : max;
      await waitFor((options.sleep ?? defaultSleep)(ms, signal), signal);
    };
  }

  get hasCredentials(): boolean {
    return this.#hasCredentials;
  }

  async attrs(signal: AbortSignal, bucket: string, key: string): Promise<{ updatedNs: bigint }> {
    const url = storageApi + objectPath(bucket, key);
    return retry(async () => {
      const response = await this.#authorized(url, { method: "GET" }, signal);
      if (!response.ok) storageFailure(response, true);
      const attrs = await googleResponseJson(response, "GCS: invalid object metadata");
      const updated = attrs["updated"];
      if (updated === undefined || updated === "") return { updatedNs: zeroTime };
      if (typeof updated === "string") {
        try {
          return { updatedNs: parseRFC3339Nano(updated) };
        } catch {
          // Use a fixed diagnostic without echoing the payload.
        }
      }
      throw new PortError("GCS: invalid object update time");
    }, this.#delay, signal);
  }

  async newReader(signal: AbortSignal, bucket: string, key: string): Promise<ReadableStream<Uint8Array>> {
    const url = storageApi + objectPath(bucket, key) + "?alt=media";
    return retry(async () => {
      const response = await this.#authorized(url, { method: "GET" }, signal);
      if (!response.ok) storageFailure(response, true);
      // No range was requested, so only a full-object 200 is a
      // complete read: a 206 partial body or a bodyless success
      // must not be handed off as the whole object. A zero-length
      // object still answers 200, with an empty (non-null) body
      // stream or an explicit Content-Length: 0.
      if (response.status !== 200) {
        discardResponse(response);
        throw new PortError(
          `GCS: unexpected media response status ${response.status}`,
        );
      }
      if (response.body === null) {
        if (response.headers.get("content-length") === "0") {
          return new ReadableStream({ start: (controller) => controller.close() });
        }
        throw new PortError("GCS: media response has no body");
      }
      // Once handed off, a media stream surfaces body errors to its caller.
      // The Go reader can reopen a broken stream with a generation-pinned range.
      return response.body;
    }, this.#delay, signal);
  }

  newWriter(signal: AbortSignal, bucket: string, key: string): GcsWriter {
    objectPath(bucket, key);
    return new ResumableWriter(signal, async (signal) => {
      const response = await this.#authorized(
        `${uploadApi}${bucketPath(bucket)}/o?uploadType=resumable`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=UTF-8" },
          body: JSON.stringify({ name: key }),
        },
        signal,
      );
      if (!response.ok) storageFailure(response);
      const location = response.headers.get("Location");
      discardResponse(response);
      return sessionUrl(location);
    }, this.#send, this.#delay);
  }

  async deleteObject(signal: AbortSignal, bucket: string, key: string): Promise<void> {
    // Go's default only retries deletes pinned to an object generation.
    const response = await this.#authorized(storageApi + objectPath(bucket, key), { method: "DELETE" }, signal);
    if (!response.ok) storageFailure(response, true);
    discardResponse(response);
  }

  async copyObject(signal: AbortSignal, bucket: string, from: string, to: string): Promise<void> {
    const base = storageApi + objectPath(bucket, from) + "/rewriteTo" + objectPath(bucket, to);
    let rewriteToken = "";
    for (let page = 0; page < maxRewriteRequests; page++) {
      signal.throwIfAborted();
      const params = rewriteToken === "" ? "" : "?" + new URLSearchParams({ rewriteToken });
      // No destination generation precondition, so Go does not retry rewrite.
      const response = await this.#authorized(base + params, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: "{}",
      }, signal);
      if (!response.ok) storageFailure(response, true);
      const result = await googleResponseJson(response, "GCS: invalid rewrite response");
      if (result["done"] === true) return;
      const next = result["rewriteToken"];
      if (typeof next !== "string" || next === "") throw new PortError("GCS: rewrite response has no continuation token");
      // The server can reuse a token for the same rewrite operation.
      rewriteToken = next;
    }
    throw new PortError("GCS: rewrite continuation limit exceeded");
  }

  async listObjects(signal: AbortSignal, bucket: string, prefix: string, delimiter: string, pageToken: string | null): Promise<GcsListPage> {
    const params = new URLSearchParams({ prefix });
    if (delimiter !== "") params.set("delimiter", delimiter);
    if (pageToken) params.set("pageToken", pageToken);
    const url = `${storageApi}${bucketPath(bucket)}/o?${params}`;
    return retry(async () => {
      const response = await this.#authorized(url, { method: "GET" }, signal);
      if (!response.ok) storageFailure(response);
      const result = await googleResponseJson(response, "GCS: invalid list response");
      const objects = result["items"] ?? [];
      const prefixes = result["prefixes"] ?? [];
      const token = result["nextPageToken"] ?? null;
      if (!Array.isArray(objects) || !Array.isArray(prefixes) || (token !== null && typeof token !== "string")) {
        throw new PortError("GCS: invalid list response");
      }
      const items = objects.map((object: unknown) => {
        const { name = "" } = responseObject(object, "GCS: invalid listed object");
        if (typeof name !== "string") throw new PortError("GCS: invalid object name in list response");
        return { name, prefix: "" };
      });
      for (const prefix of prefixes as unknown[]) {
        if (typeof prefix !== "string") throw new PortError("GCS: invalid prefix in list response");
        items.push({ name: "", prefix });
      }
      return { items, nextPageToken: token };
    }, this.#delay, signal);
  }
};

function sessionUrl(location: string | null): string {
  if (location !== null) {
    try {
      const url = new URL(location);
      // A resumable URI is itself a bearer credential. Keep it on the
      // Google upload origin and do not forward it through redirects.
      if (url.origin === storageOrigin && url.username === "" && url.password === "" &&
          url.hash === "" && url.pathname.startsWith("/upload/storage/v1/") &&
          url.searchParams.get("upload_id")) {
        return url.href;
      }
    } catch {
      // Do not echo the URI in the diagnostic.
    }
  }
  throw new PortError("GCS: invalid resumable upload session");
}

class ResumableWriter implements GcsWriter {
  readonly #cancel = new AbortController();
  readonly #signal: AbortSignal;
  readonly #initiate: (signal: AbortSignal) => Promise<string>;
  readonly #send: SendRequest;
  readonly #delay: RetryDelay;
  #session: string | undefined;
  // Retain at most one 256 KiB chunk. Keep a full last chunk until a
  // subsequent write proves it is non-final, so close can send the total.
  #buffer: Uint8Array<ArrayBuffer> | undefined;
  #used = 0;
  #offset = 0;
  #active: Promise<void> | undefined;
  #ending = false;
  #cleanup: Promise<void> | undefined;

  constructor(signal: AbortSignal, initiate: (signal: AbortSignal) => Promise<string>, send: SendRequest, delay: RetryDelay) {
    this.#signal = AbortSignal.any([signal, this.#cancel.signal]);
    this.#initiate = initiate;
    this.#send = send;
    this.#delay = delay;
  }

  write(chunk: Uint8Array): Promise<void> {
    return this.#run(async () => {
      const buffer = this.#buffer ??= new Uint8Array(chunkSize);
      for (let pos = 0; pos < chunk.length;) {
        if (this.#used === chunkSize) {
          await this.#upload(buffer, false);
          this.#used = 0;
        }
        const count = Math.min(chunkSize - this.#used, chunk.length - pos);
        buffer.set(chunk.subarray(pos, pos + count), this.#used);
        this.#used += count;
        pos += count;
      }
    });
  }

  async close(): Promise<void> {
    const active = this.#run(async () => {
      await this.#upload(this.#buffer?.subarray(0, this.#used) ?? new Uint8Array(0), true);
      this.#session = undefined;
      this.#buffer = undefined;
    });
    // A concurrent operation owns the writer and cannot be interrupted by
    // a second close. Only a successfully started close owns cleanup.
    if (this.#active !== active) return active;
    this.#ending = true;
    try {
      await active;
    } catch (err) {
      await this.abort().catch(() => undefined);
      throw err;
    }
  }

  abort(): Promise<void> {
    if (this.#cleanup !== undefined) return this.#cleanup;
    this.#ending = true;
    this.#cancel.abort();
    return this.#cleanup = (async () => {
      await this.#active?.catch(() => undefined);
      this.#buffer = undefined;
      if (this.#session === undefined) return;
      const session = this.#session;
      this.#session = undefined;
      // Cleanup uses its own deadline even when the caller was canceled.
      const response = await this.#send(session, { method: "DELETE" }, AbortSignal.timeout(5000));
      if (!response.ok && ![404, 410, 499].includes(response.status)) storageFailure(response);
      discardResponse(response);
    })();
  }

  #run(action: () => Promise<void>): Promise<void> {
    if (this.#ending || this.#active !== undefined) {
      return Promise.reject(new PortError("GCS: writer is closed, failed, or busy"));
    }
    const active = this.#active = Promise.resolve().then(() => {
      this.#signal.throwIfAborted();
      return action();
    });
    void active.then(
      () => { this.#active = undefined; },
      () => { this.#active = undefined; this.#ending = true; },
    );
    return active;
  }

  async #upload(chunk: Uint8Array<ArrayBuffer>, final: boolean): Promise<void> {
    const signal = this.#signal;
    signal.throwIfAborted();
    const session = this.#session ??= await this.#initiate(signal);
    const start = this.#offset;
    const end = start + chunk.length;
    const total = final ? String(end) : "*";
    let next = start;
    const put = async (range: string, body?: Uint8Array<ArrayBuffer>) => {
      const response = await this.#send(session, {
        method: "PUT",
        headers: { "Content-Range": range, "Content-Type": "application/octet-stream" },
        body: body ?? new Uint8Array(0),
      }, signal);
      if (response.status !== 200 && response.status !== 201 && response.status !== 308) storageFailure(response);
      discardResponse(response);
      return response;
    };

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        const range = next === end ? `bytes */${total}` : `bytes ${next}-${end - 1}/${total}`;
        response = await put(range, chunk.subarray(next - start));
      } catch (err) {
        if (signal.aborted || !retryable(err)) throw err;
        // Never initiate a replacement session after an ambiguous result.
        // A status probe can confirm a committed final chunk or reveal the
        // acknowledged offset before replaying bytes in the same session.
        await this.#delay(attempt, signal);
        response = await retry(() => put(`bytes */${total}`), this.#delay, signal);
      }
      if (response.status !== 308) {
        if (!final) throw new PortError("GCS: upload completed before close");
        this.#offset = end;
        return;
      }
      const range = response.headers.get("Range");
      const match = range === null ? null : /^bytes=0-(\d+)$/.exec(range);
      const received = range === null ? 0 : match === null ? NaN : Number(match[1]) + 1;
      if (!Number.isSafeInteger(received) || received < next || received > end) {
        throw new PortError("GCS: invalid resumable upload offset");
      }
      if (!final && received === end) {
        this.#offset = end;
        return;
      }
      if (attempt >= maxAttempts) throw new PortError("GCS: resumable upload did not complete");
      // All bytes acknowledged with a 308 still requires a commit probe.
      next = received;
      await this.#delay(attempt, signal);
    }
  }
}
