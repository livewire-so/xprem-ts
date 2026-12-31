// Handlers-local HTTP seam.
//
// TODO(port): replace with the router shard's internal/middleware/http.ts
// (RequestScope, Handler, statusText, httpError, body limits) once it is
// integrated; the shapes here mirror that seam so rewiring is an import
// swap. Body reading, form parsing, cache access, and response helpers
// below mirror Go net/http semantics the handlers rely on (streaming
// caps, http.Error header preservation, FormValue precedence) and move
// with the seam if the router package does not grow equivalents.

import { type ConfigLogger, configLogger } from "../../config/config.ts";
import type { AppConfig } from "../../config/apps.ts";
import { type Cache, getCache } from "../cache/cache.ts";
import type { CompressionEncoders } from "../compression/compression.ts";
import { sprintf } from "../gostd/fmt.ts";
import {
  type JsonDecoder,
  JsonStreamDecoder,
  errJsonEOF,
} from "../gostd/encoding_json.ts";
import { parseQuery } from "../gostd/net_url.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import type { RequestMeta } from "../auditlog/auditlog.ts";
import type { Clock } from "../types/clock.ts";
import { systemClock } from "../types/clock.ts";
import { PortError, errorsIs } from "../types/errors.ts";

// DashboardPrincipal is the authenticated dashboard session identity the
// router middleware resolves (services.DashboardPrincipal in Go). It
// lives here until the services package lands; the field names are the
// services shard's, so the move is mechanical.
export class DashboardPrincipal {
  userId = "";
  email = "";
  isAdmin = false;
  sessionVersion = 0n;

  constructor(init?: Partial<DashboardPrincipal>) {
    Object.assign(this, init);
  }
}

// CliCredential is the authenticated CLI API-key identity
// (services.CliCredential in Go).
export class CliCredential {
  appId = "";
  keyId = 0n;
  keyName = "";

  constructor(init?: Partial<CliCredential>) {
    Object.assign(this, init);
  }
}

// ServiceContext is the per-request context handed to services
// (services.ServiceContext in Go): the abort signal plus the request
// facts services audit and authorize against.
export interface ServiceContext {
  signal: AbortSignal;
  requestMeta?: RequestMeta;
  principal?: DashboardPrincipal | null;
  cliAuth?: CliCredential | null;
  app?: AppConfig | null;
  waitUntil?: (task: Promise<unknown>) => void;
}

// RequestScope carries everything the router resolved for one request
// that a handler may consult: route vars, the authenticated principal,
// the app a dashboard route is scoped to, preset response headers
// (security headers the middleware set before the handler ran), and the
// platform seams (clock, logger, cache, compression encoders, entropy)
// tests substitute.
export interface RequestScope {
  signal: AbortSignal;
  rawTarget: string;
  peerAddress: string;
  httpVersion: string;
  path: string;
  rawQuery: string;
  vars: Record<string, string>;
  principal: DashboardPrincipal | null;
  cliAuth: CliCredential | null;
  app: AppConfig | null;
  requestMeta: RequestMeta;
  tokenInfo: unknown;
  responseHeaders: Headers;
  clock: Clock;
  logger: ConfigLogger | null;
  getenv: (key: string) => string;
  waitUntil?: (task: Promise<unknown>) => void;
  cache?: Cache | null;
  encoders?: CompressionEncoders;
  randomBytes?: (length: number) => Uint8Array;
}

// Handler is one routed endpoint: a web Request plus its scope in, a
// web Response out. Handlers never throw for request-level failures;
// they render the Go error shape instead.
export type Handler = (
  request: Request,
  scope: RequestScope,
) => Promise<Response>;

// newRequestScope builds a scope with production defaults; tests and
// the router override the fields they resolved.
export function newRequestScope(
  init?: Partial<RequestScope>,
): RequestScope {
  const scope: RequestScope = {
    signal: new AbortController().signal,
    rawTarget: "",
    peerAddress: "",
    httpVersion: "HTTP/1.1",
    path: "",
    rawQuery: "",
    vars: {},
    principal: null,
    cliAuth: null,
    app: null,
    requestMeta: { ip: "", userAgent: "" },
    tokenInfo: null,
    responseHeaders: new Headers(),
    clock: systemClock,
    logger: null,
    getenv: () => "",
  };
  return Object.assign(scope, init);
}

// serviceContext projects a scope onto the context services receive.
export function serviceContext(scope: RequestScope): ServiceContext {
  return {
    signal: scope.signal,
    requestMeta: scope.requestMeta,
    principal: scope.principal,
    cliAuth: scope.cliAuth,
    app: scope.app,
    waitUntil: scope.waitUntil,
  };
}

// statusText is Go's http.StatusText: the canonical reason phrase, or
// "" for a code Go does not name.
const statusTexts: Record<number, string> = {
  100: "Continue",
  101: "Switching Protocols",
  102: "Processing",
  103: "Early Hints",
  200: "OK",
  201: "Created",
  202: "Accepted",
  203: "Non-Authoritative Information",
  204: "No Content",
  205: "Reset Content",
  206: "Partial Content",
  207: "Multi-Status",
  208: "Already Reported",
  226: "IM Used",
  300: "Multiple Choices",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  305: "Use Proxy",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Request Entity Too Large",
  414: "Request URI Too Long",
  415: "Unsupported Media Type",
  416: "Requested Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a teapot",
  421: "Misdirected Request",
  422: "Unprocessable Entity",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  427: "Precondition Required",
  428: "Too Many Requests",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  507: "Insufficient Storage",
  511: "Network Authentication Required",
};

export function statusText(status: number): string {
  return statusTexts[status] ?? "";
}

// httpError is Go's http.Error: the message plus a newline as
// text/plain, nosniff set, Content-Length dropped, and every other
// header the caller preset (the uploaded-content CSP, security
// headers) preserved. The preset is copied, never mutated.
export function httpError(
  message: string,
  status: number,
  preset?: Headers,
): Response {
  return httpErrorBytes(utf8Bytes(message), status, preset);
}

// httpErrorBytes is httpError for a message that is already bytes (an
// asset error body Go stringifies without transcoding): invalid UTF-8
// passes through untouched.
export function httpErrorBytes(
  message: Uint8Array,
  status: number,
  preset?: Headers,
): Response {
  const headers = new Headers(preset);
  headers.delete("Content-Length");
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  const body = new Uint8Array(message.length + 1);
  body.set(message);
  body[message.length] = 0x0a;
  return new Response(body, { status, headers });
}

// mergePresetHeaders lays preset headers under a response a service
// built: preset values survive unless the response set its own, and
// Vary accumulates from both. This is what keeps the uploaded-content
// CSP and middleware security headers on manifest/asset responses the
// protocol service renders itself.
export function mergePresetHeaders(
  response: Response,
  preset: Headers,
): Response {
  const headers = new Headers(preset);
  const presetVary = headers.get("Vary");
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() === "vary" && presetVary !== null) {
      headers.set("Vary", `${presetVary}, ${value}`);
    } else {
      headers.set(name, value);
    }
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// withResponseHeaders returns the response with the given headers set
// over it (the handler's own post-service header writes).
export function withResponseHeaders(
  response: Response,
  extra: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// jsonResponse renders pre-marshaled JSON bytes the way Go handlers
// that set Content-Type application/json and Write the marshaled value
// do: no trailing newline (Encoder sites append it before calling).
export function jsonResponse(
  status: number,
  json: string,
  preset?: Headers,
  extra?: Record<string, string>,
): Response {
  const headers = new Headers(preset);
  headers.set("Content-Type", "application/json");
  if (extra !== undefined) {
    for (const [name, value] of Object.entries(extra)) {
      headers.set(name, value);
    }
  }
  return new Response(json, { status, headers });
}

// noContentResponse is Go's w.WriteHeader(http.StatusNoContent) with
// whatever headers were preset.
export function noContentResponse(preset?: Headers): Response {
  return new Response(null, { status: 204, headers: new Headers(preset) });
}

// redirectResponse is Go's http.Redirect for the asset path: the
// Location header, and for GET the small HTML body naming the target
// (other methods get an empty body), Content-Type text/html unless the
// caller preset one.
export function redirectResponse(
  request: Request,
  location: string,
  status: number,
  preset?: Headers,
): Response {
  const headers = new Headers(preset);
  headers.set("Location", location);
  let body: string | null = null;
  if (request.method === "GET") {
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "text/html; charset=utf-8");
    }
    const escaped = location
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&#34;")
      .replaceAll("'", "&#39;");
    body = `<a href="${escaped}">${statusText(status)}</a>.\n`;
  }
  return new Response(body, { status, headers });
}

// logPrintf writes one Go log.Printf line through the scope logger (or
// the configured logger). Logging is diagnostics: a throwing sink
// never fails the request it was describing.
export function logPrintf(
  scope: RequestScope,
  format: string,
  ...args: unknown[]
): void {
  try {
    const line = sprintf(format, ...args);
    const logger = scope.logger ?? configLogger();
    logger.printf("%s", line);
  } catch {
    // Swallowed on purpose; see above.
  }
}

// newUuidString mints a random (v4) UUID string from the scope's
// entropy seam, falling back to the platform CSPRNG.
export function newUuidString(scope: RequestScope): string {
  const bytes = scope.randomBytes !== undefined
    ? scope.randomBytes(16)
    : crypto.getRandomValues(new Uint8Array(16));
  const b = new Uint8Array(bytes);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

// headerValue is Go's Header.Get: the first value, or "". Fetch
// Headers folds repeats into one ", "-joined value; that divergence is
// recorded in PORTING.md and callers that need the list (signature
// negotiation) parse the folded form, which is byte-identical to Go's
// own join.
export function headerValue(request: Request, name: string): string {
  return request.headers.get(name) ?? "";
}

// queryValues parses the request query the way Go's URL.Query does:
// the parse error is discarded and the pairs that did parse are kept.
export function queryValues(
  request: Request,
  scope: RequestScope,
): Map<string, string[]> {
  let raw = scope.rawQuery;
  if (raw === "") {
    const url = new URL(request.url);
    raw = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  }
  return parseQuery(raw).values;
}

// queryValue is Go's URL.Query().Get: first value, or "".
export function queryValue(
  request: Request,
  scope: RequestScope,
  name: string,
): string {
  return queryValues(request, scope).get(name)?.[0] ?? "";
}

// maxApiBodyBytes caps dashboard/API JSON bodies the way the router's
// body-limit middleware does (1 MiB).
export const maxApiBodyBytes = 1 << 20;

// errRequestBodyTooLarge mirrors the router body-limit seam's error
// (Go's http.MaxBytesReader failure text).
export const errRequestBodyTooLarge = new PortError(
  "http: request body too large",
  { code: "MaxBytesError" },
);

export interface CappedBody {
  bytes: Uint8Array;
  truncated: boolean;
}

// readBodyCapped reads the request body through its reader, stopping
// as soon as more than limit bytes have arrived: at most limit+1
// bytes are ever pulled from the stream, and the rest is cancelled,
// never buffered. truncated reports whether the body exceeded limit;
// bytes holds the first limit+1 bytes in that case (the prefix a
// streaming JSON decoder may still complete a value from, as Go's
// Decoder over MaxBytesReader can).
export async function readBodyCapped(
  request: Request,
  limit: number,
): Promise<CappedBody> {
  if (request.body === null) {
    return { bytes: new Uint8Array(0), truncated: false };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.length === 0) {
        continue;
      }
      total += value.length;
      if (total > limit + 1) {
        chunks.push(value.subarray(0, value.length - (total - (limit + 1))));
        total = limit + 1;
        await reader.cancel().catch(() => undefined);
        return { bytes: concatBytes(chunks, total), truncated: true };
      }
      chunks.push(value);
      if (total === limit + 1) {
        // One more read would tell whether the body ends exactly at
        // limit+1; Go's MaxBytesReader errors on the read past the
        // limit either way, so the body is over the cap.
        await reader.cancel().catch(() => undefined);
        return { bytes: concatBytes(chunks, total), truncated: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes: concatBytes(chunks, total), truncated: false };
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// decodeJsonBody is Go's json.NewDecoder(MaxBytesReader).Decode: one
// JSON value is stream-decoded from the capped prefix (trailing data
// is ignored, as Go ignores it), an empty body is errJsonEOF, and a
// value that cannot complete within the cap fails with
// errRequestBodyTooLarge instead of a syntax error at the cut.
export async function decodeJsonBody<T>(
  request: Request,
  limit: number,
  reader: (d: JsonDecoder) => T,
): Promise<T> {
  const { bytes, truncated } = await readBodyCapped(request, limit);
  const decoder = new JsonStreamDecoder(bytes);
  try {
    return decoder.decode(reader);
  } catch (err) {
    if (truncated && !errorsIs(err, errJsonEOF)) {
      throw errRequestBodyTooLarge;
    }
    throw err;
  }
}

// formValues is Go's ParseForm for the credential endpoints: for POST,
// PUT, and PATCH the urlencoded (or multipart) body parameters take
// precedence over the query, parse errors are ignored, and the body is
// capped (Go wraps it in MaxBytesReader before FormValue). A body over
// the cap contributes no parameters; the query still reads.
export async function formValues(
  request: Request,
  scope: RequestScope,
  limit: number,
): Promise<Map<string, string[]>> {
  const values = new Map<string, string[]>();
  const method = request.method.toUpperCase();
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const contentType = headerValue(request, "Content-Type");
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    if (mediaType === "application/x-www-form-urlencoded") {
      const { bytes, truncated } = await readBodyCapped(request, limit);
      if (!truncated) {
        for (const [name, list] of parseQuery(stringFromUtf8(bytes)).values) {
          values.set(name, [...list]);
        }
      }
    } else if (mediaType === "multipart/form-data") {
      const { bytes, truncated } = await readBodyCapped(request, limit);
      if (!truncated) {
        for (const part of parseMultipart(bytes, contentType)) {
          if (part.filename === null) {
            const existing = values.get(part.name);
            const text = stringFromUtf8(part.body);
            if (existing === undefined) values.set(part.name, [text]);
            else existing.push(text);
          }
        }
      }
    }
  }
  for (const [name, list] of queryValues(request, scope)) {
    const existing = values.get(name);
    if (existing === undefined) values.set(name, [...list]);
    else existing.push(...list);
  }
  return values;
}

// formValue is Go's FormValue: the first value for name, or "".
export async function formValue(
  request: Request,
  scope: RequestScope,
  name: string,
  limit: number,
): Promise<string> {
  return (await formValues(request, scope, limit)).get(name)?.[0] ?? "";
}

export interface MultipartPart {
  name: string;
  filename: string | null;
  contentType: string;
  body: Uint8Array;
}

// parseMultipart splits a capped multipart/form-data body into its
// parts in body order. Malformed input yields the parts that did
// parse, mirroring Go's ParseMultipartForm keeping what it read
// alongside its error (callers here treat a missing file as the
// failure, as the Go handler does).
export function parseMultipart(
  bytes: Uint8Array,
  contentType: string,
): MultipartPart[] {
  const boundary = multipartBoundary(contentType);
  if (boundary === "") {
    return [];
  }
  const delimiter = utf8Bytes(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let pos = indexOfBytes(bytes, delimiter, 0);
  while (pos >= 0) {
    let cursor = pos + delimiter.length;
    // "--" closes the form; CRLF (or bare LF) opens a part.
    if (bytes[cursor] === 0x2d && bytes[cursor + 1] === 0x2d) {
      break;
    }
    if (bytes[cursor] === 0x0d && bytes[cursor + 1] === 0x0a) cursor += 2;
    else if (bytes[cursor] === 0x0a) cursor += 1;
    else break;
    const headerEnd = indexOfBytes(bytes, utf8Bytes("\r\n\r\n"), cursor);
    const headerEndLf = indexOfBytes(bytes, utf8Bytes("\n\n"), cursor);
    let headersText: string;
    let bodyStart: number;
    if (headerEnd >= 0 && (headerEndLf < 0 || headerEnd <= headerEndLf)) {
      headersText = stringFromUtf8(bytes.subarray(cursor, headerEnd));
      bodyStart = headerEnd + 4;
    } else if (headerEndLf >= 0) {
      headersText = stringFromUtf8(bytes.subarray(cursor, headerEndLf));
      bodyStart = headerEndLf + 2;
    } else {
      break;
    }
    const next = indexOfBytes(bytes, delimiter, bodyStart);
    if (next < 0) {
      break;
    }
    // The CRLF before the delimiter belongs to the delimiter.
    let bodyEnd = next;
    if (bodyEnd >= 2 && bytes[bodyEnd - 2] === 0x0d && bytes[bodyEnd - 1] === 0x0a) {
      bodyEnd -= 2;
    } else if (bodyEnd >= 1 && bytes[bodyEnd - 1] === 0x0a) {
      bodyEnd -= 1;
    }
    const part = parsePartHeaders(headersText);
    if (part !== null) {
      parts.push({ ...part, body: bytes.subarray(bodyStart, bodyEnd) });
    }
    pos = next;
  }
  return parts;
}

function multipartBoundary(contentType: string): string {
  for (const piece of contentType.split(";").slice(1)) {
    const eq = piece.indexOf("=");
    if (eq < 0) continue;
    if (piece.slice(0, eq).trim().toLowerCase() === "boundary") {
      let value = piece.slice(eq + 1).trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.slice(1, -1);
      }
      return value;
    }
  }
  return "";
}

function parsePartHeaders(
  text: string,
): Omit<MultipartPart, "body"> | null {
  let disposition = "";
  let contentType = "";
  for (const line of text.split(/\r\n|\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "content-disposition") disposition = value;
    else if (name === "content-type") contentType = value;
  }
  if (!disposition.toLowerCase().startsWith("form-data")) {
    return null;
  }
  let name: string | null = null;
  let filename: string | null = null;
  for (const piece of disposition.split(";").slice(1)) {
    const eq = piece.indexOf("=");
    if (eq < 0) continue;
    const key = piece.slice(0, eq).trim().toLowerCase();
    let value = piece.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\");
    }
    if (key === "name") name = value;
    else if (key === "filename") filename = value;
  }
  if (name === null) {
    return null;
  }
  return { name, filename, contentType };
}

function indexOfBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  from: number,
): number {
  outer: for (let i = from; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

// errMissingFile is Go's http.ErrMissingFile.
export const errMissingFile = new PortError("http: no such file", {
  code: "ErrMissingFile",
});

// firstMultipartFile mirrors the Go helper: parse the multipart form
// (capped by the caller's limit through the reader, never buffered
// past it) and return the first file part as a stream. Go iterates
// the parsed file map, so with several file fields the choice is
// unspecified there; body order here is one of Go's possible orders.
export async function firstMultipartFile(
  request: Request,
  limit: number,
): Promise<ReadableStream<Uint8Array>> {
  const contentType = headerValue(request, "Content-Type");
  const { bytes, truncated } = await readBodyCapped(request, limit);
  if (truncated) {
    throw errRequestBodyTooLarge;
  }
  for (const part of parseMultipart(bytes, contentType)) {
    if (part.filename !== null) {
      const body = part.body;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          const chunkSize = 64 * 1024;
          for (let offset = 0; offset < body.length; offset += chunkSize) {
            controller.enqueue(
              body.subarray(offset, Math.min(body.length, offset + chunkSize)),
            );
          }
          controller.close();
        },
      });
    }
  }
  throw errMissingFile;
}

// Cache access the Go way: a miss or a backend error reads as "",
// writes and deletes are best-effort, and an uninitialized cache is a
// miss, never a request failure.
async function resolveScopeCache(
  scope: RequestScope,
): Promise<Cache | null> {
  if (scope.cache !== undefined) {
    return scope.cache;
  }
  try {
    return await getCache();
  } catch {
    return null;
  }
}

export async function cacheGet(
  scope: RequestScope,
  key: string,
): Promise<string> {
  try {
    const cache = await resolveScopeCache(scope);
    if (cache === null) return "";
    return await cache.get(key);
  } catch {
    return "";
  }
}

export async function cacheSet(
  scope: RequestScope,
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const cache = await resolveScopeCache(scope);
    if (cache === null) return;
    await cache.set(key, value, ttlSeconds);
  } catch {
    // Best-effort, as in Go.
  }
}

export async function cacheDelete(
  scope: RequestScope,
  key: string,
): Promise<void> {
  try {
    const cache = await resolveScopeCache(scope);
    if (cache === null) return;
    await cache.delete(key);
  } catch {
    // Best-effort, as in Go.
  }
}

// marshalSlice renders a Go slice: nil is null, empty is [].
export function marshalSlice<T>(
  list: readonly T[] | null,
  marshal: (value: T) => string,
): string {
  if (list === null) return "null";
  return `[${list.map(marshal).join(",")}]`;
}

// supervised runs background work (Go's fire-and-forget goroutines)
// under the scope's waitUntil when the platform offers one, absorbing
// and logging failures so nothing floats unhandled.
export function supervised(
  scope: RequestScope,
  task: () => Promise<void>,
): void {
  const run = (async () => {
    try {
      await task();
    } catch (err) {
      logPrintf(scope, "background task failed: %v", err);
    }
  })();
  if (scope.waitUntil !== undefined) {
    scope.waitUntil(run);
  }
}
