// Port of internal/router/access_app.go.
//
// Clean-room ee boundary (PORTING.md section 12): apikeyrestrictions and
// rbac are ee packages whose originals were not read. Only the MIT call
// sites' interface shapes are reproduced here: the Action / Permission /
// Fallback vocabularies as named string values, CliRequest, and the
// RequirePermission / RequireAppVisible middleware factories. The default
// implementations below fail closed: a permission-gated route is refused
// unless the composition root injects a service that can actually judge
// it, because a restriction configured in a shared database is live policy
// and "recorded but unenforced" is fail-open with paperwork. The fallback
// a route declares is what a member gets when roles are not enforced; the
// stub cannot prove roles are not enforced, so it does not apply the
// fallback on its own — an injected service that knows enforcement is off
// may. TODO(port): ee clean-room replacements (section 12, D-17).

import { newAdminMiddleware } from "../middleware/auth_middleware.ts";
import {
  httpError,
  renderError,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "../middleware/http.ts";
import type { Addr } from "../gostd/net_netip.ts";
import { PortError } from "../types/errors.ts";
import { authorizeCliRequest } from "./access_cli.ts";
import { branchVar, branchVarName, type MuxRouter } from "./router.ts";

// apikeyrestrictions.Action. The values are the action names the MIT routes
// declare; IsValidAction is the closed set those routes use.
export type Action = string;
export const actionRead: Action = "read";
export const actionPublish: Action = "publish";
export const actionRollback: Action = "rollback";

export function isValidAction(action: string): boolean {
  return (
    action === actionRead || action === actionPublish || action === actionRollback
  );
}

// apikeyrestrictions.CliRequest.
export interface CliRequest {
  appId: string;
  apiKeyId: bigint;
  branch: string;
  action: Action;
  clientIp: Addr;
}

// rbac.Permission / rbac.Fallback vocabularies from the MIT route table.
export type Permission = string;
export const noPermission: Permission = "";
export const permAppDelete: Permission = "app.delete";
export const permAppRename: Permission = "app.rename";
export const permCertificateRead: Permission = "certificate.read";
export const permBranchCreate: Permission = "branch.create";
export const permBranchDelete: Permission = "branch.delete";
export const permBranchProtect: Permission = "branch.protect";
export const permChannelCreate: Permission = "channel.create";
export const permChannelDelete: Permission = "channel.delete";
export const permChannelBranchSurfing: Permission = "channel.branch_surfing";
export const permChannelEditBranch: Permission = "channel.edit_branch";
export const permChannelRolloutManage: Permission = "channel.rollout_manage";
export const permUpdateRolloutManage: Permission = "update.rollout_manage";
export const permUpdatePublish: Permission = "update.publish";
export const permApiKeysManage: Permission = "api_keys.manage";
export const permIdentityRead: Permission = "identity.read";
export const permIdentityManage: Permission = "identity.manage";
export const permObserveRead: Permission = "observe.read";

export type Fallback = string;
export const fallbackAdminOnly: Fallback = "admin_only";
export const fallbackAnyMember: Fallback = "any_member";

// The rbac service surface the router calls.
export interface RbacService {
  requirePermission(perm: Permission, fallback: Fallback): MiddlewareFunc;
  requireAppVisible(): MiddlewareFunc;
}

// Fail-closed clean-room stub: permission routes refuse everyone, app
// visibility refuses the unauthenticated and admits an authenticated
// principal/credential only to AnyViewer routes (permission routes still
// refuse). Injecting a real service replaces both decisions.
export class FailClosedRbacService implements RbacService {
  requirePermission(_perm: Permission, _fallback: Fallback): MiddlewareFunc {
    return (_next: Handler): Handler =>
      async (): Promise<Response> =>
        httpError("This action requires a permission this deployment cannot verify", 403);
  }

  requireAppVisible(): MiddlewareFunc {
    return (next: Handler): Handler =>
      async (request: Request, scope: RequestScope): Promise<Response> => {
        if (scope.principal === null && scope.cliAuth === null) {
          return httpError("This route requires a dashboard session", 403);
        }
        return next(request, scope);
      };
  }
}

// AppAccess is a route's declaration of who may call it: whether a publishing
// token may reach it, and what a member needs when RBAC is enforced or not.
export class AppAccess {
  token = false;
  tokenAction: Action = "";
  perm: Permission = noPermission;
  fallback: Fallback = "";
  adminOnly = false;
  // declared distinguishes a real declaration from the zero value.
  declared = false;

  constructor(init?: Partial<AppAccess>) {
    if (init) Object.assign(this, init);
  }
}

// AnyViewer allows any account that may see the app.
export function anyViewer(): AppAccess {
  return new AppAccess({ declared: true, perm: noPermission });
}

// AnyViewerOrToken is AnyViewer, plus a publishing credential authorized for
// action on the route's {BRANCH}.
export function anyViewerOrToken(action: Action): AppAccess {
  if (!isValidAction(action)) {
    throw new PortError(
      "router: AnyViewerOrToken called with an unknown action " + action,
    );
  }
  return new AppAccess({
    declared: true,
    perm: noPermission,
    token: true,
    tokenAction: action,
  });
}

// NeedsPermission gates the route behind perm once roles are enforced, and
// behind fallback when they are not.
export function needsPermission(
  perm: Permission,
  fallback: Fallback,
): AppAccess {
  if (perm === noPermission) {
    throw new PortError(
      "router: NeedsPermission called with NoPermission, which gates nothing; use AnyViewer() if that is the intent",
    );
  }
  if (fallback !== fallbackAdminOnly && fallback !== fallbackAnyMember) {
    throw new PortError(
      "router: NeedsPermission called without a Fallback; say what a member gets when roles are not enforced",
    );
  }
  return new AppAccess({ declared: true, perm, fallback });
}

// AdminOnly allows admin accounts only: no role can grant the route.
export function adminOnlyAccess(): AppAccess {
  return new AppAccess({
    declared: true,
    perm: noPermission,
    adminOnly: true,
  });
}

// cliAccessPolicy is the access decision the guard asks for a CLI request.
export interface CliAccessPolicy {
  authorize(scope: RequestScope, req: CliRequest): Promise<void>;
}

// appGroup registers the app-scoped routes.
export class AppGroup {
  router: MuxRouter;
  rbacService: RbacService;
  apiKeyAccess: CliAccessPolicy;

  constructor(init: {
    router: MuxRouter;
    rbacService: RbacService;
    apiKeyAccess: CliAccessPolicy;
  }) {
    this.router = init.router;
    this.rbacService = init.rbacService;
    this.apiKeyAccess = init.apiKeyAccess;
  }

  route(
    method: string,
    path: string,
    handler: Handler,
    access: AppAccess,
  ): void {
    if (!access.declared) {
      throw new PortError(
        "router: " + method + " " + path +
          " was registered without an AppAccess declaration",
      );
    }
    if (access.token && !path.includes(branchVar)) {
      throw new PortError(
        "router: " + method + " " + path +
          " lets a publishing token in but names no " + branchVar +
          "; a token is scoped to branches, so a branchless route cannot be judged",
      );
    }
    this.router.handle(path, this.guard(access)(handler)).methods(method);
  }

  // guard turns one AppAccess into the middleware that enforces it.
  guard(access: AppAccess): MiddlewareFunc {
    let permission: MiddlewareFunc | null = null;
    if (access.perm !== noPermission) {
      permission = this.rbacService.requirePermission(
        access.perm,
        access.fallback,
      );
    }
    if (access.adminOnly) {
      permission = newAdminMiddleware();
    }

    return (next: Handler): Handler => {
      const gated = permission !== null ? permission(next) : next;
      return async (
        request: Request,
        scope: RequestScope,
      ): Promise<Response> => {
        const credential = scope.cliAuth;
        if (credential !== null) {
          if (!access.token) {
            return renderError(403, "This route requires a dashboard session");
          }
          const refusal = await authorizeCliRequest(
            this.apiKeyAccess,
            request,
            scope,
            credential,
            access.tokenAction,
            scope.vars[branchVarName] ?? "",
          );
          if (refusal !== null) return refusal;
          return gated(request, scope);
        }
        return gated(request, scope);
      };
    };
  }
}
