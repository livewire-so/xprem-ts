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
import { equalFold } from "../gostd/strings.ts";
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
    if (
      equalFold(key, "Authorization") ||
      equalFold(key, "X-Expo-Access-Token") ||
      equalFold(key, "local-upload-token")
    ) {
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
    const requestUri = scope.rawTarget ?? scope.path +
      (scope.rawQuery === "" ? "" : "?" + scope.rawQuery);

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
        scope.rawQuery,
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
        scope.rawQuery,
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
