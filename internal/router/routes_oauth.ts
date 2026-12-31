// Port of internal/router/routes_oauth.go.
//
// TODO(port): internal/oauth is not yet landed. OAuthHandler is the surface
// this file registers, read from the MIT call site; withCors is oauth.WithCORS
// reduced to its observable contract (Access-Control-Allow-Origin: * on the
// discovery/registration/token responses, preflight answered 204), which the
// Go public-path test pins. Integration replaces both with the mirrored
// oauth package.

import { newDashboardOnlyMiddleware } from "../middleware/auth_middleware.ts";
import { newBodyLimitMiddleware } from "../middleware/body_limit_middleware.ts";
import { newReadDeadlineMiddleware } from "../middleware/read_deadline_middleware.ts";
import type {
  Handler,
  RequestScope,
} from "../middleware/http.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

export interface OAuthHandler {
  protectedResourceMetadataHandler: Handler;
  authorizationServerMetadataHandler: Handler;
  registerHandler: Handler;
  tokenHandler: Handler;
  authorizeHandler: Handler;
  consentHandler: Handler;
}

// Unauthenticated credential endpoints (dynamic registration, token
// exchange) get a body bound and an arrival deadline, as /auth/*
// does; Go bounds neither here, so this is a deliberate hardening
// divergence. 256 KiB covers a registration document carrying a
// JWKS; the authorize navigation is a GET and stays unbounded.
export const maxOAuthBody = 256n << 10n;
export const oauthReadDeadlineNs = 10n * 1_000_000_000n;

function boundedCredentialHandler(handler: Handler): Handler {
  return newReadDeadlineMiddleware(oauthReadDeadlineNs)(
    newBodyLimitMiddleware(maxOAuthBody)(withCors(handler)),
  );
}

export function withCors(handler: Handler): Handler {
  return async (
    request: Request,
    scope: RequestScope,
  ): Promise<Response> => {
    scope.responseHeaders.set("Access-Control-Allow-Origin", "*");
    scope.responseHeaders.set(
      "Access-Control-Allow-Methods",
      "GET, POST, OPTIONS",
    );
    scope.responseHeaders.set(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, mcp-protocol-version",
    );
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: scope.responseHeaders,
      });
    }
    return handler(request, scope);
  };
}

// registerOAuthRoutes registers the OAuth 2.1 surface MCP clients authenticate
// through: the discovery documents and dynamic client registration. Absent in
// stateless mode, which has nowhere to store clients.
export function registerOAuthRoutes(
  r: MuxRouter,
  container: AppContainer,
): void {
  if (container.oauthHandler === null) {
    return;
  }
  const h = container.oauthHandler;

  // Path-inserted form first (RFC 9728 for a resource at /mcp), root form as
  // the fallback non-conforming clients probe.
  r.handleFunc(
    "/.well-known/oauth-protected-resource/mcp",
    withCors(h.protectedResourceMetadataHandler),
  ).methods("GET", "OPTIONS");
  r.handleFunc(
    "/.well-known/oauth-protected-resource",
    withCors(h.protectedResourceMetadataHandler),
  ).methods("GET", "OPTIONS");
  r.handleFunc(
    "/.well-known/oauth-authorization-server",
    withCors(h.authorizationServerMetadataHandler),
  ).methods("GET", "OPTIONS");

  r.handleFunc(
    "/oauth/register",
    boundedCredentialHandler(h.registerHandler),
  ).methods("POST", "OPTIONS");
  r.handleFunc("/oauth/token", boundedCredentialHandler(h.tokenHandler)).methods(
    "POST",
    "OPTIONS",
  );
  // Top-level browser navigation, no CORS involved.
  r.handleFunc("/oauth/authorize", h.authorizeHandler).methods("GET");
}

// registerOAuthWellKnownInserted serves RFC 8414 / 9728 path-inserted discovery
// at the host root when BASE_URL has a path (issuer https://host/ota →
// /.well-known/oauth-authorization-server/ota). The prefixed copies live on
// the inner router via stripPrefix.
export function registerOAuthWellKnownInserted(
  r: MuxRouter,
  container: AppContainer,
  prefix: string,
): void {
  if (container.oauthHandler === null || prefix === "") {
    return;
  }
  const h = container.oauthHandler;
  r.handleFunc(
    "/.well-known/oauth-protected-resource" + prefix + "/mcp",
    withCors(h.protectedResourceMetadataHandler),
  ).methods("GET", "OPTIONS");
  r.handleFunc(
    "/.well-known/oauth-protected-resource" + prefix,
    withCors(h.protectedResourceMetadataHandler),
  ).methods("GET", "OPTIONS");
  r.handleFunc(
    "/.well-known/oauth-authorization-server" + prefix,
    withCors(h.authorizationServerMetadataHandler),
  ).methods("GET", "OPTIONS");
}

// registerOAuthApiRoutes mounts the consent endpoint behind the dashboard
// session; api is the authenticated /api subrouter.
export function registerOAuthApiRoutes(
  api: MuxRouter,
  container: AppContainer,
): void {
  if (container.oauthHandler === null) {
    return;
  }
  const consentRouter = api.pathPrefix("/oauth").subrouter();
  consentRouter.use(newDashboardOnlyMiddleware());
  consentRouter
    .handleFunc("/consent", container.oauthHandler.consentHandler)
    .methods("POST");
}
