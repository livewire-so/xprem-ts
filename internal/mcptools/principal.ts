// Port of internal/mcptools/principal.go.
//
// Access and Fallback are declared here, not in register.ts as in Go, so the
// tool modules can construct their access values at module evaluation without
// a circular-import TDZ against register.ts (which imports every register
// function); register.ts re-exports them. Recorded divergence, PORTING.md
// section 1 declaration-order exception.

import { configLogger } from "../../config/config.ts";
import { quote } from "../gostd/strconv.ts";
import type { McpToolRequest } from "../mcp/service.ts";
import {
  ErrBranchHasActiveChannels,
  ErrBranchInActiveRollout,
  ErrBranchProtected,
  ErrChannelHasActiveRollout,
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errNotSupportedInStatelessMode,
} from "../repository/errors.ts";
import type { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import {
  RepublishError,
  errActiveRolloutBlocksPublish,
  errNoChangesDetected,
  errPublishGroupNotFound,
  errRolloutSuperseded,
} from "../services/deployment_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError, errorsAs, errorsIs } from "../types/errors.ts";
import { ValidationError } from "../validation/validation.ts";
import type { AppLister, AppVisibilityFunc, Deps } from "./register.ts";

// Fallback is what gates a tool when roles are not enforced; the MIT twin of
// the rbac fallback the composition root maps it to. Go's int-based type is a
// bigint in the frozen type table (the generated marshal pair reads it as
// int64).
export type Fallback = bigint;

export const fallbackAdminOnly: Fallback = 1n;
export const fallbackAnyMember: Fallback = 2n;

// Access declares who may see and call a gated tool: the rbac permission once
// roles are enforced, the fallback until then. An empty Perm means no grant
// can ever carry it, so the fallback alone decides: {Fallback:
// FallbackAdminOnly} reads as an admin-only tool. The shared per-tool
// instances are frozen at their definition sites: one mutable Access handed
// to every session and decision function would let any of them rewrite the
// gate for all the others.
export class Access {
  perm = "";
  fallback: Fallback = 0n;

  constructor(init?: Partial<Access>) {
    Object.assign(this, init);
  }
}

// principalFromRequest resolves who this tool call acts as; exported for the
// ee tool package. Go reads the identity the OAuth verifier stored in the
// request's TokenInfo Extra; the TS transport seam carries that same
// principal on the request object. A malformed principal (not the shape the
// verifier stamps) resolves to null, never to a partially trusted identity:
// every gate below fails closed on null.
export function principalFromRequest(
  req: McpToolRequest | null | undefined,
): DashboardPrincipal | null {
  return wellFormedPrincipal(req?.principal ?? null);
}

// wellFormedPrincipal is the shape gate every principal crossing the seam
// must pass, at session build (configurator) and at execution
// (principalFromRequest): a non-empty email, a boolean isAdmin, a finite
// integer sessionVersion (NaN and Infinity are not versions a verifier
// stamps), and a non-empty userId -- with one explicit exception. The
// stateless deployment's admin principal (services'
// resolveStatelessPrincipal) has no users-table row, so its userId is
// "" and its sessionVersion is 0; that exact shape -- empty userId,
// isAdmin, sessionVersion 0, non-empty email -- is accepted, because
// refusing it would make every tool unusable in stateless mode while
// the dashboard session for the same account works. An empty userId in
// any other shape (non-admin, or a nonzero sessionVersion no stateless
// mint produces) still fails closed. Note the OAuth path never stamps
// this shape today: authenticateMcpToken refuses a token with no user
// id, so acceptance here only takes effect if a future verifier stamps
// the stateless admin directly; the gate stays fail-closed either way.
// This is a shape check, not authentication: the transport/verifier
// must authenticate the caller and stamp only the identity it
// verified. A well-formed stamp from an unauthenticated source is
// still unauthenticated — nothing here can tell the difference, so the
// seam contract puts authentication entirely on the stamping side.
export function wellFormedPrincipal(
  principal: unknown,
): DashboardPrincipal | null {
  if (typeof principal !== "object" || principal === null) {
    return null;
  }
  const candidate = principal as Record<string, unknown>;
  if (
    typeof candidate["userId"] !== "string" ||
    typeof candidate["email"] !== "string" ||
    candidate["email"] === "" ||
    typeof candidate["isAdmin"] !== "boolean" ||
    typeof candidate["sessionVersion"] !== "number" ||
    !Number.isInteger(candidate["sessionVersion"])
  ) {
    return null;
  }
  if (
    candidate["userId"] === "" &&
    !(candidate["isAdmin"] === true && candidate["sessionVersion"] === 0)
  ) {
    return null;
  }
  return principal as DashboardPrincipal;
}

// errAppNotFound reads like a 404 on purpose, mirroring the rbac semantics: a
// member without access must not learn the app exists.
// Frozen: one shared instance is thrown to every caller, so no handler or
// seam implementation may rewrite its message for the next one.
export const errAppNotFound = Object.freeze(
  new PortError("app not found", {
    code: "ErrAppNotFound",
  }),
);

// boolPtr is for the SDK's optional tool hints. The TS descriptor carries the
// hint values directly, so this is the identity the register functions keep
// for shape parity with Go.
export function boolPtr(value: boolean): boolean {
  return value;
}

// requireAppPermission is the gate of the app-scoped write tools: it resolves
// the caller and authorizes the action on that app, the same decision the
// route twin takes. Visibility of the tool itself is decided at session
// creation; this is the one that protects the action.
// It returns a context carrying the principal: the services resolve their
// audit actor from it (services.PrincipalFromContext), so without this the
// mutations would be recorded with an empty actor.
export async function requireAppPermission(
  ctx: ServiceContext,
  deps: Deps,
  req: McpToolRequest,
  appId: string,
  access: Access,
): Promise<[ServiceContext, DashboardPrincipal]> {
  const principal = principalFromRequest(req);
  if (principal === null) {
    throw new PortError("no authenticated account on this session");
  }
  // Existence then authorization, the order the dashboard subrouter uses
  // (AppResolverMiddleware, then rbac). Visibility is deliberately NOT
  // checked here: Authorize already answers ErrNoAppAccess ("app not
  // found") for a member with no grant on the app, so asking VisibleApps
  // first would be the same decision at the cost of two more reads.
  await appExists(ctx, deps.apps, appId);
  if (typeof deps.authorize !== "function") {
    // No ee decision function wired: deny. An absent authorization check
    // must never become an allow.
    configLogger().printf(
      "mcp tools: no authorize decision wired, denying %s on app %s for user %s",
      access.perm,
      appId,
      principal.userId,
    );
    throw errAppNotFound;
  }
  try {
    await deps.authorize(ctx, principal, appId, access);
  } catch (err) {
    if (err instanceof PortError) {
      // The decision function's own refusal: its message is the
      // client-facing answer, as in Go. Seam contract (register.ts): the
      // decision must throw a PortError whose message is exactly that
      // refusal, never a wrapper embedding an internal cause — it is
      // returned verbatim.
      throw err;
    }
    // Anything else is infrastructure failure inside the decision, not a
    // refusal the caller may read: log it, mask it, and still deny.
    configLogger().printf(
      "mcp tools: authorize failed for user %s on app %s: %v",
      principal.userId,
      appId,
      err,
    );
    throw new PortError("could not check the app access, try again later");
  }
  return [{ ...ctx, principal }, principal];
}

// writeError keeps a write failure readable: the service and store messages
// are actionable (protected branch, active rollout, unknown update), so they
// reach the caller, while unexpected failures are logged and masked. Only
// the actionable node's own message is returned, never the whole wrapper:
// a service error wrapped as "create branch: <store detail>: branch is
// protected" must not echo the wrapper's internal context to the caller,
// so the message is extracted from the matched node and re-thrown bare.
export function writeError(
  err: unknown,
  action: string,
  logPrefix: string,
  principal: DashboardPrincipal,
  appId: string,
): PortError {
  const actionable = actionableWriteMessage(err);
  if (actionable !== null) {
    return new PortError(actionable);
  }
  configLogger().printf(
    "%s failed for user %s on app %s: %v",
    logPrefix,
    principal.userId,
    appId,
    err,
  );
  return new PortError("could not " + action + ", try again later");
}

// requireBranchRuntimeVersion refuses a publish target that does not exist,
// with a message naming what to fix. Without it the insert resolves the pair
// to nothing and fails on a not-null constraint, which reads as an internal
// error and tells the caller nothing (a branch id passed as a name lands
// exactly there).
export async function requireBranchRuntimeVersion(
  ctx: ServiceContext,
  deps: Deps,
  appId: string,
  branchName: string,
  runtimeVersion: string,
): Promise<void> {
  let branches;
  try {
    if (deps.branches === null) throw new PortError("branches service not wired");
    branches = await deps.branches.getBranches(ctx, appId);
  } catch (err) {
    configLogger().printf(
      "mcp tools could not list the branches of app %s: %v",
      appId,
      err,
    );
    throw new PortError("could not check the branch, try again later");
  }
  let found = false;
  for (const branch of branches) {
    if (branch.branchName === branchName) {
      found = true;
      break;
    }
  }
  if (!found) {
    throw new PortError(
      "no branch named " +
        quote(branchName) +
        " on this app; list the branches with get_branches and pass the branch NAME",
    );
  }
  let versions;
  try {
    versions = await deps.branches.getRuntimeVersionsWithUpdateStats(
      ctx,
      appId,
      branchName,
    );
  } catch (err) {
    configLogger().printf(
      "mcp tools could not list the runtime versions of app %s branch %s: %v",
      appId,
      branchName,
      err,
    );
    throw new PortError("could not check the runtime version, try again later");
  }
  for (const version of versions) {
    if (version.runtimeVersion === runtimeVersion) {
      return;
    }
  }
  throw new PortError(
    "branch " +
      quote(branchName) +
      " has no runtime version " +
      quote(runtimeVersion) +
      "; list them with get_runtime_versions",
  );
}

// isActionableWriteError reports whether a write failure tells the caller
// something it can act on. Everything else is infrastructure and gets
// masked.
export function isActionableWriteError(err: unknown): boolean {
  return actionableWriteMessage(err) !== null;
}

// actionableWriteMessage extracts the client-facing message of the
// actionable node inside a write failure — the matched typed error's or
// sentinel's own message, without any wrapper text around it — or null
// when the failure is not actionable.
function actionableWriteMessage(err: unknown): string | null {
  const actionableClasses: Array<new (...args: never[]) => Error> = [
    ValidationError,
    ErrResourceNotFound,
    ErrResourceAlreadyExists,
    ErrBranchProtected,
    ErrBranchHasActiveChannels,
    ErrBranchInActiveRollout,
    ErrChannelHasActiveRollout,
    RepublishError,
  ];
  for (const errorClass of actionableClasses) {
    const matched = errorsAs(err, errorClass);
    if (matched !== null) {
      return matched.message;
    }
  }
  for (const sentinel of [
    errActiveRolloutBlocksPublish,
    errRolloutSuperseded,
    errPublishGroupNotFound,
    errNoChangesDetected,
    errNotSupportedInStatelessMode,
  ]) {
    if (errorsIs(err, sentinel)) {
      return sentinel.message;
    }
  }
  return null;
}

export async function requireAppVisible(
  ctx: ServiceContext,
  deps: Deps,
  principal: DashboardPrincipal,
  appId: string,
): Promise<void> {
  return requireAppAccess(ctx, principal, appId, deps.apps, deps.visibleApps);
}

// requireAppAccess gates the app-scoped tools: the app must exist and the
// account must be allowed to see it. Both halves matter: VisibleApps answers
// restricted=false for admins and for deployments without enforced roles, so
// on its own it lets an unknown app id through to the services, where a
// nonexistent app reads as an empty result or a constraint error instead of
// "no such app". It takes its two dependencies rather than a Deps so the ee
// tool package shares this one implementation of the answer.
export async function requireAppAccess(
  ctx: ServiceContext,
  principal: DashboardPrincipal,
  appId: string,
  apps: AppLister | null,
  visibleApps: AppVisibilityFunc | null,
): Promise<void> {
  if (appId === "") {
    throw new PortError("appId is required; list the apps with get_apps");
  }
  if (typeof visibleApps !== "function") {
    // No visibility decision wired: deny, masked like a failed check.
    configLogger().printf(
      "mcp tools: no visible-apps decision wired, denying user %s",
      principal.userId,
    );
    throw new PortError("could not check the app access, try again later");
  }
  let restricted: boolean;
  let visible: Map<string, boolean> | null;
  try {
    [restricted, visible] = await visibleApps(ctx, principal);
  } catch (err) {
    configLogger().printf(
      "mcp tools could not resolve the visible apps of user %s: %v",
      principal.userId,
      err,
    );
    throw new PortError("could not check the app access, try again later");
  }
  if (restricted) {
    // A visible app is an app the account holds a grant on, so it exists:
    // nothing more to read.
    if (visible === null || visible.get(appId) !== true) {
      throw errAppNotFound;
    }
    return;
  }
  // Unrestricted scope (an admin, or a deployment without enforced roles):
  // the check above looked at nothing, so an unknown id would reach the
  // services and read as an empty result or a constraint error.
  return appExists(ctx, apps, appId);
}

// appExists is the tool-layer twin of the dashboard's AppResolverMiddleware.
// It answers like an app the account may not see, so the two cases stay
// indistinguishable.
async function appExists(
  ctx: ServiceContext,
  apps: AppLister | null,
  appId: string,
): Promise<void> {
  if (appId === "") {
    throw new PortError("appId is required; list the apps with get_apps");
  }
  let descriptors;
  try {
    if (apps === null) throw new PortError("apps service not wired");
    descriptors = await apps.getApps(ctx);
  } catch (err) {
    configLogger().printf("mcp tools could not list the apps: %v", err);
    throw new PortError("could not check the app, try again later");
  }
  for (const descriptor of descriptors) {
    if (descriptor.id === appId) {
      return;
    }
  }
  throw errAppNotFound;
}
