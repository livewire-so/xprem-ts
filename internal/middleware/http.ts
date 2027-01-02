// Shared HTTP types and helpers for routing, middleware and handlers.
//
// The handler shape is the frozen entry-point shape (cmd/api/boot.ts
// FetchHandler) plus the explicit request scope PORTING.md section 7
// requires: Go's context.Context values (principal, CLI credential, app,
// request meta, mux vars) travel in RequestScope, never in ambient state.
// rawTarget / peerAddress / httpVersion are the stage-4 frozen context
// fields (docs/porting/interface-decisions.md section 6).
//
// The helpers below mirror the Go net/http semantics handlers rely on:
// http.Error header preservation, streaming body caps, FormValue
// precedence, multipart parsing, redirect resolution. Error renderers
// with the RFC 7807 problem shape live in internal/handlers/errors.ts
// (handlers.RenderError in Go); this file owns only the transport-level
// shapes.

import { type ConfigLogger, configLogger } from "../../config/config.ts";
import type { AppConfig } from "../../config/apps.ts";
import type { RequestMeta } from "../auditlog/auditlog.ts";
import { type Cache, getCache } from "../cache/cache.ts";
import type { CompressionEncoders } from "../compression/compression.ts";
import { sprintf } from "../gostd/fmt.ts";
import {
  type JsonDecoder,
  JsonStreamDecoder,
  JsonSyntaxError,
  JsonUnmarshalTypeError,
  errJsonEOF,
  errJsonUnexpectedEOF,
} from "../gostd/encoding_json.ts";
import { parseQuery } from "../gostd/net_url.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import type { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import type {
  CliCredential,
  ServiceContext,
} from "../services/request_context.ts";
import type { Clock } from "../types/clock.ts";
import { PortError, errorsIs } from "../types/errors.ts";

// TokenInfo mirrors the MCP SDK auth.TokenInfo fields the OAuth middleware
// plants (userId, scopes, expiration, extra). expiration is bigint Unix
// nanoseconds (PORTING.md section 8).
export interface TokenInfo {
  userId: string;
  scopes: string[];
  expirationNs: bigint;
  extra: Map<string, unknown>;
}

export interface RequestScope {
  // Go context.Context cancellation half. Required: work that Go would
  // cancel on disconnect must observe it (PORTING.md section 7).
  signal: AbortSignal;
  rawTarget: string | null;
  peerAddress: string | null;
  httpVersion: string | null;
  // Decoded path Go puts in r.URL.Path, after any public-path prefix strip.
  // The router matches on this, never on Request.url (section 11 raw target).
  path: string;
  rawQuery: string;
  // mux.Vars(r): filled by the router at match time, merged across
  // PathPrefix subrouters.
  vars: Record<string, string>;
  principal: DashboardPrincipal | null;
  cliAuth: CliCredential | null;
  app: AppConfig | null;
  requestMeta: RequestMeta | null;
  tokenInfo: TokenInfo | null;
  // Headers middleware set on Go's ResponseWriter before the handler ran
  // (CORS). The router merges them into the final response without
  // overwriting a header the handler set itself, matching Go's
  // Header().Set ordering for the cases this shard produces.
  responseHeaders: Headers;
  // Dependencies supplied by the composition root.
  clock: Clock | null;
  logger: ConfigLogger | null;
  getenv: ((key: string) => string) | null;
  waitUntil?: ((task: Promise<unknown>) => void) | null;
  cache?: Cache | null;
  encoders?: CompressionEncoders;
  randomBytes?: (length: number) => Uint8Array;
}

export type Handler = (
  request: Request,
  scope: RequestScope,
) => Promise<Response>;

export type MiddlewareFunc = (next: Handler) => Handler;

export function newRequestScope(init?: Partial<RequestScope>): RequestScope {
  return {
    signal: init?.signal ?? new AbortController().signal,
    rawTarget: init?.rawTarget ?? null,
    peerAddress: init?.peerAddress ?? null,
    httpVersion: init?.httpVersion ?? null,
    path: init?.path ?? "/",
    rawQuery: init?.rawQuery ?? "",
    vars: init?.vars ?? {},
    principal: init?.principal ?? null,
    cliAuth: init?.cliAuth ?? null,
    app: init?.app ?? null,
    requestMeta: init?.requestMeta ?? null,
    tokenInfo: init?.tokenInfo ?? null,
    responseHeaders: init?.responseHeaders ?? new Headers(),
    clock: init?.clock ?? null,
    logger: init?.logger ?? null,
    getenv: init?.getenv ?? null,
    waitUntil: init?.waitUntil,
    cache: init?.cache,
    encoders: init?.encoders,
    randomBytes: init?.randomBytes,
  };
}

// withScope is Go's r.WithContext(WithX(ctx, v)): a derived scope, parent
// untouched. vars and responseHeaders stay shared, as mux vars and the
// ResponseWriter header map are shared across Go context derivation.
export function withScope(
  scope: RequestScope,
  patch: Partial<RequestScope>,
): RequestScope {
  return { ...scope, ...patch };
}

// serviceContextOf passes the request's cancellation signal, identity,
// audit metadata, entry-point values and background task hook to services.
export function serviceContextOf(scope: RequestScope): ServiceContext {
  return {
    signal: scope.signal,
    principal: scope.principal,
    cliAuth: scope.cliAuth,
    app: scope.app,
    requestMeta: scope.requestMeta ?? undefined,
    peerAddress: scope.peerAddress,
    rawTarget: scope.rawTarget,
    httpVersion: scope.httpVersion,
    getenv: scope.getenv,
    waitUntil: scope.waitUntil,
  };
}

export { serviceContextOf as serviceContext };

// http.NotFound.
export function httpNotFound(): Response {
  return httpError("404 page not found", 404);
}

// mergeScopeHeaders folds middleware-set headers into the final response.
// A header the handler set wins (Go Header().Set after middleware), except
// Vary, which accumulates (Go Header().Add).
export function mergeScopeHeaders(
  response: Response,
  scopeHeaders: Headers,
): Response {
  let changed = false;
  const headers = new Headers(response.headers);
  scopeHeaders.forEach((value, name) => {
    if (name.toLowerCase() === "vary") {
      const existing = headers.get("Vary");
      if (existing === null) {
        headers.set("Vary", value);
        changed = true;
      } else if (
        !existing.split(",").some((part) => part.trim() === value)
      ) {
        headers.set("Vary", existing + ", " + value);
        changed = true;
      }
    } else if (!headers.has(name)) {
      headers.set(name, value);
      changed = true;
    }
  });
  if (!changed) return response;
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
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

// sanitizeHttpStatus keeps a status inside what a final HTTP response
// can carry. Go's WriteHeader panics outside 100-999 and its server
// strips bodies from 1xx/204/304 on the wire; a fetch Response cannot
// even be constructed for 1xx or outside 200-599. A typed service
// error carrying 0, 200, or 999 is a bug, not a status: it renders as
// a plain 500 instead of crashing the handler or answering an error
// body with a success status. Callers that must not leak the typed
// message on that path validate before calling (see errors.ts).
export function sanitizeHttpStatus(status: number): number {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    return 500;
  }
  return status;
}

// isNullBodyStatus reports whether fetch forbids a body for the
// status (204, 205, 304); Go strips the body for 204 and 304 on the
// wire, so dropping it here matches what a client would receive.
export function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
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
  const finalStatus = sanitizeHttpStatus(status);
  if (isNullBodyStatus(finalStatus)) {
    // Go writes the message but its server discards the body for
    // 204/304; fetch refuses to construct the response at all.
    return new Response(null, { status: finalStatus, headers });
  }
  const body = new Uint8Array(message.length + 1);
  body.set(message);
  body[message.length] = 0x0a;
  return new Response(body, { status: finalStatus, headers });
}

// setCookieValues reads the individual Set-Cookie values of a Headers
// object. The folded ", "-joined form Headers.get returns corrupts
// cookies whose Expires attribute contains a comma, so cookie lists
// are always moved value by value (getSetCookie where the platform
// offers it, which Node and Bun both do).
function setCookieValues(headers: Headers): string[] {
  const getter = (headers as { getSetCookie?: () => string[] })
    .getSetCookie;
  if (typeof getter === "function") {
    return getter.call(headers);
  }
  const folded = headers.get("Set-Cookie");
  return folded === null ? [] : [folded];
}

// applyExtraHeaders writes handler-owned headers over a header set:
// ordinary names Set (replace), matching Go's Header().Set. The two
// accumulating names follow Go's Add instead: Vary appends to any
// existing value rather than replacing it, and Set-Cookie appends a
// new cookie instead of discarding the ones already present.
function applyExtraHeaders(
  headers: Headers,
  extra: Record<string, string>,
): void {
  for (const [name, value] of Object.entries(extra)) {
    const lower = name.toLowerCase();
    if (lower === "vary") {
      const existing = headers.get("Vary");
      headers.set("Vary", existing === null ? value : `${existing}, ${value}`);
    } else if (lower === "set-cookie") {
      headers.append("Set-Cookie", value);
    } else {
      headers.set(name, value);
    }
  }
}

// mergePresetHeaders lays preset headers under a response a service
// built: preset values survive unless the response set its own, Vary
// accumulates from both (Go Header.Add on each side), and Set-Cookie
// values from both sides survive individually instead of folding
// into one comma-joined value. This is what keeps the
// uploaded-content CSP and middleware security headers on
// manifest/asset responses the protocol service renders itself.
export function mergePresetHeaders(
  response: Response,
  preset: Headers,
): Response {
  const headers = new Headers(preset);
  const presetVary = headers.get("Vary");
  const presetCookies = setCookieValues(preset);
  const responseCookies = setCookieValues(response.headers);
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === "set-cookie") {
      return; // re-added value by value below
    }
    if (lower === "vary" && presetVary !== null) {
      headers.set("Vary", `${presetVary}, ${value}`);
    } else {
      headers.set(name, value);
    }
  });
  headers.delete("Set-Cookie");
  for (const cookie of [...presetCookies, ...responseCookies]) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// withResponseHeaders returns the response with the given headers set
// over it (the handler's own post-service header writes; Vary and
// Set-Cookie accumulate, see applyExtraHeaders).
export function withResponseHeaders(
  response: Response,
  extra: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  // Rebuild Set-Cookie value by value: the Headers copy above folds
  // it, and an append on top of the folded value would corrupt it.
  const cookies = setCookieValues(response.headers);
  headers.delete("Set-Cookie");
  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }
  applyExtraHeaders(headers, extra);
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
    applyExtraHeaders(headers, extra);
  }
  const finalStatus = sanitizeHttpStatus(status);
  return new Response(isNullBodyStatus(finalStatus) ? null : json, {
    status: finalStatus,
    headers,
  });
}

// noContentResponse is Go's w.WriteHeader(http.StatusNoContent) with
// whatever headers were preset.
export function noContentResponse(preset?: Headers): Response {
  return new Response(null, { status: 204, headers: new Headers(preset) });
}

// redirectResponse is Go's http.Redirect (measured against Go 1.26):
// a relative location is resolved against the request path (join the
// request directory, path.Clean, preserve a trailing slash, keep the
// query), the Location header percent-escapes non-ASCII bytes, and
// the small HTML body is written only for GET when the caller preset
// no Content-Type, ending in two newlines (the body's own plus
// Fprintln's). HEAD gets the Content-Type but no body; other methods
// get neither. A location Go's url.Parse rejects (bad percent escape,
// colon in the first path segment, control characters) is passed
// through unresolved, as Go does.
export function redirectResponse(
  request: Request,
  location: string,
  status: number,
  preset?: Headers,
): Response {
  const headers = new Headers(preset);
  const hadContentType = headers.has("Content-Type");
  let url = location;
  if (goUrlParses(url) && !hasSchemeOrHost(url)) {
    let oldPath = "/";
    try {
      oldPath = new URL(request.url).pathname || "/";
    } catch {
      oldPath = "/";
    }
    if (url === "" || !url.startsWith("/")) {
      const dirEnd = oldPath.lastIndexOf("/");
      url = oldPath.slice(0, dirEnd + 1) + url;
    }
    let query = "";
    const queryAt = url.indexOf("?");
    if (queryAt >= 0) {
      query = url.slice(queryAt);
      url = url.slice(0, queryAt);
    }
    const trailing = url.endsWith("/");
    url = pathClean(url);
    if (trailing && !url.endsWith("/")) {
      url += "/";
    }
    url += query;
  }
  headers.set("Location", hexEscapeNonAscii(stripHeaderControls(url)));
  const finalStatus = sanitizeHttpStatus(status);
  if (!hadContentType && (request.method === "GET" || request.method === "HEAD")) {
    headers.set("Content-Type", "text/html; charset=utf-8");
  }
  let body: string | null = null;
  if (!hadContentType && request.method === "GET" && !isNullBodyStatus(finalStatus)) {
    const escaped = url
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&#34;")
      .replaceAll("'", "&#39;");
    body = `<a href="${escaped}">${statusText(finalStatus)}</a>.\n\n`;
  }
  return new Response(body, { status: finalStatus, headers });
}

// goUrlParses reports whether Go's url.Parse accepts the string, for
// the failure shapes a redirect target can carry: control characters,
// malformed percent escapes, a colon in the first path segment of a
// relative reference, and spaces or controls in an authority.
function goUrlParses(url: string): boolean {
  for (let i = 0; i < url.length; i++) {
    const code = url.codePointAt(i) as number;
    if (code < 0x20 || code === 0x7f) return false;
    if (url[i] === "%") {
      if (!/^[0-9a-fA-F]{2}$/.test(url.slice(i + 1, i + 3))) return false;
      i += 2;
    }
  }
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.exec(url);
  const rest = scheme === null ? url : url.slice(scheme[0].length);
  if (scheme === null) {
    const firstSegment = rest.split(/[/?#]/, 1)[0];
    if (firstSegment.includes(":")) return false;
  }
  if (rest.startsWith("//")) {
    const authority = rest.slice(2).split(/[/?#]/, 1)[0];
    if (/[\s\x00-\x1f\x7f]/.test(authority)) return false;
  }
  return true;
}

// hasSchemeOrHost mirrors the Redirect guard: resolution happens only
// when the parsed URL has neither scheme nor host. "///path" has an
// empty authority, hence no host, and resolves (to "/path").
function hasSchemeOrHost(url: string): boolean {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) return true;
  if (url.startsWith("//")) {
    const authority = url.slice(2).split(/[/?#]/, 1)[0];
    return authority !== "";
  }
  return false;
}

// pathClean is Go's path.Clean.
function pathClean(path: string): string {
  if (path === "") return ".";
  const rooted = path.startsWith("/");
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!rooted) {
        out.push("..");
      }
      continue;
    }
    out.push(segment);
  }
  const joined = (rooted ? "/" : "") + out.join("/");
  if (joined === "") return rooted ? "/" : ".";
  return joined;
}

// hexEscapeNonAscii is Go's redirect Location escaping: every byte
// >= 0x80 of the UTF-8 form becomes %xx (lowercase hex); ASCII,
// including spaces and quotes, passes through untouched.
function hexEscapeNonAscii(url: string): string {
  let out = "";
  for (const byte of utf8Bytes(url)) {
    out += byte >= 0x80
      ? `%${byte.toString(16).padStart(2, "0")}`
      : String.fromCharCode(byte);
  }
  return out;
}

// stripHeaderControls drops CR/LF and other controls a fetch Headers
// value cannot carry; Go's server strips them from header values on
// the wire instead of failing the response.
function stripHeaderControls(value: string): string {
  return value.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, "");
}

// logPrintf writes one Go log.Printf line through the scope logger (or
// the configured logger). Logging is diagnostics: a throwing sink
// never fails the request it was describing. CR/LF in the formatted
// line (client-supplied header and query values reach these calls)
// are escaped so one request cannot forge additional log lines; Go
// prints them raw, so this is a deliberate hardening divergence.
export function logPrintf(
  scope: RequestScope,
  format: string,
  ...args: unknown[]
): void {
  try {
    const line = sprintf(format, ...args)
      .replaceAll("\r", "\\r")
      .replaceAll("\n", "\\n");
    const logger = scope.logger ?? configLogger();
    logger.printf("%s", line);
  } catch {
    // Swallowed on purpose; see above.
  }
}

// newUuidString mints a random (v4) UUID string from the scope's
// random byte source, falling back to the platform CSPRNG.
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

// errRequestBodyTooLarge mirrors the body-limit middleware's error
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

// decodeJsonBody is Go's json.NewDecoder(MaxBytesReader).Decode
// (measured against Go 1.26): one JSON value is stream-decoded from
// the first limit bytes (trailing data is ignored, as Go ignores it,
// even when the trailing data itself crosses the cap), an empty body
// is errJsonEOF, and the cap and syntax failures stay distinct: a
// syntax or type error determined inside the cap is reported as
// itself even when the body continues past the cap, while a value
// that cannot complete within the cap fails with
// errRequestBodyTooLarge instead of a syntax error at the cut.
export async function decodeJsonBody<T>(
  request: Request,
  limit: number,
  reader: (d: JsonDecoder) => T,
): Promise<T> {
  const { bytes, truncated } = await readBodyCapped(request, limit);
  const prefix = truncated ? bytes.subarray(0, limit) : bytes;
  const decoder = new JsonStreamDecoder(prefix);
  try {
    return decoder.decode(reader);
  } catch (err) {
    if (!truncated) {
      throw err;
    }
    if (
      errorsIs(err, errJsonEOF) ||
      errorsIs(err, errJsonUnexpectedEOF)
    ) {
      throw errRequestBodyTooLarge;
    }
    if (err instanceof JsonSyntaxError) {
      // "unexpected end of JSON input" at the cut means the value
      // needed bytes past the cap; an offending byte inside the cap
      // is a genuine syntax error Go reports before reading further.
      if (err.message === "unexpected end of JSON input") {
        throw errRequestBodyTooLarge;
      }
      throw err;
    }
    if (err instanceof JsonUnmarshalTypeError && err.offset >= limit) {
      // The mismatched token ran to the cut, so Go hits the cap
      // while scanning it rather than judging its type.
      throw errRequestBodyTooLarge;
    }
    throw err;
  }
}

// parseMediaType is Go's mime.ParseMediaType: the lowercased media
// type plus its parameters, with RFC 2231 continuations stitched and
// filename*-style encoded values decoded (utf-8/us-ascii only).
// Duplicate parameters are an error unless the values agree; an
// invalid parameter keeps the media type and reports the error, as
// Go does. Parameter values keep their case; names are lowercased.
export interface ParsedMediaType {
  mediaType: string;
  params: Map<string, string>;
  error: string | null;
}

const mediaTokenChars = new Set(
  "!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
);
const mediaTSpecials = new Set('()<>@,;:\\"/[]?=');

function consumeMediaToken(v: string): [string, string] {
  let i = 0;
  while (i < v.length && mediaTokenChars.has(v[i])) i++;
  return [v.slice(0, i), v.slice(i)];
}

function consumeMediaValue(v: string): [string, string] {
  if (v === "") return ["", v];
  if (v[0] !== '"') return consumeMediaToken(v);
  let out = "";
  for (let i = 1; i < v.length; i++) {
    const ch = v[i];
    if (ch === '"') return [out, v.slice(i + 1)];
    // A backslash escapes only tspecials; before anything else it is
    // a literal backslash (Go's MSIE full-path accommodation).
    if (ch === "\\" && i + 1 < v.length && mediaTSpecials.has(v[i + 1])) {
      out += v[i + 1];
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") return ["", v];
    out += ch;
  }
  return ["", v];
}

function percentHexUnescape(s: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%") {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      for (const byte of utf8Bytes(s[i])) bytes.push(byte);
    }
  }
  return stringFromUtf8(new Uint8Array(bytes));
}

function decode2231Enc(v: string): string | null {
  const firstQuote = v.indexOf("'");
  if (firstQuote < 0) return null;
  const charset = v.slice(0, firstQuote).toLowerCase();
  const rest = v.slice(firstQuote + 1);
  const secondQuote = rest.indexOf("'");
  if (secondQuote < 0) return null;
  if (charset !== "us-ascii" && charset !== "utf-8") return null;
  return percentHexUnescape(rest.slice(secondQuote + 1));
}

export function parseMediaType(v: string): ParsedMediaType {
  const semi = v.indexOf(";");
  const base = semi < 0 ? v : v.slice(0, semi);
  const mediaType = base.trim().toLowerCase();
  const [first, afterFirst] = consumeMediaToken(mediaType);
  let dispositionOk = first !== "";
  if (dispositionOk && afterFirst !== "") {
    if (!afterFirst.startsWith("/")) {
      dispositionOk = false;
    } else {
      const [subtype, afterSubtype] = consumeMediaToken(afterFirst.slice(1));
      dispositionOk = subtype !== "" && afterSubtype === "";
    }
  }
  if (!dispositionOk) {
    return { mediaType: "", params: new Map(), error: "mime: no media type" };
  }
  const params = new Map<string, string>();
  const continuation = new Map<string, Map<string, string>>();
  let rest = v.slice(base.length);
  while (rest.length > 0) {
    rest = rest.replace(/^\s+/, "");
    if (rest.length === 0) break;
    // consumeMediaParam
    let cursor = rest;
    let key = "";
    let value = "";
    let ok = cursor.startsWith(";");
    if (ok) {
      cursor = cursor.slice(1).replace(/^\s+/, "");
      [key, cursor] = consumeMediaToken(cursor);
      key = key.toLowerCase();
      ok = key !== "";
    }
    if (ok) {
      cursor = cursor.replace(/^\s+/, "");
      ok = cursor.startsWith("=");
      if (ok) cursor = cursor.slice(1).replace(/^\s+/, "");
    }
    if (ok) {
      const [parsedValue, afterValue] = consumeMediaValue(cursor);
      if (parsedValue === "" && afterValue === cursor) {
        ok = false;
      } else {
        value = parsedValue;
        cursor = afterValue;
      }
    }
    if (!ok) {
      if (rest.trim() === ";") break; // trailing semicolons are ignored
      return {
        mediaType,
        params: new Map(),
        error: "mime: invalid media parameter",
      };
    }
    const starAt = key.indexOf("*");
    let pmap = params;
    if (starAt >= 0) {
      const baseName = key.slice(0, starAt);
      let pieces = continuation.get(baseName);
      if (pieces === undefined) {
        pieces = new Map();
        continuation.set(baseName, pieces);
      }
      pmap = pieces;
    }
    const existing = pmap.get(key);
    if (existing !== undefined && existing !== value) {
      return {
        mediaType: "",
        params: new Map(),
        error: "mime: duplicate parameter name",
      };
    }
    pmap.set(key, value);
    rest = cursor;
  }
  for (const [key, pieceMap] of continuation) {
    const single = pieceMap.get(`${key}*`);
    if (single !== undefined) {
      const decoded = decode2231Enc(single);
      if (decoded !== null) params.set(key, decoded);
      continue;
    }
    let buf = "";
    let valid = false;
    for (let n = 0; ; n++) {
      const simple = pieceMap.get(`${key}*${n}`);
      if (simple !== undefined) {
        valid = true;
        buf += simple;
        continue;
      }
      const encoded = pieceMap.get(`${key}*${n}*`);
      if (encoded === undefined) break;
      valid = true;
      if (n === 0) {
        const decoded = decode2231Enc(encoded);
        if (decoded !== null) buf += decoded;
      } else {
        buf += percentHexUnescape(encoded) ?? "";
      }
    }
    if (valid) params.set(key, buf);
  }
  return { mediaType, params, error: null };
}

// formValues is Go's ParseForm plus FormValue's ParseMultipartForm
// for the credential endpoints (measured against Go 1.26): for POST,
// PUT, and PATCH a urlencoded body's parameters precede the query,
// while multipart values are appended after the query (ParseForm
// fills r.Form from the URL first and ParseMultipartForm appends).
// Parse errors are ignored the Go way: a malformed multipart body, a
// body over the caller's cap (Go wraps it in MaxBytesReader before
// FormValue), or a wrong media type contributes no body parameters;
// the query still reads. A part whose filename is empty is a form
// value, not a file.
export async function formValues(
  request: Request,
  scope: RequestScope,
  limit: number,
): Promise<Map<string, string[]>> {
  const values = new Map<string, string[]>();
  const appendAll = (source: Map<string, string[]>): void => {
    for (const [name, list] of source) {
      const existing = values.get(name);
      if (existing === undefined) values.set(name, [...list]);
      else existing.push(...list);
    }
  };
  const method = request.method.toUpperCase();
  const readsBody =
    method === "POST" || method === "PUT" || method === "PATCH";
  const contentType = headerValue(request, "Content-Type");
  const mediaType = parseMediaType(contentType).mediaType;
  if (readsBody && mediaType === "application/x-www-form-urlencoded") {
    const { bytes, truncated } = await readBodyCapped(request, limit);
    if (!truncated) {
      appendAll(parseQuery(stringFromUtf8(bytes)).values);
    }
    appendAll(queryValues(request, scope));
    return values;
  }
  appendAll(queryValues(request, scope));
  if (readsBody && mediaType === "multipart/form-data") {
    const { bytes, truncated } = await readBodyCapped(request, limit);
    if (!truncated) {
      const bodyValues = new Map<string, string[]>();
      try {
        await readMultipartForm(bytes, contentType, async (part, read) => {
          if (part.name === "" || part.filename !== null) {
            return; // drained by readMultipartForm
          }
          const chunks: Uint8Array[] = [];
          let total = 0;
          for (;;) {
            const chunk = await read();
            if (chunk === null) break;
            chunks.push(chunk);
            total += chunk.length;
          }
          const text = stringFromUtf8(concatBytes(chunks, total));
          const existing = bodyValues.get(part.name);
          if (existing === undefined) bodyValues.set(part.name, [text]);
          else existing.push(text);
        });
        appendAll(bodyValues);
      } catch {
        // Go discards the whole form on a ReadForm error; the query
        // values already collected are all that remains.
      }
    }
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

export interface MultipartPartMeta {
  name: string;
  // filename is the part's file name (path base, as Go's
  // Part.FileName), or null when the part is a form value: no
  // filename parameter, or filename="" (a file input left empty).
  filename: string | null;
  contentType: string;
  headerCount: number;
}

// Go's ReadForm bounds (mime/multipart, Go 1.26): at most 1000
// parts, at most 10000 MIME headers across the form, and non-file
// data bounded by maxMemory (32 MiB at both call sites here) plus
// the 10 MiB metadata reserve. File content has no total bound: Go
// spills it to disk past maxMemory. There is no boundary-length cap.
const multipartMaxParts = 1000;
const multipartMaxHeaders = 10000;
const multipartValueBudget = (32 << 20) + (10 << 20);

export const errMultipartMessageTooLarge = new PortError(
  "multipart: message too large",
  { code: "ErrMessageTooLarge" },
);

// readMultipartForm streams a multipart/form-data body part by part,
// mirroring Go's ParseMultipartForm(32<<20) acceptance set: the
// delimiter must start a line (preamble junk is skipped, a delimiter
// lookalike inside a part body is body bytes), transport padding
// after the delimiter is accepted, header lines may end CRLF or LF
// and may fold, the first Content-Disposition wins, and any
// malformation (broken trailing part, missing closing delimiter,
// malformed header) fails the whole form after the parts already
// delivered to the sink. The sink reads each part body through the
// provided reader; unread remainder is drained. Memory divergence:
// Go spills file parts past 32 MiB to disk; here the sink decides
// what to retain, and a sink that spools a file holds it in memory.
export async function readMultipartForm(
  source: ReadableStream<Uint8Array> | Uint8Array | null,
  contentType: string,
  sink: (
    part: MultipartPartMeta,
    read: () => Promise<Uint8Array | null>,
  ) => Promise<void>,
): Promise<void> {
  const parsed = parseMediaType(contentType);
  if (parsed.error !== null || parsed.mediaType !== "multipart/form-data") {
    throw new PortError("request Content-Type isn't multipart/form-data");
  }
  const boundary = parsed.params.get("boundary") ?? "";
  if (boundary === "") {
    throw new PortError("no multipart boundary param in Content-Type");
  }
  const parser = new MultipartParser(source, boundary);
  try {
    return await readMultipartParts(parser, sink);
  } finally {
    await parser.dispose();
  }
}

async function readMultipartParts(
  parser: MultipartParser,
  sink: (
    part: MultipartPartMeta,
    read: () => Promise<Uint8Array | null>,
  ) => Promise<void>,
): Promise<void> {
  let parts = 0;
  let headers = 0;
  let budget = multipartValueBudget;
  for (;;) {
    const meta = await parser.nextPart();
    if (meta === null) break;
    parts++;
    if (parts > multipartMaxParts) {
      throw errMultipartMessageTooLarge;
    }
    headers += meta.headerCount;
    if (headers > multipartMaxHeaders) {
      throw errMultipartMessageTooLarge;
    }
    if (meta.name !== "") {
      budget -= byteLengthOf(meta.name) + 200;
      if (budget < 0) throw errMultipartMessageTooLarge;
    }
    const counted = meta.name !== "" && meta.filename === null;
    const read = async (): Promise<Uint8Array | null> => {
      const chunk = await parser.readBodyChunk();
      if (chunk !== null && counted) {
        budget -= chunk.length;
        if (budget < 0) throw errMultipartMessageTooLarge;
      }
      return chunk;
    };
    await sink(meta, read);
    // Drain whatever the sink left so the next part starts clean.
    while ((await read()) !== null) {
      // Discarded on purpose.
    }
  }
}

function byteLengthOf(value: string): number {
  return utf8Bytes(value).length;
}

// parseMultipart collects a whole form in memory (values and files).
// Parts with no name are dropped, as Go's ReadForm drops them.
// Malformed input throws, discarding the form, as Go does.
export async function parseMultipart(
  bytes: Uint8Array,
  contentType: string,
): Promise<MultipartPart[]> {
  const parts: MultipartPart[] = [];
  await readMultipartForm(bytes, contentType, async (meta, read) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = await read();
      if (chunk === null) break;
      chunks.push(new Uint8Array(chunk));
      total += chunk.length;
    }
    if (meta.name !== "") {
      parts.push({
        name: meta.name,
        filename: meta.filename,
        contentType: meta.contentType,
        body: concatBytes(chunks, total),
      });
    }
  });
  return parts;
}

// MultipartParser is the streaming delimiter scanner. It never holds
// more than the current chunk plus a delimiter-length tail of part
// body, however large the part. Offsets handed across a fill are
// relative to #pos, because filling compacts the buffer.
class MultipartParser {
  #reader: ReadableStreamDefaultReader<Uint8Array> | null;
  #pending: Uint8Array | null;
  #buf: Uint8Array = new Uint8Array(0);
  #pos = 0;
  #beforeBuf = -1; // byte just before #buf[0], -1 at stream start
  #eof = false;
  #dashBoundary: Uint8Array;
  #state: "preamble" | "headers" | "body" | "closed" = "preamble";
  #atBodyStart = false;

  constructor(
    source: ReadableStream<Uint8Array> | Uint8Array | null,
    boundary: string,
  ) {
    this.#reader =
      source instanceof ReadableStream ? source.getReader() : null;
    this.#pending = source instanceof Uint8Array ? source : null;
    if (source === null) this.#eof = true;
    this.#dashBoundary = utf8Bytes(`--${boundary}`);
  }

  // dispose releases the underlying stream: epilogue bytes after the
  // closing delimiter and the remainder of a failed form are not
  // read, matching Go leaving them to the server to discard.
  async dispose(): Promise<void> {
    if (this.#reader !== null) {
      try {
        await this.#reader.cancel();
      } catch {
        // Already closed or errored; nothing to release.
      }
      this.#reader.releaseLock();
      this.#reader = null;
    }
  }

  async #fill(): Promise<boolean> {
    if (this.#eof) return false;
    if (this.#pending !== null) {
      const chunk = this.#pending;
      this.#pending = null;
      this.#append(chunk);
      this.#eof = true;
      return chunk.length > 0;
    }
    if (this.#reader === null) {
      this.#eof = true;
      return false;
    }
    const { done, value } = await this.#reader.read();
    if (done) {
      this.#eof = true;
      return false;
    }
    if (value !== undefined && value.length > 0) {
      this.#append(value);
      return true;
    }
    return this.#fill();
  }

  #append(chunk: Uint8Array): void {
    if (this.#pos > 0) {
      this.#beforeBuf = this.#buf[this.#pos - 1];
    }
    const remaining = this.#buf.length - this.#pos;
    const next = new Uint8Array(remaining + chunk.length);
    next.set(this.#buf.subarray(this.#pos));
    next.set(chunk, remaining);
    this.#buf = next;
    this.#pos = 0;
  }

  get #available(): number {
    return this.#buf.length - this.#pos;
  }

  async #ensure(count: number): Promise<void> {
    while (this.#available < count && !this.#eof) {
      if (!(await this.#fill())) break;
    }
  }

  // #delimiterLineAt judges the bytes after a dash-boundary ending at
  // endOffset (relative to #pos): optional "--", optional transport
  // padding (space or tab), then CRLF, LF, or EOF. Returns the line
  // kind and the offset just past the line, or "invalid" for a
  // lookalike that is really preamble/body bytes.
  async #delimiterLineAt(
    endOffset: number,
  ): Promise<
    | { kind: "part" | "close"; nextOffset: number }
    | { kind: "invalid" }
  > {
    let i = endOffset;
    const byteAt = async (offset: number): Promise<number> => {
      await this.#ensure(offset + 1);
      return offset < this.#available ? this.#buf[this.#pos + offset] : -1;
    };
    let close = false;
    if ((await byteAt(i)) === 0x2d && (await byteAt(i + 1)) === 0x2d) {
      close = true;
      i += 2;
    }
    for (;;) {
      const b = await byteAt(i);
      if (b === 0x20 || b === 0x09) {
        i++;
        continue;
      }
      break;
    }
    const b = await byteAt(i);
    if (b === -1) {
      return { kind: close ? "close" : "part", nextOffset: i };
    }
    if (b === 0x0a) {
      return { kind: close ? "close" : "part", nextOffset: i + 1 };
    }
    if (b === 0x0d && (await byteAt(i + 1)) === 0x0a) {
      return { kind: close ? "close" : "part", nextOffset: i + 2 };
    }
    return { kind: "invalid" };
  }

  // nextPart advances to the next part's headers, or returns null at
  // the closing delimiter (or a preamble with no delimiter at all,
  // which Go reads as an empty form).
  async nextPart(): Promise<MultipartPartMeta | null> {
    if (this.#state === "closed") return null;
    if (this.#state === "preamble") {
      const found = await this.#scanPreamble();
      if (found !== "part") {
        this.#state = "closed";
        return null;
      }
    }
    // state === "headers": the delimiter line was just consumed.
    const meta = await this.#readHeaders();
    this.#state = "body";
    this.#atBodyStart = true;
    return meta;
  }

  async #scanPreamble(): Promise<"part" | "closed" | "none"> {
    // A delimiter at the very start, or right after a newline.
    let searchOffset = 0;
    for (;;) {
      await this.#ensure(searchOffset + this.#dashBoundary.length);
      const at = indexOfBytes(
        this.#buf,
        this.#dashBoundary,
        this.#pos + searchOffset,
      );
      if (at < 0) {
        if (this.#eof) return "none";
        // Keep a tail that could be a split delimiter.
        const keep = this.#dashBoundary.length;
        if (this.#available > keep) {
          const drop = this.#available - keep;
          this.#beforeBuf = this.#buf[this.#pos + drop - 1];
          this.#pos += drop;
          searchOffset = Math.max(0, searchOffset - drop);
        }
        await this.#fill();
        continue;
      }
      const atOffset = at - this.#pos;
      const lineStart =
        atOffset > 0
          ? this.#buf[at - 1] === 0x0a
          : this.#beforeBuf === -1 || this.#beforeBuf === 0x0a;
      if (!lineStart) {
        searchOffset = atOffset + 1;
        continue;
      }
      const line = await this.#delimiterLineAt(
        atOffset + this.#dashBoundary.length,
      );
      if (line.kind === "invalid") {
        searchOffset = atOffset + 1;
        continue;
      }
      this.#pos += line.nextOffset;
      this.#state = line.kind === "close" ? "closed" : "headers";
      return line.kind === "close" ? "closed" : "part";
    }
  }

  async #readHeaders(): Promise<MultipartPartMeta> {
    const lines: string[] = [];
    let headerBytes = 0;
    for (;;) {
      const line = await this.#readLine();
      if (line === null) {
        throw new PortError("unexpected EOF");
      }
      headerBytes += line.length + 2;
      if (headerBytes > multipartValueBudget) {
        throw errMultipartMessageTooLarge;
      }
      if (line === "") break;
      if ((line[0] === " " || line[0] === "\t") && lines.length > 0) {
        // Folded continuation: Go's textproto joins with one space.
        lines[lines.length - 1] += ` ${line.trim()}`;
        continue;
      }
      lines.push(line);
    }
    let disposition: string | null = null;
    let contentType = "";
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon < 0) {
        throw new PortError(
          `malformed MIME header: missing colon: ${JSON.stringify(line)}`,
        );
      }
      const name = line.slice(0, colon);
      if (
        name === "" ||
        ![...name].every((ch) => mediaTokenChars.has(ch))
      ) {
        throw new PortError(
          `malformed MIME header line: ${JSON.stringify(line)}`,
        );
      }
      const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
      const lower = name.toLowerCase();
      if (lower === "content-disposition" && disposition === null) {
        disposition = value; // first wins, as Go's Header.Get
      } else if (lower === "content-type" && contentType === "") {
        contentType = value;
      }
    }
    let name = "";
    let filename: string | null = null;
    if (disposition !== null) {
      const parsed = parseMediaType(disposition);
      if (parsed.error === null && parsed.mediaType === "form-data") {
        name = parsed.params.get("name") ?? "";
        const rawFilename = parsed.params.get("filename");
        if (rawFilename !== undefined && rawFilename !== "") {
          filename = pathBase(rawFilename);
        }
      }
    }
    return { name, filename, contentType, headerCount: lines.length };
  }

  // #readLine reads one header line without its CRLF or LF ending,
  // or null at EOF with nothing read.
  async #readLine(): Promise<string | null> {
    for (;;) {
      const newlineAt = this.#buf.indexOf(0x0a, this.#pos);
      if (newlineAt >= 0) {
        let end = newlineAt;
        if (end > this.#pos && this.#buf[end - 1] === 0x0d) end--;
        const line = stringFromUtf8(this.#buf.subarray(this.#pos, end));
        this.#pos = newlineAt + 1;
        return line;
      }
      if (this.#eof) {
        if (this.#available === 0) return null;
        const line = stringFromUtf8(this.#buf.subarray(this.#pos));
        this.#pos = this.#buf.length;
        return line;
      }
      if (this.#available > multipartValueBudget) {
        throw errMultipartMessageTooLarge;
      }
      await this.#fill();
    }
  }

  // readBodyChunk returns the next slice of the current part body,
  // or null once the delimiter line ending the part is consumed.
  // Throws "unexpected EOF" when the input ends inside a part body
  // (no closing delimiter), as Go's ReadForm does.
  async readBodyChunk(): Promise<Uint8Array | null> {
    if (this.#state !== "body") {
      return null;
    }
    if (this.#atBodyStart) {
      this.#atBodyStart = false;
      // An empty part body puts the delimiter right after the header
      // blank line, with no newline of its own before it.
      await this.#ensure(this.#dashBoundary.length);
      if (
        this.#available >= this.#dashBoundary.length &&
        indexOfBytes(this.#buf, this.#dashBoundary, this.#pos) === this.#pos
      ) {
        const line = await this.#delimiterLineAt(this.#dashBoundary.length);
        if (line.kind !== "invalid") {
          this.#pos += line.nextOffset;
          this.#state = line.kind === "close" ? "closed" : "headers";
          return null;
        }
        // A lookalike: it is body content, scanned normally below.
      }
    }
    const searchNeedle = concatBytes(
      [new Uint8Array([0x0a]), this.#dashBoundary],
      this.#dashBoundary.length + 1,
    );
    for (;;) {
      const at = indexOfBytes(this.#buf, searchNeedle, this.#pos);
      if (at >= 0) {
        const atOffset = at - this.#pos;
        const line = await this.#delimiterLineAt(
          atOffset + searchNeedle.length,
        );
        if (line.kind === "invalid") {
          // A lookalike inside the body: emit through its newline
          // and keep scanning.
          const chunk = this.#buf.slice(this.#pos, this.#pos + atOffset + 1);
          this.#pos += atOffset + 1;
          if (chunk.length > 0) return chunk;
          continue;
        }
        let bodyEndOffset = atOffset;
        if (
          bodyEndOffset > 0 &&
          this.#buf[this.#pos + bodyEndOffset - 1] === 0x0d
        ) {
          bodyEndOffset--;
        }
        const chunk = this.#buf.slice(this.#pos, this.#pos + bodyEndOffset);
        this.#pos += line.nextOffset;
        this.#state = line.kind === "close" ? "closed" : "headers";
        // The delimiter is already consumed; a nonempty tail goes
        // out first and the next call reports the end (state is no
        // longer "body").
        return chunk.length > 0 ? chunk : null;
      }
      if (this.#eof) {
        throw new PortError("unexpected EOF");
      }
      // Emit everything that cannot be part of a split delimiter:
      // keep the last needle-length bytes buffered.
      const keep = searchNeedle.length;
      if (this.#available > keep) {
        const emitEnd = this.#buf.length - keep;
        const chunk = this.#buf.slice(this.#pos, emitEnd);
        this.#pos = emitEnd;
        return chunk;
      }
      await this.#fill();
    }
  }
}

// pathBase is Go's path/filepath.Base on a unix path.
function pathBase(path: string): string {
  if (path === "") return ".";
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  if (end === 0) return "/";
  const slash = path.lastIndexOf("/", end - 1);
  return path.slice(slash + 1, end);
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

// firstMultipartFile mirrors the Go helper: ParseMultipartForm(32<<20)
// over the whole body, then the first file part. There is no total
// size cap, in Go or here: the local-upload route carries no
// body-limit middleware, and Go spills file content past 32 MiB to
// disk. The form is streamed part by part and only the chosen file
// is spooled (in memory: the edge divergence from Go's disk spill),
// so a malformed trailing part fails before the caller sees a file,
// exactly as Go's parse-then-open order does. Go iterates the parsed
// file map, so with several file fields its choice is unspecified;
// body order here is one of Go's possible orders.
export async function firstMultipartFile(
  request: Request,
): Promise<ReadableStream<Uint8Array>> {
  const contentType = headerValue(request, "Content-Type");
  let spooled: Uint8Array[] | null = null;
  await readMultipartForm(request.body, contentType, async (part, read) => {
    if (part.filename === null || spooled !== null) {
      return; // drained by readMultipartForm
    }
    const chunks: Uint8Array[] = [];
    for (;;) {
      const chunk = await read();
      if (chunk === null) break;
      chunks.push(new Uint8Array(chunk));
    }
    spooled = chunks;
  });
  if (spooled === null) {
    throw errMissingFile;
  }
  const chunks: Uint8Array[] = spooled;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        if (chunk.length > 0) controller.enqueue(chunk);
      }
      controller.close();
    },
  });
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

// marshalSlice renders a Go slice: nil is null, empty is [], and a
// nil pointer element is null (a service returning a nil *Update in
// the slice marshals that way in Go rather than crashing).
export function marshalSlice<T>(
  list: readonly (T | null)[] | null,
  marshal: (value: T) => string,
): string {
  if (list === null) return "null";
  return `[${list
    .map((value) => (value === null ? "null" : marshal(value)))
    .join(",")}]`;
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
  scope.waitUntil?.(run);
}
