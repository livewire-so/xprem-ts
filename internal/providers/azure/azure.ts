// Port of internal/providers/azure/azure.go.
//
// SAS signing is pure HMAC-SHA256 with the account key and is implemented
// here (string-to-sign verified against the Azure SDK's output). The blob
// data plane is SharedKey-signed fetch against the Blob REST API (no
// Azure SDK dependency): block upload with commit-at-end, download,
// properties, delete, copy-from-URL and list, with the azblob default
// retry policy shape. Live Azure interoperability is unproven (fake-
// fetch judge tests only); request signing follows the documented
// SharedKey string-to-sign.

import { getEnv } from "../../../config/config.ts";
import { base64StdDecode, base64StdEncode } from "../../gostd/encoding_base64.ts";
import { Sha256 } from "../../gostd/crypto_sha256.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { pathEscape, queryEscape } from "../../gostd/net_url.ts";
import { trimSuffix, utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano } from "../../gostd/time.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { errorsAs, PortError } from "../../types/errors.ts";

// BlobPermissions mirrors sas.BlobPermissions; String() order is the SDK's
// canonical r,a,c,w,d,x,l,t,m,e,o,p,i sequence (verified against the SDK).
export class BlobPermissions {
  read = false;
  add = false;
  create = false;
  write = false;
  delete = false;
  deletePreviousVersion = false;
  list = false;
  tag = false;
  move = false;
  execute = false;
  ownership = false;
  permissions = false;
  setImmutabilityPolicy = false;

  constructor(init?: Partial<BlobPermissions>) {
    Object.assign(this, init);
  }

  toString(): string {
    let out = "";
    if (this.read) out += "r";
    if (this.add) out += "a";
    if (this.create) out += "c";
    if (this.write) out += "w";
    if (this.delete) out += "d";
    if (this.deletePreviousVersion) out += "x";
    if (this.list) out += "l";
    if (this.tag) out += "t";
    if (this.move) out += "m";
    if (this.execute) out += "e";
    if (this.ownership) out += "o";
    if (this.permissions) out += "p";
    if (this.setImmutabilityPolicy) out += "i";
    return out;
  }
}

// SharedKeyCredential mirrors azblob.SharedKeyCredential: account name plus
// the base64-decoded account key. Construction validates the key the way
// azblob.NewSharedKeyCredential does (base64 decode; empty name/key is
// rejected by sharedKeyCredential before this point, as in Go).
export class SharedKeyCredential {
  accountName: string;
  // The decoded account key never leaves this object: signing happens
  // through signStringToSign, so no caller can read or log the key.
  #accountKey: Uint8Array;

  constructor(accountName: string, accountKeyBase64: string) {
    this.accountName = accountName;
    try {
      this.#accountKey = base64StdDecode(accountKeyBase64);
    } catch (err) {
      // azblob.NewSharedKeyCredential's error, returned unwrapped by
      // both Go call sites (GetClient and SignBlobSAS).
      throw new PortError(
        sprintf(
          "failed to decode account key: %v",
          err instanceof Error ? err.message : String(err),
        ),
        { causes: [err] },
      );
    }
  }

  // signStringToSign returns the base64 HMAC-SHA256 SAS signature.
  signStringToSign(stringToSign: string): string {
    return base64StdEncode(hmacSha256(this.#accountKey, utf8Bytes(stringToSign)));
  }
}

// AzureResponseError carries the bloberror code the service answered
// (e.g. "BlobNotFound"); hasCode is bloberror.HasCode.
export class AzureResponseError extends PortError {
  readonly errorCode: string;
  constructor(message: string, errorCode: string) {
    super(message);
    this.errorCode = errorCode;
  }
}

export function azureHasCode(err: unknown, code: string): boolean {
  const found = errorsAs(err, AzureResponseError);
  return found !== null && found.errorCode === code;
}

export interface AzureListPage {
  names: (string | null)[];
  nextMarker: string | null;
}

// AzureClient is the azblob container-client surface objectstore uses,
// scoped to one container per call. It must honor the AbortSignal and
// throw AzureResponseError with the service error code. uploadStream
// is atomic (commit-at-end block upload; a failed upload leaves no
// partial blob and cancels the body it did not consume);
// downloadStream's body is caller-owned; list pages return a null or
// empty marker exactly when exhausted and never repeat one.
export interface AzureClient {
  getProperties(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<{ copyStatus: string | null }>;
  downloadStream(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<{ body: ReadableStream<Uint8Array>; lastModifiedNs: bigint | null }>;
  uploadStream(
    ctx: AbortSignal,
    container: string,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void>;
  deleteBlob(ctx: AbortSignal, container: string, key: string): Promise<void>;
  startCopyFromUrl(
    ctx: AbortSignal,
    container: string,
    key: string,
    sourceUrl: string,
  ): Promise<{ copyStatus: string | null }>;
  listBlobsFlat(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
  ): Promise<AzureListPage>;
  listBlobsHierarchy(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
  ): Promise<AzureListPage>;
}

// AzureBlobClient is the azblob.Client surface this package hands out:
// construction inputs plus the data-plane operations.
export interface AzureBlobClient extends AzureClient {
  serviceUrl: string;
  credential: SharedKeyCredential;
}

export type AzureFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer>;
    signal?: AbortSignal;
    redirect?: RequestRedirect;
  },
) => Promise<Response>;

export interface AzureTransportDeps {
  clock?: Clock;
  fetch?: AzureFetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface AzureProviderDeps extends AzureTransportDeps {
  // Constructs the data-plane client; default is the SharedKey fetch
  // client below, matching azblob.NewClientWithSharedKeyCredential's
  // offline construction (no network until first operation).
  newClient?: (
    serviceUrl: string,
    credential: SharedKeyCredential,
  ) => AzureBlobClient;
}

let deps: AzureProviderDeps = {};

export function initAzureProvider(next: AzureProviderDeps): void {
  deps = { ...next };
  // A new composition root means a new client, as a process restart would.
  azClient = null;
  azClientErr = null;
  azClientInitialized = false;
  transportClients = new WeakMap();
}

let azClient: AzureBlobClient | null = null;
let azClientErr: PortError | null = null;
let azClientInitialized = false;

// resolveServiceUrl returns the blob service endpoint: AZURE_BLOB_ENDPOINT
// when set (Azurite, private endpoints), otherwise the standard public
// endpoint derived from the account name.
export function resolveServiceUrl(): string {
  const endpoint = getEnv("AZURE_BLOB_ENDPOINT");
  if (endpoint !== "") {
    return trimSuffix(endpoint, "/");
  }
  const accountName = getEnv("AZURE_STORAGE_ACCOUNT_NAME");
  if (accountName === "") {
    return "";
  }
  return sprintf("https://%s.blob.core.windows.net", accountName);
}

export function sharedKeyCredential(): SharedKeyCredential {
  const accountName = getEnv("AZURE_STORAGE_ACCOUNT_NAME");
  const accountKey = getEnv("AZURE_STORAGE_ACCOUNT_KEY");
  if (accountName === "" || accountKey === "") {
    throw new PortError(
      "AZURE_STORAGE_ACCOUNT_NAME or AZURE_STORAGE_ACCOUNT_KEY not set",
    );
  }
  return new SharedKeyCredential(accountName, accountKey);
}

let transportClients = new WeakMap<object, AzureBlobClient>();
const defaultTransport: AzureTransportDeps = {};

export function getClient(
  options: AzureTransportDeps = defaultTransport,
): AzureBlobClient {
  if (options !== defaultTransport) {
    const existing = transportClients.get(options);
    if (existing !== undefined) return existing;
    const cred = sharedKeyCredential();
    const serviceUrl = resolveServiceUrl();
    if (serviceUrl === "") {
      throw new PortError("unable to resolve the Azure blob service URL");
    }
    const client =
      deps.newClient === undefined
        ? new SharedKeyBlobClient(serviceUrl, cred, { ...deps, ...options })
        : deps.newClient(serviceUrl, cred);
    transportClients.set(options, client);
    return client;
  }
  if (!azClientInitialized) {
    azClientInitialized = true;
    try {
      const cred = sharedKeyCredential();
      const serviceUrl = resolveServiceUrl();
      if (serviceUrl === "") {
        throw new PortError("unable to resolve the Azure blob service URL");
      }
      // azblob.NewClientWithSharedKeyCredential parses the service URL
      // at construction; a malformed endpoint fails here, not at the
      // first blob operation.
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(serviceUrl);
      } catch (err) {
        throw new PortError(
          sprintf(
            "error initializing Azure blob client: failed to parse service URL: %v",
            err instanceof Error ? err.message : String(err),
          ),
          { causes: [err] },
        );
      }
      if (
        (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") ||
        parsedUrl.host === ""
      ) {
        throw new PortError(
          sprintf(
            "error initializing Azure blob client: invalid service URL %q",
            serviceUrl,
          ),
        );
      }
      try {
        azClient =
          deps.newClient === undefined
            ? new SharedKeyBlobClient(serviceUrl, cred, deps)
            : deps.newClient(serviceUrl, cred);
      } catch (err) {
        throw new PortError(
          sprintf(
            "error initializing Azure blob client: %v",
            err instanceof Error ? err.message : String(err),
          ),
          { causes: [err] },
        );
      }
    } catch (err) {
      azClientErr =
        err instanceof PortError
          ? err
          : new PortError(String(err), { causes: [err] });
    }
  }
  if (azClientErr !== null) {
    throw azClientErr;
  }
  return azClient as AzureBlobClient;
}

// hmacSha256 is the pure HMAC over gostd SHA-256 (sync; SAS signing is
// not a WebCrypto boundary, PORTING.md section 9 / D-22).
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

// The SAS version the pinned Azure SDK signs with (sv parameter and the
// string-to-sign version field); verified against SDK output.
export const sasVersion = "2026-06-06";

function formatSasTime(unixNanos: bigint): string {
  // The SDK formats with "2006-01-02T15:04:05Z", truncating fractions.
  const seconds = unixNanos / 1_000_000_000n;
  return formatRFC3339Nano(seconds * 1_000_000_000n);
}

// signBlobSas returns a full SAS URL for a single blob. Signing is pure
// HMAC with the account key, no network call involved. The start time
// sits in the past to tolerate clock skew between this server and Azure.
// expiryNs is Go's time.Duration (nanoseconds).
export function signBlobSas(
  containerName: string,
  blobPath: string,
  permissions: BlobPermissions,
  expiryNs: bigint,
): string {
  const cred = sharedKeyCredential();
  const serviceUrl = resolveServiceUrl();
  if (serviceUrl === "") {
    throw new PortError("unable to resolve the Azure blob service URL");
  }
  let protocol = "https";
  if (serviceUrl.startsWith("http://")) {
    // Azurite and other local emulators serve plain HTTP.
    protocol = "https,http";
  }
  if (containerName === "") {
    throw new PortError("error signing SAS: container name must not be empty");
  }
  const permissionString = permissions.toString();
  if (permissionString === "") {
    // The SDK refuses to sign a SAS that grants nothing.
    throw new PortError("error signing SAS: permissions must not be empty");
  }
  const nowNs = (deps.clock ?? systemClock).nowWallNs();
  const startTime = formatSasTime(nowNs - 5n * 60n * 1_000_000_000n);
  const expiryTime = formatSasTime(nowNs + expiryNs);
  // Blob SAS string-to-sign (service version >= 2020-12-06): signed
  // permissions, start, expiry, canonicalized resource, identifier, IP,
  // protocol, version, resource, snapshot time, encryption scope, then
  // the five response-header overrides — 16 newline-joined fields.
  // An empty blobPath signs a container SAS (sr=c): the canonicalized
  // resource stops at the container, as the SDK does when BlobName is
  // empty. The URL keeps the Go wrapper's fmt shape either way.
  const signedResource = blobPath === "" ? "c" : "b";
  const canonicalizedResource =
    blobPath === ""
      ? `/blob/${cred.accountName}/${containerName}`
      : `/blob/${cred.accountName}/${containerName}/${blobPath}`;
  const stringToSign = [
    permissionString,
    startTime,
    expiryTime,
    canonicalizedResource,
    "",
    "",
    protocol,
    sasVersion,
    signedResource,
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ].join("\n");
  let signature: string;
  try {
    signature = cred.signStringToSign(stringToSign);
  } catch (err) {
    throw new PortError(
      sprintf(
        "error signing SAS: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  // Go url.Values.Encode: keys sorted, query escaping.
  const params: [string, string][] = [
    ["se", expiryTime],
    ["sig", signature],
    ["sp", permissionString],
    ["spr", protocol],
    ["sr", signedResource],
    ["st", startTime],
    ["sv", sasVersion],
  ];
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = params
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
  return sprintf(
    "%s/%s/%s?%s",
    serviceUrl,
    containerName,
    escapeBlobPath(blobPath),
    query,
  );
}

// escapeBlobPath escapes each path segment while keeping the "/"
// separators, matching how the SDK clients build blob URLs.
export function escapeBlobPath(blobPath: string): string {
  return blobPath
    .split("/")
    .map((segment) => pathEscape(segment))
    .join("/");
}

// --- SharedKey data plane ------------------------------------------------

const maxTries = 4; // azblob default RetryOptions.MaxTries
const blockSize = 8 * 1024 * 1024;

class AzureNetworkError extends PortError {}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

function xmlUnescape(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replaceAll("&amp;", "&");
}

function xmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// extractListPage parses the EnumerationResults document: Blob/Name and
// BlobPrefix/Name entries in document order per section, NextMarker.
// The service XML is machine-generated with a fixed shape; anything
// that does not carry the root element is refused, never guessed.
function extractListPage(xml: string): AzureListPage {
  if (!xml.includes("<EnumerationResults")) {
    throw new PortError("azure: invalid list response");
  }
  const names: (string | null)[] = [];
  for (const match of xml.matchAll(/<Blob><Name>([\s\S]*?)<\/Name>/g)) {
    names.push(xmlUnescape(match[1]));
  }
  for (const match of xml.matchAll(/<BlobPrefix><Name>([\s\S]*?)<\/Name>/g)) {
    names.push(xmlUnescape(match[1]));
  }
  const marker = /<NextMarker>([\s\S]*?)<\/NextMarker>/.exec(xml);
  return {
    names,
    nextMarker: marker === null || marker[1] === "" ? null : xmlUnescape(marker[1]),
  };
}

function httpDate(wallNs: bigint): string {
  // RFC 1123 GMT, the x-ms-date shape.
  return new Date(Number(wallNs / 1_000_000n)).toUTCString();
}

class SharedKeyBlobClient implements AzureBlobClient {
  serviceUrl: string;
  credential: SharedKeyCredential;
  #clock: Clock;
  #fetch: AzureFetch;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #random: () => number;

  constructor(
    serviceUrl: string,
    credential: SharedKeyCredential,
    options: AzureTransportDeps,
  ) {
    this.serviceUrl = serviceUrl;
    this.credential = credential;
    this.#clock = options.clock ?? systemClock;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#sleep =
      options.sleep ??
      ((ms, signal) =>
        new Promise((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }));
    this.#random =
      options.random ??
      (() => crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000);
  }

  #blobUrl(container: string, key: string): string {
    return `${this.serviceUrl}/${container}/${escapeBlobPath(key)}`;
  }

  // sign builds the SharedKey Authorization header for one request.
  // CanonicalizedResource is /<account><absolute path> plus sorted,
  // lowercased query parameters; CanonicalizedHeaders are the sorted
  // x-ms-* headers. Content-Length signs as "" when zero (service
  // version >= 2015-02-21 rule).
  #sign(
    method: string,
    url: string,
    headers: Record<string, string>,
    contentLength: number,
    contentType: string,
  ): Record<string, string> {
    const signed: Record<string, string> = {
      ...headers,
      "x-ms-date": httpDate(this.#clock.nowWallNs()),
      "x-ms-version": sasVersion,
    };
    const canonicalHeaders = Object.entries(signed)
      .filter(([name]) => name.toLowerCase().startsWith("x-ms-"))
      .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([name, value]) => `${name}:${value}`)
      .join("\n");
    const parsed = new URL(url);
    let resource = `/${this.credential.accountName}${decodeURIComponent(parsed.pathname)}`;
    const params = [...parsed.searchParams.entries()]
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [name, value] of params) {
      resource += `\n${name}:${value}`;
    }
    const stringToSign = [
      method,
      "",
      "",
      contentLength === 0 ? "" : String(contentLength),
      "",
      contentType,
      "",
      "",
      "",
      "",
      "",
      "",
      canonicalHeaders,
      resource,
    ].join("\n");
    signed["Authorization"] =
      `SharedKey ${this.credential.accountName}:` +
      this.credential.signStringToSign(stringToSign);
    return signed;
  }

  async #send(
    ctx: AbortSignal,
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | Uint8Array<ArrayBuffer> | undefined,
    contentType: string,
  ): Promise<Response> {
    const contentLength =
      body === undefined
        ? 0
        : typeof body === "string"
          ? utf8Bytes(body).length
          : body.length;
    for (let attempt = 1; ; attempt++) {
      ctx.throwIfAborted();
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method,
          headers: this.#sign(method, url, headers, contentLength, contentType),
          body,
          signal: ctx,
          // Never follow a redirect carrying the Authorization header.
          redirect: "manual",
        });
      } catch (err) {
        ctx.throwIfAborted();
        if (attempt >= maxTries) {
          throw new AzureNetworkError(
            `azure: network request failed: ${err instanceof Error ? err.message : String(err)}`,
            { causes: [err] },
          );
        }
        await this.#delay(attempt, ctx, null);
        continue;
      }
      if (retryableStatus(response.status) && attempt < maxTries) {
        const retryAfter = response.headers.get("Retry-After");
        await response.body?.cancel().catch(() => undefined);
        await this.#delay(attempt, ctx, retryAfter);
        continue;
      }
      return response;
    }
  }

  async #delay(
    attempt: number,
    ctx: AbortSignal,
    retryAfter: string | null,
  ): Promise<void> {
    let ms: number;
    const seconds = retryAfter === null ? NaN : Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      ms = Math.min(seconds * 1000, 30_000);
    } else {
      const cap = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      const sample = this.#random();
      ms = Number.isFinite(sample)
        ? Math.floor(Math.max(0, Math.min(1, sample)) * cap)
        : cap;
    }
    await this.#sleep(ms, ctx);
  }

  async #failure(response: Response): Promise<never> {
    let code = response.headers.get("x-ms-error-code") ?? "";
    let message = "";
    try {
      const text = await response.text();
      if (code === "") {
        code = /<Code>([\s\S]*?)<\/Code>/.exec(text)?.[1] ?? "";
      }
      message = /<Message>([\s\S]*?)<\/Message>/.exec(text)?.[1] ?? "";
    } catch {
      // Header code / status still identify the failure.
    }
    if (code === "") {
      code = response.status === 404 ? "BlobNotFound" : `HTTP${response.status}`;
    }
    throw new AzureResponseError(
      `azure: ${code} (HTTP ${response.status})${message === "" ? "" : `: ${xmlUnescape(message)}`}`,
      xmlUnescape(code),
    );
  }

  async getProperties(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<{ copyStatus: string | null }> {
    const response = await this.#send(
      ctx, "HEAD", this.#blobUrl(container, key), {}, undefined, "",
    );
    if (!response.ok) await this.#failure(response);
    await response.body?.cancel().catch(() => undefined);
    return { copyStatus: response.headers.get("x-ms-copy-status") };
  }

  async downloadStream(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<{ body: ReadableStream<Uint8Array>; lastModifiedNs: bigint | null }> {
    const response = await this.#send(
      ctx, "GET", this.#blobUrl(container, key), {}, undefined, "",
    );
    if (!response.ok) await this.#failure(response);
    const lastModified = response.headers.get("Last-Modified");
    const parsedMs = lastModified === null ? NaN : Date.parse(lastModified);
    return {
      body:
        response.body ??
        new ReadableStream({ start: (c) => c.close() }),
      lastModifiedNs: Number.isFinite(parsedMs)
        ? BigInt(parsedMs) * 1_000_000n
        : null,
    };
  }

  async uploadStream(
    ctx: AbortSignal,
    container: string,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const url = this.#blobUrl(container, key);
    const reader = body.getReader();
    const blockIds: string[] = [];
    // A full block is held until a subsequent byte proves the upload
    // is multi-block; a stream that ends within one block (including
    // empty and exactly-one-block) is a single atomic Put Blob.
    let held: Uint8Array<ArrayBuffer> | null = null;
    let pending: Uint8Array<ArrayBuffer> | null = null;
    let pendingUsed = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        while (offset < value.length) {
          if (held !== null) {
            await this.#putBlock(ctx, url, blockIds, held);
            held = null;
          }
          pending ??= new Uint8Array(blockSize);
          const count = Math.min(blockSize - pendingUsed, value.length - offset);
          pending.set(value.subarray(offset, offset + count), pendingUsed);
          pendingUsed += count;
          offset += count;
          if (pendingUsed === blockSize) {
            held = pending;
            pending = null;
            pendingUsed = 0;
          }
        }
      }
      if (blockIds.length === 0) {
        const data = held ?? (pending === null
          ? new Uint8Array(0)
          : pending.subarray(0, pendingUsed));
        await this.#putBlob(ctx, url, data);
        return;
      }
      if (held !== null) {
        await this.#putBlock(ctx, url, blockIds, held);
      } else if (pending !== null && pendingUsed > 0) {
        await this.#putBlock(ctx, url, blockIds, pending.subarray(0, pendingUsed));
      }
      const list =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<BlockList>${blockIds.map((id) => `<Latest>${xmlEscape(id)}</Latest>`).join("")}</BlockList>`;
      const response = await this.#send(
        ctx, "PUT", `${url}?comp=blocklist`,
        { "x-ms-blob-content-type": "application/octet-stream" },
        list, "text/plain; charset=UTF-8",
      );
      if (!response.ok) await this.#failure(response);
      await response.body?.cancel().catch(() => undefined);
    } catch (err) {
      // Uncommitted blocks are garbage-collected by the service; the
      // previous blob (or its absence) stands. Cancel the source.
      await reader.cancel().catch(() => undefined);
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  async #putBlob(
    ctx: AbortSignal,
    url: string,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const response = await this.#send(
      ctx, "PUT", url,
      { "x-ms-blob-type": "BlockBlob" },
      data, "application/octet-stream",
    );
    if (!response.ok) await this.#failure(response);
    await response.body?.cancel().catch(() => undefined);
  }

  async #putBlock(
    ctx: AbortSignal,
    url: string,
    blockIds: string[],
    data: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const blockId = base64StdEncode(
      utf8Bytes(String(blockIds.length).padStart(6, "0")),
    );
    const response = await this.#send(
      ctx, "PUT",
      `${url}?comp=block&blockid=${queryEscape(blockId)}`,
      {}, data, "application/octet-stream",
    );
    if (!response.ok) await this.#failure(response);
    await response.body?.cancel().catch(() => undefined);
    blockIds.push(blockId);
  }

  async deleteBlob(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<void> {
    const response = await this.#send(
      ctx, "DELETE", this.#blobUrl(container, key), {}, undefined, "",
    );
    if (!response.ok) await this.#failure(response);
    await response.body?.cancel().catch(() => undefined);
  }

  async startCopyFromUrl(
    ctx: AbortSignal,
    container: string,
    key: string,
    sourceUrl: string,
  ): Promise<{ copyStatus: string | null }> {
    const response = await this.#send(
      ctx, "PUT", this.#blobUrl(container, key),
      { "x-ms-copy-source": sourceUrl }, undefined, "",
    );
    if (!response.ok) await this.#failure(response);
    await response.body?.cancel().catch(() => undefined);
    return { copyStatus: response.headers.get("x-ms-copy-status") };
  }

  async #list(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
    delimiter: string,
  ): Promise<AzureListPage> {
    const params = new URLSearchParams({
      resttype: "container",
      comp: "list",
      prefix,
    });
    if (delimiter !== "") params.set("delimiter", delimiter);
    if (marker !== null && marker !== "") params.set("marker", marker);
    const response = await this.#send(
      ctx, "GET", `${this.serviceUrl}/${container}?${params}`,
      {}, undefined, "",
    );
    if (!response.ok) await this.#failure(response);
    return extractListPage(await response.text());
  }

  listBlobsFlat(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
  ): Promise<AzureListPage> {
    return this.#list(ctx, container, prefix, marker, "");
  }

  listBlobsHierarchy(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
  ): Promise<AzureListPage> {
    return this.#list(ctx, container, prefix, marker, "/");
  }
}
