// TS-only HTTP seam for the router/middleware shard.
//
// TODO(port): internal/services (request_context.go, dashboard_auth_service.go,
// cli_auth_service.go) and internal/handlers (errors.go) have not landed in
// this base, so the identity types, the auth sentinels and the error renderers
// those packages own are declared here with the exact Go shapes read from the
// MIT call sites. Integration moves each declaration to its mirrored file and
// deletes it here; nothing in this file may grow new behavior of its own.
//
// The handler shape is the frozen entry-point shape (cmd/api/boot.ts
// FetchHandler) plus the explicit request scope PORTING.md section 7 requires:
// Go's context.Context values (principal, CLI credential, app, request meta,
// mux vars) travel in RequestScope, never in ambient state. rawTarget /
// peerAddress / httpVersion are the stage-4 frozen context fields
// (docs/porting/stage4-freeze.md section 6).

import type { ConfigLogger } from "../../config/config.ts";
import type { AppConfig } from "../../config/apps.ts";
import type { RequestMeta } from "../auditlog/auditlog.ts";
import type { Clock } from "../types/clock.ts";
import { errorsIs, PortError } from "../types/errors.ts";

// DashboardPrincipal mirrors services.DashboardPrincipal.
export interface DashboardPrincipal {
  userId: string;
  email: string;
  isAdmin: boolean;
  sessionVersion: number;
}

// CliCredential mirrors services.CliCredential. keyId 0 is stateless mode.
export interface CliCredential {
  appId: string;
  keyId: bigint;
  keyName: string;
}

// TokenInfo mirrors the MCP SDK auth.TokenInfo fields the OAuth middleware
// plants (userId, scopes, expiration, extra). expiration is bigint Unix
// nanoseconds (PORTING.md section 8).
export interface TokenInfo {
  userId: string;
  scopes: string[];
  expirationNs: bigint;
  extra: Map<string, unknown>;
}

// services.PrincipalExtraKey.
export const principalExtraKey = "principal";

// Auth sentinels, owned by internal/services in Go. Identity is the check
// (PORTING.md section 5); code is the Go sentinel name verbatim.
export const errAuthUnavailable = new PortError(
  "could not verify the account against the database",
  { code: "ErrAuthUnavailable" },
);
export const errCliAccessDenied = new PortError("access denied", {
  code: "ErrCliAccessDenied",
});
export const errCliAuthUnavailable = new PortError(
  "could not verify this credential",
  { code: "ErrCliAuthUnavailable" },
);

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
  // Injected composition-root seams (section 8 clock, section 14 logger/env).
  clock: Clock | null;
  logger: ConfigLogger | null;
  getenv: ((key: string) => string) | null;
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

const statusTexts: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented",
  503: "Service Unavailable",
};

// http.StatusText.
export function statusText(status: number): string {
  return statusTexts[status] ?? "";
}

// http.Error: message + "\n", text/plain, nosniff. Go deletes
// Content-Length and sets these two headers; a Response carries no stale
// length to delete.
export function httpError(message: string, status: number): Response {
  return new Response(message + "\n", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// http.NotFound.
export function httpNotFound(): Response {
  return httpError("404 page not found", 404);
}

// handlers.RenderError: RFC 7807 problem JSON. Go's json.Encoder appends a
// newline and escapes <, >, & as \u003c etc. (section 4); the detail strings
// this shard renders contain none of those, but the escape is applied so the
// bytes stay Go's for any detail a caller passes.
export function renderError(status: number, detail: string): Response {
  const body =
    JSON.stringify({ title: statusText(status), status, detail })
      .replaceAll("<", "\\u003c")
      .replaceAll(">", "\\u003e")
      .replaceAll("&", "\\u0026") + "\n";
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/problem+json; charset=utf-8" },
  });
}

// handlers.RenderCliAuthError: denied -> 403 with the reason, unavailable ->
// 500 generic, anything else -> 401 generic.
export function renderCliAuthError(err: unknown): Response {
  if (errorsIs(err, errCliAccessDenied)) {
    return httpError(err instanceof Error ? err.message : "access denied", 403);
  }
  if (errorsIs(err, errCliAuthUnavailable)) {
    return httpError("Could not verify this credential", 500);
  }
  return httpError("Error validating auth", 401);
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
