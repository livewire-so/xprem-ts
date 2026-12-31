// Port of internal/middleware/logging_middleware.go.
//
// Go's statusRecorder wraps the ResponseWriter; here the handler returns a
// Response, so the status is read off it and Flush/Unwrap have no surface
// to preserve (a streaming Response body flushes as its stream produces
// chunks, which is the transport's job in the Fetch shape — recorded
// divergence, PORTING.md section 11 streaming rule). Panic recovery is
// Go's: log the panic with redacted headers and answer 500, including on
// the telemetry paths that skip the Started/Completed lines.
//
// Log lines go through the scope logger (config.ConfigLogger, section 14)
// or the config default logger. Duration is Go time.Duration formatting
// (gostd formatDuration) over the injected clock's monotonic reading.

import {
  configLogger,
  hideIpAddressInLogs,
  isConfigInitialized,
} from "../../config/config.ts";
import { formatDuration } from "../gostd/time.ts";
import { systemClock } from "../types/clock.ts";
import {
  httpError,
  statusText,
  type Handler,
  type RequestScope,
} from "./http.ts";

const clientIpHeaders: ReadonlySet<string> = new Set([
  "ali-cdn-real-ip",
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-pseudo-ipv4",
  "client-ip",
  "cloudfront-viewer-address",
  "do-connecting-ip",
  "fastly-client-ip",
  "fly-client-ip",
  "forwarded",
  "forwarded-for",
  "incap-client-ip",
  "true-client-ip",
  "x-appengine-user-ip",
  "x-azure-clientip",
  "x-azure-socketip",
  "x-client-ip",
  "x-cluster-client-ip",
  "x-envoy-external-address",
  "x-forwarded",
  "x-forwarded-for",
  "x-nf-client-connection-ip",
  "x-original-forwarded-for",
  "x-real-ip",
  "x-sucuri-clientip",
  "x-vercel-forwarded-for",
]);

// Secret-bearing headers, always redacted. Go redacts the first three;
// the rest are a deliberate hardening divergence: expo-session is the
// CLI session secret helpers.GetAuth accepts, Cookie carries whatever
// session a browser or proxy attached, and the API-key / auth-token
// spellings are the same credential under other names. A header name
// that merely contains a secret marker is redacted too -- log readers
// lose a debugging field, never a credential.
const secretHeaders: ReadonlySet<string> = new Set([
  "authorization",
  "x-expo-access-token",
  "local-upload-token",
  "expo-session",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-session-token",
  "x-csrf-token",
  "x-xsrf-token",
]);

function isSecretHeader(key: string): boolean {
  const lower = key.toLowerCase();
  if (secretHeaders.has(lower)) return true;
  return (
    lower.includes("token") ||
    lower.includes("secret") ||
    lower.includes("password") ||
    lower.includes("credential") ||
    lower.endsWith("-session") ||
    lower === "session"
  );
}

// Secret query parameters, masked wherever a raw target or query is
// logged. The OAuth callback carries code/state, SSO and magic-link
// flows carry token-shaped values, and a signed URL carries its
// signature in the query; Go logs all of them verbatim, which puts
// live credentials in the request log. Masking is a deliberate
// hardening divergence: parameter names and the rest of the query
// stay visible for debugging.
const secretQueryParams: ReadonlySet<string> = new Set([
  "code",
  "state",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "password",
  "secret",
  "signature",
  "sig",
  "api_key",
  "apikey",
  "auth",
  "session",
  "code_verifier",
]);

export function redactQueryString(rawQuery: string): string {
  if (rawQuery === "") return rawQuery;
  return rawQuery
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const rawName = eq >= 0 ? pair.slice(0, eq) : pair;
      let name = rawName;
      try {
        name = decodeURIComponent(rawName.replaceAll("+", " "));
      } catch {
        // An undecodable name is compared raw; it cannot spell a
        // known secret parameter without decoding.
      }
      if (secretQueryParams.has(name.toLowerCase())) {
        return rawName + "=REDACTED";
      }
      return pair;
    })
    .join("&");
}

// redactRequestUri masks the query half of a raw request target
// (origin-form or absolute-form), leaving the path readable.
export function redactRequestUri(uri: string): string {
  const q = uri.indexOf("?");
  if (q < 0) return uri;
  return uri.slice(0, q + 1) + redactQueryString(uri.slice(q + 1));
}

// redactHeaders returns Go's http.Header map shape (canonical key -> values)
// with credentials always redacted and client-IP headers redacted when
// HIDE_IP_ADDRESS_IN_LOGS is on. Fetch Headers folds repeated lines with
// ", " (section 11 header folding), so a repeated header logs as one value
// where Go logs the slice; the redaction decision is per header name and
// unaffected.
export function redactHeaders(
  headers: Headers,
): Map<string, string[]> {
  // Before config init the env cannot be read; redact, never leak.
  const hideClientIp = !isConfigInitialized() || hideIpAddressInLogs();
  const redacted = new Map<string, string[]>();
  headers.forEach((value, key) => {
    const canonical = canonicalHeaderKey(key);
    if (isSecretHeader(key)) {
      redacted.set(canonical, ["REDACTED"]);
    } else if (hideClientIp && clientIpHeaders.has(key.toLowerCase())) {
      redacted.set(canonical, ["REDACTED"]);
    } else {
      redacted.set(canonical, [value]);
    }
  });
  return redacted;
}

// textproto.CanonicalMIMEHeaderKey.
function canonicalHeaderKey(key: string): string {
  let out = "";
  let upper = true;
  for (const ch of key) {
    if (upper && ch >= "a" && ch <= "z") {
      out += ch.toUpperCase();
    } else if (!upper && ch >= "A" && ch <= "Z") {
      out += ch.toLowerCase();
    } else {
      out += ch;
    }
    upper = ch === "-";
  }
  return out;
}

// Go fmt %v of map[string][]string: map[Key:[v1 v2] ...], keys sorted.
export function formatHeaderMap(headers: Map<string, string[]>): string {
  const keys = [...headers.keys()].sort();
  const parts = keys.map(
    (key) => `${key}:[${(headers.get(key) ?? []).join(" ")}]`,
  );
  return `map[${parts.join(" ")}]`;
}

export function loggingMiddleware(next: Handler): Handler {
  return async (
    request: Request,
    scope: RequestScope,
  ): Promise<Response> => {
    if (
      scope.path === "/hc" ||
      scope.path === "/metrics" ||
      scope.path === "/health"
    ) {
      return next(request, scope);
    }

    const logger = scope.logger ?? configLogger();
    const clock = scope.clock ?? systemClock;
    const safeHeaders = redactHeaders(request.headers);
    const requestUri = redactRequestUri(
      scope.rawTarget ??
        scope.path + (scope.rawQuery === "" ? "" : "?" + scope.rawQuery),
    );
    const safeQuery = redactQueryString(scope.rawQuery);

    // Telemetry ingestion fires on every app-background of every device;
    // logging each batch would drown the request log. Panic recovery
    // still applies (the Go defer is registered before this check).
    const quiet =
      scope.path.endsWith("/v1/logs") || scope.path.endsWith("/v1/metrics");
    const start = clock.nowMonotonicNs();
    if (!quiet) {
      logger.printf(
        "Started %s %s with query: %s and headers: %v",
        request.method,
        requestUri,
        safeQuery,
        formatHeaderMap(safeHeaders),
      );
    }
    let response: Response;
    try {
      response = await next(request, scope);
    } catch (err) {
      logger.printf(
        "Panic recovered during %s %s\nQuery: %s\nHeaders: %v\nError: %v\nStack Trace:\n%s",
        request.method,
        requestUri,
        safeQuery,
        formatHeaderMap(safeHeaders),
        err instanceof Error ? err.message : String(err),
        err instanceof Error && err.stack ? err.stack : "",
      );
      return httpError(statusText(500), 500);
    }
    if (!quiet) {
      if (response.status >= 500) {
        logger.printf(
          "Error detected: %s %s returned status %d",
          request.method,
          requestUri,
          response.status,
        );
      }
      logger.printf(
        "Completed %s %d in %v",
        requestUri,
        response.status,
        formatDuration(clock.nowMonotonicNs() - start),
      );
    }
    return response;
  };
}
