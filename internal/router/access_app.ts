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
// may. This fail-closed stub is the final clean-room behavior for the
// ee RBAC surface (PORTING.md section 12, freeze D-17), not a
// placeholder: permission routes refuse, and app visibility is
// vouched only by a CLI credential for the route's app or an
// explicitly injected seam. A deployment with per-app membership
// injects a real RbacService through the composition root.

import { newAdminMiddleware } from "../middleware/auth_middleware.ts";
import { renderError } from "../handlers/errors.ts";
import {
  httpError,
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

// AppVisibilitySeam is the composition root's evidence that a dashboard
// principal may see the app named by the route, for deployments where
// membership is not per-app: a stateless/single-tenant community
// deployment injects a seam that answers from its own configuration
// (e.g. "the one configured app, for any signed-in account"). Without
// a seam the stub has no evidence and refuses -- admitting every
// authenticated account to every app (the previous behavior) is
// fail-open in any multi-tenant database this stub might be pointed
// at, and AnyViewer routes carry real data (branches, channels,
// signing keys, API keys). Injecting a real RBAC service replaces the
// decision entirely; the seam exists so single-tenant deployments keep
// working by explicit assertion, not by default.
export type AppVisibilitySeam = (
  scope: RequestScope,
  appId: string,
) => Promise<boolean>;

// Fail-closed clean-room stub: permission routes refuse everyone; app
// visibility refuses unless the request carries verifiable evidence
// for this app -- a CLI credential authenticated for exactly the
// route's APP_ID, or a dashboard principal the injected visibility
// seam vouches for.
export class FailClosedRbacService implements RbacService {
  private readonly appVisibility: AppVisibilitySeam | null;
  private readonly singleTenantFallbacks: boolean;

  constructor(options?: {
    appVisibility?: AppVisibilitySeam;
    // Explicit operator assertion that this deployment is
    // single-tenant and roles are not enforced (the composition
    // root logs it at boot, like the stateless assertion). Only
    // then may a route's declared fallback judge the principal:
    // admin_only admits admins, any_member admits any signed-in
    // account. Without the assertion the stub cannot prove roles
    // are unenforced, so permission routes keep refusing.
    singleTenantFallbacks?: boolean;
  }) {
    this.appVisibility = options?.appVisibility ?? null;
    this.singleTenantFallbacks = options?.singleTenantFallbacks ?? false;
  }

  requirePermission(_perm: Permission, fallback: Fallback): MiddlewareFunc {
    return (next: Handler): Handler =>
      async (request: Request, scope: RequestScope): Promise<Response> => {
        if (this.singleTenantFallbacks && scope.principal !== null) {
          if (fallback === fallbackAnyMember || scope.principal.isAdmin) {
            return next(request, scope);
          }
          return httpError("This action requires an admin account", 403);
        }
        return httpError(
          "This action requires a permission this deployment cannot verify",
          403,
        );
      };
  }

  requireAppVisible(): MiddlewareFunc {
    return (next: Handler): Handler =>
      async (request: Request, scope: RequestScope): Promise<Response> => {
        const appId = scope.vars["APP_ID"] ?? "";
        const credential = scope.cliAuth;
        if (credential !== null) {
          // A credential authenticated for a different app is no
          // evidence for this one.
          if (appId === "" || credential.appId !== appId) {
            return httpError("This route requires a dashboard session", 403);
          }
          return next(request, scope);
        }
        if (scope.principal === null) {
          return httpError("This route requires a dashboard session", 403);
        }
        if (this.appVisibility === null) {
          return httpError(
            "App visibility cannot be verified in this deployment",
            403,
          );
        }
        let visible: boolean;
        try {
          visible = await this.appVisibility(scope, appId);
        } catch {
          return httpError(
            "App visibility cannot be verified in this deployment",
            403,
          );
        }
        if (!visible) {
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
    // A declaration carrying both a permission and adminOnly must
    // satisfy both. Go's guard lets adminOnly replace the permission
    // middleware; composing instead is a deliberate hardening
    // divergence -- replacing would silently weaken a route that
    // declared both, and no production route declares both, so the
    // composition changes no current route's behavior.
    const gates: MiddlewareFunc[] = [];
    if (access.perm !== noPermission) {
      gates.push(
        this.rbacService.requirePermission(access.perm, access.fallback),
      );
    }
    if (access.adminOnly) {
      gates.push(newAdminMiddleware());
    }

    return (next: Handler): Handler => {
      let gated = next;
      for (let i = gates.length - 1; i >= 0; i--) {
        gated = gates[i](gated);
      }
      return async (
        request: Request,
        scope: RequestScope,
      ): Promise<Response> => {
        const credential = scope.cliAuth;
        if (credential !== null) {
          if (!access.token) {
            return renderError(scope, 403, "This route requires a dashboard session");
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
