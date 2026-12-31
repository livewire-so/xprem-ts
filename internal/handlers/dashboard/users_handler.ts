// Port of internal/handlers/dashboard/users_handler.go.
//
// TODO(port): the user/dashboard-auth services, their sentinels, and
// the rate limiter come from ../services_seam.ts until
// internal/services and internal/ratelimit are integrated, and
// UserResponse has no generated marshaler yet.

import {
  jsonEncodeBool,
  jsonQuote,
} from "../../gostd/encoding_json.ts";
import { formatRFC3339Nano, timeIsZero } from "../../gostd/time.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
} from "../../repository/errors.ts";
import type { User } from "../../repository/user_postgres.ts";
import { errorsAs, errorsIs } from "../../types/errors.ts";
import { renderError, renderJson, renderThrottled, requireDashboardPrincipal } from "../errors.ts";
import {
  type Handler,
  type RequestScope,
  decodeJsonBody,
  logPrintf,
  marshalSlice,
  maxApiBodyBytes,
  noContentResponse,
  serviceContext,
} from "../http_seam.ts";
import {
  type DashboardAuthService,
  type Limiter,
  ServicesValidationError,
  type UserService,
  errCannotChangeOwnAdminFlag,
  errCannotDeleteOwnAccount,
  errCannotDisableOwnAccount,
  errCannotResetOwnPassword,
  errInvalidCurrentPassword,
  errLastAdmin,
  errPasswordResetDisabledBySso,
  errUserCreationDisabledBySso,
  errUsersRequireControlPlane,
} from "../services_seam.ts";

export class UsersHandler {
  userService: UserService;
  // dashboardAuthService mints the replacement session handed back
  // when an account changes its own password, which revokes every
  // session it held.
  dashboardAuthService: DashboardAuthService;
  limiter: Limiter | null;

  constructor(
    userService: UserService,
    dashboardAuthService: DashboardAuthService,
    limiter: Limiter | null,
  ) {
    this.userService = userService;
    this.dashboardAuthService = dashboardAuthService;
    this.limiter = limiter;
  }

  // getMeHandler answers with the account behind the current session.
  // In control-plane mode the service re-reads the row so the
  // dashboard sees a revoked admin flag on its next load, not at
  // token refresh.
  getMeHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const principal = scope.principal;
    if (principal === null) {
      return renderError(scope, 401, "This route requires a dashboard session");
    }
    let user: User;
    try {
      user = await this.userService.getMe(
        serviceContext(scope),
        principal.userId,
        principal.email,
      );
    } catch (err) {
      // Only a missing row means the session is a leftover of a
      // deleted account; an infrastructure failure must not read as a
      // dead session.
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        return renderError(scope, 401, "Invalid token");
      }
      return renderError(scope, 500, "An internal error occurred.");
    }
    return renderJson(scope, 200, () => marshalUserResponse(userResponseFrom(user)));
  };

  changeMyPasswordHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const principal = scope.principal;
    if (principal === null) {
      return renderError(scope, 401, "This route requires a dashboard session");
    }
    let requestBody: { currentPassword: string; newPassword: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { currentPassword: "", newPassword: "" },
          "struct",
          "struct",
          [
            { name: "currentPassword", decode: (d, t) => { t.currentPassword = d.readString(t.currentPassword); } },
            { name: "newPassword", decode: (d, t) => { t.newPassword = d.readString(t.newPassword); } },
          ],
        ),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (requestBody.currentPassword === "" || requestBody.newPassword === "") {
      return renderError(
        scope,
        400,
        "currentPassword and newPassword are required",
      );
    }
    // This route is behind authentication, so the attacker it guards
    // against already holds a session and is trying to turn it into
    // the password itself, which is what would survive revoking that
    // session.
    if (this.limiter === null) {
      // Fail closed, as in the auth handler: no limiter wired means
      // no password guessing budget, so the change is refused.
      return renderError(scope, 500, "Rate limiting is not configured.");
    }
    const decision = await this.limiter.checkPasswordChange(principal.userId);
    if (!decision.allowed) {
      return renderThrottled(scope, decision.retryAfterNs);
    }
    try {
      await this.userService.changePassword(
        serviceContext(scope),
        principal.userId,
        requestBody.currentPassword,
        requestBody.newPassword,
      );
    } catch (err) {
      // Only a wrong current password counts. The other failures here
      // are validation of the NEW password and infrastructure, and
      // throttling someone for choosing a password that is too short
      // would lock them out of the fix.
      if (errorsIs(err, errInvalidCurrentPassword)) {
        await this.limiter?.recordPasswordChangeFailure(principal.userId);
      }
      return renderUserServiceError(scope, err);
    }
    await this.limiter?.recordPasswordChangeSuccess(principal.userId);
    // Changing the password revoked every session the account held,
    // including the one that just made this call. Handing back a fresh
    // pair keeps the person who typed the password signed in, while
    // every OTHER session stays dead: the forgotten laptop, the
    // attacker's stolen token. Doing it here rather than in the
    // service keeps the account rules and the session plumbing apart.
    let renewalError: unknown = null;
    try {
      const user = await this.userService.getMe(
        serviceContext(scope),
        principal.userId,
        principal.email,
      );
      const session = await this.dashboardAuthService.issueSession(
        serviceContext(scope),
        user,
      );
      return renderJson(
        scope,
        200,
        () =>
          `{"token":${jsonQuote(session.token)},` +
          `"refreshToken":${jsonQuote(session.refreshToken)}}`,
      );
    } catch (err) {
      renewalError = err;
    }
    // The password DID change, so answering an error would tell the
    // client the opposite of what happened. 204 is the same success
    // with no renewed session attached, which sends the client to the
    // sign-in page.
    logPrintf(
      scope,
      "password changed for user %s but the session could not be renewed: %v",
      principal.userId,
      renewalError,
    );
    return noContentResponse(scope.responseHeaders);
  };

  resetUserPasswordHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const principal = scope.principal;
    if (principal === null) {
      return renderError(scope, 401, "This route requires a dashboard session");
    }
    if (!principal.isAdmin) {
      return renderError(scope, 403, "Only admins can reset user passwords");
    }
    let requestBody: { newPassword: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ newPassword: "" }, "struct", "struct", [
          { name: "newPassword", decode: (d, t) => { t.newPassword = d.readString(t.newPassword); } },
        ]),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (requestBody.newPassword === "") {
      return renderError(scope, 400, "newPassword is required");
    }
    try {
      await this.userService.resetPassword(
        serviceContext(scope),
        principal.userId,
        scope.vars["USER_ID"] ?? "",
        requestBody.newPassword,
      );
    } catch (err) {
      return renderUserServiceError(scope, err);
    }
    // No replacement session: the target must sign in with the new
    // password, and the acting administrator keeps their existing
    // session.
    return noContentResponse(scope.responseHeaders);
  };

  getUsersHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let users: User[] | null;
    try {
      users = await this.userService.getUsers(serviceContext(scope));
    } catch (err) {
      return renderUserServiceError(scope, err);
    }
    // Go builds the response with make([]UserResponse, len(users)),
    // so a nil slice renders [] rather than null or a crash.
    const response = (users ?? []).map(userResponseFrom);
    return renderJson(scope, 200, () => marshalSlice(response, marshalUserResponse));
  };

  createUserHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let requestBody: { email: string; password: string; isAdmin: boolean };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { email: "", password: "", isAdmin: false as boolean },
          "struct",
          "struct",
          [
            { name: "email", decode: (d, t) => { t.email = d.readString(t.email); } },
            { name: "password", decode: (d, t) => { t.password = d.readString(t.password); } },
            { name: "isAdmin", decode: (d, t) => { t.isAdmin = d.readBool(t.isAdmin); } },
          ],
        ),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (requestBody.email === "" || requestBody.password === "") {
      return renderError(scope, 400, "email and password are required");
    }
    let user: User;
    try {
      user = await this.userService.createUser(
        serviceContext(scope),
        requestBody.email,
        requestBody.password,
        requestBody.isAdmin,
      );
    } catch (err) {
      return renderUserServiceError(scope, err);
    }
    return renderJson(scope, 201, () =>
      marshalUserResponse(userResponseFrom(user)),
    );
  };

  // updateUserHandler patches the two admin-controlled flags of an
  // account. Both fields are optional pointers so a request can carry
  // either one without the absent one reading as "set to false";
  // sending both applies both.
  updateUserHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const principal = scope.principal;
    if (principal === null) {
      return renderError(scope, 401, "This route requires a dashboard session");
    }
    const targetUserId = scope.vars["USER_ID"] ?? "";
    let requestBody: { isAdmin: boolean | null; enabled: boolean | null };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { isAdmin: null as boolean | null, enabled: null as boolean | null },
          "struct",
          "struct",
          [
            {
              name: "isAdmin",
              decode: (d, t) => {
                t.isAdmin = d.readPointer(t.isAdmin, (): boolean => false, (d, cur) =>
                  d.readBool(cur));
              },
            },
            {
              name: "enabled",
              decode: (d, t) => {
                t.enabled = d.readPointer(t.enabled, (): boolean => false, (d, cur) =>
                  d.readBool(cur));
              },
            },
          ],
        ),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (requestBody.isAdmin === null && requestBody.enabled === null) {
      return renderError(scope, 400, "isAdmin or enabled is required");
    }
    if (requestBody.isAdmin !== null) {
      try {
        await this.userService.setUserAdmin(
          serviceContext(scope),
          principal.userId,
          targetUserId,
          requestBody.isAdmin,
        );
      } catch (err) {
        return renderUserServiceError(scope, err);
      }
    }
    if (requestBody.enabled !== null) {
      try {
        await this.userService.setUserEnabled(
          serviceContext(scope),
          principal.userId,
          targetUserId,
          requestBody.enabled,
        );
      } catch (err) {
        return renderUserServiceError(scope, err);
      }
    }
    return noContentResponse(scope.responseHeaders);
  };

  deleteUserHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const principal = scope.principal;
    if (principal === null) {
      return renderError(scope, 401, "This route requires a dashboard session");
    }
    const targetUserId = scope.vars["USER_ID"] ?? "";
    try {
      await this.userService.deleteUser(
        serviceContext(scope),
        principal.userId,
        targetUserId,
      );
    } catch (err) {
      return renderUserServiceError(scope, err);
    }
    return noContentResponse(scope.responseHeaders);
  };
}

export function newUsersHandler(
  userService: UserService,
  dashboardAuthService: DashboardAuthService,
  limiter: Limiter | null,
): UsersHandler {
  return new UsersHandler(userService, dashboardAuthService, limiter);
}

// UserResponse is the public shape of a user account. id is empty in
// stateless mode, where the account is ADMIN_EMAIL and not a database
// row. lastConnectedAt is empty until the account's first successful
// sign-in.
export class UserResponse {
  id = "";
  email = "";
  isAdmin = false;
  // enabled is false for an account an admin revoked, or one awaiting
  // approval under SSO manual validation.
  enabled = false;
  createdAt = "";
  lastConnectedAt = "";

  constructor(init?: Partial<UserResponse>) {
    Object.assign(this, init);
  }
}

export function userResponseFrom(user: User): UserResponse {
  const createdAt = timeIsZero(user.createdAt)
    ? ""
    : formatRfc3339Seconds(user.createdAt);
  const lastConnectedAt =
    user.lastConnectedAt === null
      ? ""
      : formatRfc3339Seconds(user.lastConnectedAt);
  return new UserResponse({
    id: user.id,
    email: user.email,
    isAdmin: user.isAdmin,
    enabled: user.enabled,
    createdAt,
    lastConnectedAt,
  });
}

// formatRfc3339Seconds is Go's Format(time.RFC3339) in UTC: whole
// seconds, sub-second digits truncated, never rounded.
function formatRfc3339Seconds(unixNanos: bigint): string {
  return formatRFC3339Nano(unixNanos).replace(/\.\d+Z$/, "Z");
}

function marshalUserResponse(response: UserResponse): string {
  let body =
    `{"id":${jsonQuote(response.id)},"email":${jsonQuote(response.email)},` +
    `"isAdmin":${jsonEncodeBool(response.isAdmin)},` +
    `"enabled":${jsonEncodeBool(response.enabled)}`;
  if (response.createdAt !== "") {
    body += `,"createdAt":${jsonQuote(response.createdAt)}`;
  }
  if (response.lastConnectedAt !== "") {
    body += `,"lastConnectedAt":${jsonQuote(response.lastConnectedAt)}`;
  }
  return body + "}";
}

// renderUserServiceError maps the user service's business-rule errors
// onto explicit status codes; anything unrecognized stays an opaque
// 500.
export function renderUserServiceError(
  scope: RequestScope,
  err: unknown,
): Response {
  const message = err instanceof Error ? err.message : String(err);
  if (
    errorsIs(err, errUsersRequireControlPlane) ||
    errorsIs(err, errCannotChangeOwnAdminFlag) ||
    errorsIs(err, errCannotDeleteOwnAccount) ||
    errorsIs(err, errCannotDisableOwnAccount) ||
    errorsIs(err, errCannotResetOwnPassword) ||
    errorsIs(err, errInvalidCurrentPassword)
  ) {
    return renderError(scope, 400, message);
  }
  if (
    errorsIs(err, errLastAdmin) ||
    errorsIs(err, errPasswordResetDisabledBySso) ||
    errorsIs(err, errUserCreationDisabledBySso)
  ) {
    return renderError(scope, 409, message);
  }
  const validationErr = errorsAs(err, ServicesValidationError);
  if (validationErr !== null) {
    return renderError(scope, 400, validationErr.message);
  }
  const notFoundErr = errorsAs(err, ErrResourceNotFound);
  if (notFoundErr !== null) {
    return renderError(scope, 404, notFoundErr.message);
  }
  const alreadyExistsErr = errorsAs(err, ErrResourceAlreadyExists);
  if (alreadyExistsErr !== null) {
    return renderError(scope, 409, alreadyExistsErr.message);
  }
  return renderError(scope, 500, "An internal error occurred.");
}
