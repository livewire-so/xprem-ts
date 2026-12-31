// Port of internal/middleware/oauth_middleware.go.
//
// TODO(port): internal/oauth is not yet landed. The interface below is the
// surface this file calls, read from the MIT call site: AuthenticateMCPToken
// returns the principal and the token expiry, ScopeMCP is the one scope, and
// ResourceMetadataURL is the RFC 9728 document the challenge points at. The
// MCP SDK's RequireBearerToken is reproduced here from its observable
// contract in the Go tests: missing/invalid token -> 401 with a
// WWW-Authenticate Bearer challenge carrying resource_metadata; a verifier
// error that is not ErrInvalidToken -> 500 with the bare error message and
// no challenge. Fail-closed: no token, no principal, no pass.

import { errorsIs, PortError } from "../types/errors.ts";
import {
  errAuthUnavailable,
  httpError,
  principalExtraKey,
  withScope,
  type DashboardPrincipal,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
  type TokenInfo,
} from "./http.ts";

export interface OAuthService {
  authenticateMcpToken(
    scope: RequestScope,
    token: string,
  ): Promise<{ principal: DashboardPrincipal; expiresAtNs: bigint }>;
  resourceMetadataUrl(): string;
  scopeMcp: string;
}

// auth.ErrInvalidToken from the MCP SDK, as the verifier returns it.
export const errInvalidToken = new PortError("invalid token", {
  code: "ErrInvalidToken",
});

// NewOAuthMiddleware guards the MCP endpoint behind an OAuth access token.
// The TokenInfo it plants is what the streamable transport pins sessions to
// (session hijacking prevention), and refusals carry the WWW-Authenticate
// challenge clients discover the authorization flow through.
export function newOAuthMiddleware(
  oauthService: OAuthService,
): MiddlewareFunc {
  const verifier = async (
    scope: RequestScope,
    token: string,
  ): Promise<TokenInfo> => {
    let result: { principal: DashboardPrincipal; expiresAtNs: bigint };
    try {
      result = await oauthService.authenticateMcpToken(scope, token);
    } catch (err) {
      // A database outage must not read as a dead token (500, not 401):
      // the client would throw away a valid credential and restart the
      // flow. Bare errors on both paths: the SDK writes the error
      // message into the response body.
      if (errorsIs(err, errAuthUnavailable)) {
        throw errAuthUnavailable;
      }
      throw errInvalidToken;
    }
    return {
      userId: result.principal.userId,
      scopes: [oauthService.scopeMcp],
      expirationNs: result.expiresAtNs,
      extra: new Map([[principalExtraKey, result.principal]]),
    };
  };
  return (next: Handler): Handler =>
    requireBearerToken(verifier, oauthService.resourceMetadataUrl())(
      principalFromTokenInfo(next),
    );
}

type TokenVerifier = (
  scope: RequestScope,
  token: string,
) => Promise<TokenInfo>;

// auth.RequireBearerToken, reduced to the contract above. The challenge
// shape is the SDK's: Bearer resource_metadata="...", and on an invalid
// token the error description joins it.
function requireBearerToken(
  verifier: TokenVerifier,
  resourceMetadataUrl: string,
): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      const challenge = `Bearer resource_metadata="${resourceMetadataUrl}"`;
      const authorization = request.headers.get("Authorization") ?? "";
      const token = authorization.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : "";
      if (token === "") {
        const response = httpError("Unauthorized", 401);
        response.headers.set("WWW-Authenticate", challenge);
        return response;
      }
      let info: TokenInfo;
      try {
        info = await verifier(scope, token);
      } catch (err) {
        if (errorsIs(err, errInvalidToken)) {
          const response = httpError("invalid token", 401);
          response.headers.set(
            "WWW-Authenticate",
            `${challenge}, error="invalid_token", error_description="invalid token"`,
          );
          return response;
        }
        // Bare message, no challenge: a 500 must not restart the flow.
        return httpError(
          err instanceof Error ? err.message : "Internal Server Error",
          500,
        );
      }
      return next(request, withScope(scope, { tokenInfo: info }));
    };
}

// principalFromTokenInfo copies the principal minted by the verifier into the
// context key the rest of the codebase reads.
function principalFromTokenInfo(next: Handler): Handler {
  return async (
    request: Request,
    scope: RequestScope,
  ): Promise<Response> => {
    let principal: DashboardPrincipal | null = null;
    if (scope.tokenInfo !== null) {
      const extra = scope.tokenInfo.extra.get(principalExtraKey);
      if (extra !== undefined && extra !== null) {
        principal = extra as DashboardPrincipal;
      }
    }
    if (principal === null) {
      return httpError("Unauthorized", 401);
    }
    return next(request, withScope(scope, { principal }));
  };
}
