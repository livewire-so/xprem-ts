// Port of internal/handlers/dashboard/auth_handler.go.
//
// TODO(port): the dashboard auth service and rate limiter come from
// ../services_seam.ts until internal/services and internal/ratelimit
// are integrated.

import { isDashboardEnabled } from "../../dashboard/dashboard.ts";
import { clientIp } from "../../helpers/client_ip.ts";
import { errorsIs } from "../../types/errors.ts";
import { renderError, renderThrottled } from "../errors.ts";
import {
  type Handler,
  type RequestScope,
  formValues,
  jsonResponse,
  serviceContext,
} from "../http_seam.ts";
import {
  Decision,
  type DashboardAuthService,
  type DashboardSession,
  type Limiter,
  errAccountPendingApproval,
  errAdminEmailNotSet,
  errAuthUnavailable,
  errPasswordLoginDisabledBySso,
} from "../services_seam.ts";

// maxCredentialsBody bounds the form these two routes read before the
// rate limiter gets a say.
//
// A null limiter refuses credential attempts with a 500 instead of
// allowing them: the wiring always provides one, so null is a
// misconfiguration, and silently dropping the throttle on the
// password endpoints is the fail-open outcome to avoid. Go's
// nil-receiver limiter allows everything; this is a deliberate
// hardening divergence.
export const maxCredentialsBody = 32 * 1024;

export class AuthHandler {
  dashboardAuthService: DashboardAuthService;
  limiter: Limiter | null;

  constructor(
    dashboardAuthService: DashboardAuthService,
    limiter: Limiter | null,
  ) {
    this.dashboardAuthService = dashboardAuthService;
    this.limiter = limiter;
  }

  loginHandler: Handler = async (request, scope) => {
    if (!isDashboardEnabled()) {
      return renderError(scope, 404, "Dashboard is disabled");
    }
    const form = await formValues(request, scope, maxCredentialsBody);
    const email = form.get("email")?.[0] ?? "";
    if (email === "") {
      return renderError(scope, 400, "Email is empty");
    }
    const password = form.get("password")?.[0] ?? "";
    if (password === "") {
      return renderError(scope, 400, "Password is empty");
    }
    // Before the password is verified, not after. Verifying it is
    // deliberately expensive, so an attempt that is going to be
    // refused anyway must not be allowed to spend that CPU: otherwise
    // the limit removes the point of an attack while leaving its
    // cost.
    if (this.limiter === null) {
      return renderError(scope, 500, "Rate limiting is not configured.");
    }
    const ip = clientIp(request, scope.peerAddress, scope.getenv);
    const decision = await this.checkLogin(email, ip);
    if (!decision.allowed) {
      return renderThrottled(scope, decision.retryAfterNs);
    }
    let session: DashboardSession;
    try {
      session = await this.dashboardAuthService.loginWithEmailPassword(
        serviceContext(scope),
        email,
        password,
      );
    } catch (err) {
      // A missing ADMIN_EMAIL is the operator's misconfiguration, not
      // the user's bad credential, surface the instruction instead of
      // a 401.
      if (errorsIs(err, errAdminEmailNotSet)) {
        return renderError(
          scope,
          500,
          err instanceof Error ? err.message : String(err),
        );
      }
      // A database outage is not a credentials problem either.
      if (errorsIs(err, errAuthUnavailable)) {
        return renderError(
          scope,
          500,
          "Could not verify the credentials, try again later",
        );
      }
      // The password was correct but SSO is enforced for this account:
      // the actionable message sends the member to the SSO button.
      if (errorsIs(err, errPasswordLoginDisabledBySso)) {
        return renderError(
          scope,
          403,
          err instanceof Error ? err.message : String(err),
        );
      }
      // Credentials were valid but the account is not approved (or was
      // revoked). Distinct from invalid credentials so the person
      // knows to wait for an admin instead of retrying their
      // password.
      if (errorsIs(err, errAccountPendingApproval)) {
        return renderError(
          scope,
          403,
          err instanceof Error ? err.message : String(err),
        );
      }
      await this.limiter?.recordLoginFailure(email, ip);
      return renderError(scope, 401, "Invalid credentials");
    }

    await this.limiter?.recordLoginSuccess(email);
    return sessionResponse(scope, session);
  };

  refreshTokenHandler: Handler = async (request, scope) => {
    if (!isDashboardEnabled()) {
      return renderError(scope, 404, "Dashboard is disabled");
    }
    const form = await formValues(request, scope, maxCredentialsBody);
    const refreshToken = form.get("refreshToken")?.[0] ?? "";
    if (refreshToken === "") {
      return renderError(scope, 400, "Refresh token is empty");
    }
    // Nothing identifies the caller until the token is validated, so
    // the address is the only subject to count against here.
    if (this.limiter === null) {
      return renderError(scope, 500, "Rate limiting is not configured.");
    }
    const ip = clientIp(request, scope.peerAddress, scope.getenv);
    const decision = await this.limiter.checkRefresh(ip);
    if (!decision.allowed) {
      return renderThrottled(scope, decision.retryAfterNs);
    }
    let session: DashboardSession;
    try {
      session = await this.dashboardAuthService.refreshSession(
        serviceContext(scope),
        refreshToken,
      );
    } catch (err) {
      // A database outage must not read as an expired session, the
      // client would drop a perfectly valid refresh token and force a
      // re-login. It is not a rejected token either, so it is not
      // counted.
      if (errorsIs(err, errAuthUnavailable)) {
        return renderError(scope, 500, "Error refreshing token");
      }
      await this.limiter?.recordRefreshFailure(ip);
      return renderError(scope, 401, "Error refreshing token");
    }
    return sessionResponse(scope, session);
  };

  async checkLogin(
    email: string,
    ip: ReturnType<typeof clientIp>,
  ): Promise<Decision> {
    if (this.limiter === null) {
      return new Decision({ allowed: false, retryAfterNs: 60_000_000_000n });
    }
    return this.limiter.checkLogin(email, ip);
  }
}

export function newAuthHandler(
  dashboardAuthService: DashboardAuthService,
  limiter: Limiter | null,
): AuthHandler {
  return new AuthHandler(dashboardAuthService, limiter);
}

// sessionResponse writes the token pair exactly as Go concatenates it.
// The tokens are JWTs (base64url and dots), so the bytes need no JSON
// escaping; keeping the concatenation keeps the wire bytes identical.
export function sessionResponse(
  scope: RequestScope,
  session: DashboardSession,
): Response {
  return jsonResponse(
    200,
    `{"token":"${session.token}","refreshToken":"${session.refreshToken}"}`,
    scope.responseHeaders,
  );
}
