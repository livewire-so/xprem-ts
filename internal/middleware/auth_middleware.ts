// Port of internal/middleware/auth_middleware.go.
//
// TODO(port): services.DashboardAuthService / CliAuthService are the services
// shard, not yet landed. The interfaces below are the methods this file
// calls, with Go shapes (context -> scope, error -> throw); integration
// replaces them with the mirrored services types. Fail-closed throughout:
// every credential failure refuses, and an unavailable account store is a
// 500, never an allow and never a dead-session 401.

import { errorsIs } from "../types/errors.ts";
import type { Auth } from "../types/types.ts";
import { getAuth, getBearerToken } from "../helpers/auth.ts";
import {
  errAuthUnavailable,
  httpError,
  renderCliAuthError,
  withScope,
  type CliCredential,
  type DashboardPrincipal,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "./http.ts";

export interface DashboardAuthService {
  authenticateSession(
    scope: RequestScope,
    bearerToken: string,
  ): Promise<DashboardPrincipal>;
}

export interface CliAuthService {
  authenticateCliCredential(
    scope: RequestScope,
    appId: string,
    auth: Auth,
  ): Promise<CliCredential>;
}

// NewAuthMiddleware guards a route with one of two unrelated credentials,
// picked by the Use-Cli-Auth header: a CLI credential scoped to an app, or the
// dashboard's own session JWT. Both travel as `Authorization: Bearer …`.
export function newAuthMiddleware(
  dashboardAuthService: DashboardAuthService,
  cliAuthService: CliAuthService,
): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      const useCliAuth = request.headers.get("Use-Cli-Auth") ?? "";
      if (useCliAuth === "true") {
        const appId = scope.vars["APP_ID"] ?? "";
        if (appId === "") {
          return httpError(
            "Use-Cli-Auth requires an app-scoped route",
            401,
          );
        }
        const auth = getAuth(request);
        let credential: CliCredential;
        try {
          credential = await cliAuthService.authenticateCliCredential(
            scope,
            appId,
            auth,
          );
        } catch (err) {
          return renderCliAuthError(err);
        }
        // The credential must be for the app it was authenticated
        // against; a service answering with another app's credential
        // is refused here rather than trusted downstream.
        if (credential.appId !== appId) {
          return httpError("Error validating auth", 401);
        }
        return next(request, withScope(scope, { cliAuth: credential }));
      }
      // Go helpers.GetBearerToken never errors (see helpers/auth.ts); the
      // Go middleware's "Invalid Authorization header format" branch is
      // unreachable at the pin and stays unported as dead code, recorded
      // here rather than silently dropped.
      const bearerToken = getBearerToken(request);
      const authHeader = request.headers.get("Authorization") ?? "";
      if (authHeader === "") {
        return httpError("No Authorization header provided", 401);
      }
      if (bearerToken === "") {
        // "Bearer " with nothing after it, or a non-Bearer scheme:
        // refuse here instead of handing an empty token to the
        // session service. Go's equivalent branch is the dead
        // GetBearerToken error above; this makes it reachable as a
        // deliberate hardening divergence.
        return httpError("Invalid Authorization header format", 401);
      }
      let principal: DashboardPrincipal;
      try {
        principal = await dashboardAuthService.authenticateSession(
          scope,
          bearerToken,
        );
      } catch (err) {
        // A database outage must not read as a dead session.
        if (errorsIs(err, errAuthUnavailable)) {
          return httpError("Could not verify the account", 500);
        }
        return httpError("Invalid token", 401);
      }
      return next(request, withScope(scope, { principal }));
    };
}

// NewDashboardOnlyMiddleware refuses a CLI credential, and refuses a missing
// principal, on the routes it wraps.
export function newDashboardOnlyMiddleware(): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      if (scope.cliAuth !== null) {
        return httpError("This route requires a dashboard session", 403);
      }
      if (scope.principal === null) {
        return httpError("This route requires a dashboard session", 403);
      }
      return next(request, scope);
    };
}

// NewAdminMiddleware guards a route behind the account-level admin flag,
// which the auth middleware reads from the users table on every request.
export function newAdminMiddleware(): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      const principal = scope.principal;
      if (principal === null) {
        return httpError("This action requires a dashboard session", 403);
      }
      if (!principal.isAdmin) {
        return httpError("This action requires an admin account", 403);
      }
      return next(request, scope);
    };
}
