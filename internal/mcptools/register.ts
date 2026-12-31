// Port of internal/mcptools/register.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) and
// internal/services/{dashboard_auth_service,request_context,
// deployment_service}.ts (services shard) are not yet merged into this base;
// import paths are the Go signatures' home paths and this file stays pending
// until they land. The decision functions in Deps are the ee seam: this
// package never imports ee, and an unwired decision denies (principal.ts,
// configurator below) instead of allowing.
//
// Access/Fallback live in principal.ts and are re-exported here (see the
// divergence note there); everything else keeps Go's declaration order.

import type { AppDescriptor } from "../../config/apps.ts";
import { configLogger } from "../../config/config.ts";
import { jsonEncodeAny, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import type {
  ConfigureServer,
  McpServer,
  McpToolHandler,
  McpToolRequest,
  McpToolResult,
} from "../mcp/service.ts";
import type { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import type { GroupOperationResult } from "../services/deployment_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import type {
  BranchMapping,
  BundlePatch,
  ChannelMapping,
  Platform,
  RolloutUpdate,
  RuntimeVersionWithStats,
  Update,
  UpdateFeedItem,
  UpdateFeedQuery,
} from "../types/types.ts";
import { registerGetApps } from "./get_apps.ts";
import { registerGetBranches, registerGetRuntimeVersions } from "./get_branches.ts";
import { certificateAccess, registerGetCertificate } from "./get_certificate.ts";
import { registerGetChannelRollouts, registerGetChannels } from "./get_channels.ts";
import { registerGetServerConfig } from "./get_server_config.ts";
import { registerGetUpdatePatches } from "./get_update_patches.ts";
import { registerGetUpdateRollout } from "./get_update_rollout.ts";
import { registerGetUpdates } from "./get_updates.ts";
import {
  branchCreateAccess,
  branchDeleteAccess,
  registerCreateBranch,
  registerDeleteBranch,
} from "./manage_branches.ts";
import {
  channelCreateAccess,
  channelDeleteAccess,
  registerCreateChannel,
  registerDeleteChannel,
} from "./manage_channels.ts";
import { Access } from "./principal.ts";
import {
  publishAccess,
  registerRepublish,
  registerRollback,
} from "./publish_updates.ts";
import { registerWhoami } from "./whoami.ts";

export { Access, fallbackAdminOnly, fallbackAnyMember } from "./principal.ts";
export type { Fallback } from "./principal.ts";

// AppPermissions is the whole authorization truth of one account on one app:
// every catalog permission, held or not.
export class AppPermissions {
  appId = "";
  granted: string[] | null = null;
  denied: string[] | null = null;

  constructor(init?: Partial<AppPermissions>) {
    Object.assign(this, init);
  }
}

// AccountPermissions is the account's full permission picture, one entry per
// app it can see; the MIT twin of the rbac description wire maps onto it.
export class AccountPermissions {
  role = "";
  rolesEnforced = false;
  apps: AppPermissions[] | null = null;

  constructor(init?: Partial<AccountPermissions>) {
    Object.assign(this, init);
  }
}

// The data interfaces below are consumer-side slices of the MIT services;
// wire injects the services as-is.

// AppVisibilityFunc is the visibility decision the ee rbac service provides:
// restricted=false means every app is visible. Go's (bool, map, error) is a
// thrown error plus this pair; a null map is Go's nil map.
export type AppVisibilityFunc = (
  ctx: ServiceContext,
  principal: DashboardPrincipal,
) => Promise<[boolean, Map<string, boolean> | null]>;

export interface AppLister {
  getApps(ctx: ServiceContext): Promise<AppDescriptor[]>;
}

export interface BranchLister {
  getBranches(ctx: ServiceContext, appId: string): Promise<BranchMapping[]>;
  getRuntimeVersionsWithUpdateStats(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
  ): Promise<RuntimeVersionWithStats[]>;
}

export interface ChannelLister {
  getChannels(ctx: ServiceContext, appId: string): Promise<ChannelMapping[]>;
}

export interface UpdateFeedReader {
  getUpdateFeed(
    ctx: ServiceContext,
    appId: string,
    query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[]>;
}

export interface UpdateRolloutReader {
  getUpdateRollout(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<RolloutUpdate[]>;
}

export interface BundlePatchReader {
  listPatches(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    updateId: string,
  ): Promise<BundlePatch[]>;
}

export interface CertificateReader {
  retrieveAppCertificate(
    ctx: ServiceContext,
    appId: string,
    keyId: string,
  ): Promise<string>;
}

export interface BranchWriter {
  createBranch(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
  ): Promise<bigint>;
  deleteBranch(
    ctx: ServiceContext,
    branchName: string,
    appId: string,
  ): Promise<void>;
}

export interface ChannelWriter {
  createChannel(
    ctx: ServiceContext,
    appId: string,
    branchName: string | null,
    channelName: string,
  ): Promise<bigint>;
  deleteChannel(
    ctx: ServiceContext,
    channelName: string,
    appId: string,
  ): Promise<void>;
}

export interface DeploymentWriter {
  createRollback(
    ctx: ServiceContext,
    appId: string,
    platform: Platform,
    commitHash: string,
    runtimeVersion: string,
    branchName: string,
    message: string,
  ): Promise<Update>;
  republishUpdateById(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update>;
  republishPublishGroup(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    publishGroup: string,
  ): Promise<GroupOperationResult>;
}

// Deps carries what tools need from the composition root: MIT data access
// injected as-is, and decision functions whose implementations live in ee.
// Every field is a plain method value; wire assembles the struct without a
// line of logic, and tools compose data with decisions. A null field is Go's
// nil interface/func: the gates treat a missing decision as a denial and the
// handlers mask a missing data service like any other internal failure, so
// an unwired seam fails closed instead of panicking or allowing.
export class Deps {
  // Apps is the app store; visibility is decided by VisibleApps, never here.
  apps: AppLister | null = null;
  branches: BranchLister | null = null;
  channels: ChannelLister | null = null;
  updateFeed: UpdateFeedReader | null = null;
  updateRollouts: UpdateRolloutReader | null = null;
  bundlePatches: BundlePatchReader | null = null;
  certificates: CertificateReader | null = null;
  branchWriter: BranchWriter | null = null;
  channelWriter: ChannelWriter | null = null;
  deployments: DeploymentWriter | null = null;
  // SSOEnabled reports whether enterprise SSO is active; get_server_config
  // surfaces it.
  ssoEnabled: ((ctx: ServiceContext) => boolean) | null = null;
  // VisibleApps is the visibility decision: restricted=false means every
  // app is visible to the principal.
  visibleApps: AppVisibilityFunc | null = null;
  // CanUseSomewhere decides tool visibility at session creation: whether
  // the principal may use an access-gated tool on at least one app.
  canUseSomewhere:
    | ((
        ctx: ServiceContext,
        principal: DashboardPrincipal,
        access: Access,
      ) => boolean | Promise<boolean>)
    | null = null;
  // Authorize gates one tool execution on one app, with the same semantics
  // as a route guard. Its refusal must be a PortError carrying the
  // client-facing message; any other throw is masked as an internal
  // failure (and still denies).
  authorize:
    | ((
        ctx: ServiceContext,
        principal: DashboardPrincipal,
        appId: string,
        access: Access,
      ) => void | Promise<void>)
    | null = null;
  // DescribePermissions answers whoami: the account's full permission
  // picture over the given apps, granted and denied.
  describePermissions:
    | ((
        ctx: ServiceContext,
        principal: DashboardPrincipal,
        appIds: string[],
      ) => Promise<AccountPermissions>)
    | null = null;

  constructor(init?: Partial<Deps>) {
    Object.assign(this, init);
  }
}

// registrations is the tool table: one line per tool, the MCP twin of a
// routes_*.go file. access null means any authenticated account. It is a
// function, not Go's package variable, because the table references the
// tool modules' access values and a module-level table would read them
// before initialization under circular imports (recorded divergence).
export function registrations(): Array<{
  register: (server: McpServer, deps: Deps) => void;
  access: Access | null;
}> {
  return [
    { register: registerWhoami, access: null },
    { register: registerGetApps, access: null },
    { register: registerGetBranches, access: null },
    { register: registerGetRuntimeVersions, access: null },
    { register: registerGetChannels, access: null },
    { register: registerGetUpdates, access: null },
    { register: registerGetChannelRollouts, access: null },
    { register: registerGetUpdateRollout, access: null },
    { register: registerGetUpdatePatches, access: null },
    { register: registerGetCertificate, access: certificateAccess },
    { register: registerGetServerConfig, access: null },
    { register: registerCreateBranch, access: branchCreateAccess },
    { register: registerDeleteBranch, access: branchDeleteAccess },
    { register: registerCreateChannel, access: channelCreateAccess },
    { register: registerDeleteChannel, access: channelDeleteAccess },
    { register: registerRollback, access: publishAccess },
    { register: registerRepublish, access: publishAccess },
  ];
}

// declaredPermissions lists the permission strings the tool table gates on.
// This package is MIT and cannot import the ee catalog those strings belong
// to, so ee validates them against it at boot (see rbac.MustValidateMCPTools):
// a typo here would silently make a tool admin-only instead of failing.
export function declaredPermissions(): string[] {
  const perms: string[] = [];
  for (const registration of registrations()) {
    if (registration.access !== null && registration.access.perm !== "") {
      perms.push(registration.access.perm);
    }
  }
  return perms;
}

// configurator returns what NewMCPService needs: a function that populates
// one session's server with the tools its principal may use. Gated tools are
// simply absent from a session that may not use them anywhere; execution
// still re-checks the specific app through Deps.Authorize.
//
// Fail-closed divergences from Go, where the SDK session is built for an
// already-authenticated caller and the handlers re-check: a null principal
// registers no tools at all (Go lists the ungated ones and refuses at call
// time), and a missing or throwing CanUseSomewhere hides the gated tools
// instead of crashing the session build. The observable contract for an
// authenticated principal is unchanged.
export function configurator(deps: Deps): ConfigureServer {
  return async (ctx, principal, server) => {
    if (principal === null) {
      return;
    }
    const serviceCtx: ServiceContext = { signal: ctx, principal };
    const canUse = memoizeVisibility(deps.canUseSomewhere);
    for (const registration of registrations()) {
      if (registration.access !== null) {
        let allowed = false;
        try {
          allowed = await canUse(serviceCtx, principal, registration.access);
        } catch {
          allowed = false;
        }
        if (!allowed) {
          continue;
        }
      }
      registration.register(server, deps);
    }
  };
}

// memoizeVisibility answers each distinct access once per session build.
// Several tools share a permission, and the decision behind it reads the
// account's grants every time; the principal cannot change mid-build. A null
// decision answers false for every access: unwired means hidden.
export function memoizeVisibility(
  canUse: Deps["canUseSomewhere"],
): (
  ctx: ServiceContext,
  principal: DashboardPrincipal,
  access: Access,
) => Promise<boolean> {
  const answered = new Map<string, boolean>();
  return async (ctx, principal, access) => {
    const key = access.perm + "\x00" + access.fallback.toString();
    const known = answered.get(key);
    if (known !== undefined) {
      return known;
    }
    const allowed =
      typeof canUse === "function"
        ? await canUse(ctx, principal, access)
        : false;
    answered.set(key, allowed);
    return allowed;
  };
}

// Tool plumbing shared by every register function. Go's SDK infers the
// input/output schemas from the handler's struct types, validates the call
// arguments against the input schema, unmarshals them into the input struct,
// answers with the output struct as structured content plus its JSON as
// text, and renders a handler error as an isError result carrying the
// error's message. The wrapper below is where those SDK behaviors live for
// the tool layer: schema validation first (a malformed call never reaches a
// handler or a gate; the transport validates too, this is the second line
// for direct invocation), then the generated decoder (Go encoding/json
// semantics), then the handler, then the generated marshal pair for the
// structured content and its text twin.
//
// Error contract: a PortError from validation or the handler becomes the
// isError text, exactly as Go returns it — the handlers mask internal
// failures themselves, so the message is client-safe by construction and
// actionable refusals (protected branch, partial rollback, app not found)
// reach the caller. Anything that is not a PortError is an unexpected
// internal failure: it is logged and masked, never echoed. Returning the
// isError result instead of throwing also keeps the transport's generic
// throw-masking from flattening the Go error contract.

export type ToolHandler<In, Out> = (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: In,
) => Promise<Out>;

export function toolHandler<In, Out>(
  inputSchema: Record<string, unknown>,
  decodeInput: (bytes: Uint8Array) => In,
  marshalOutput: (output: Out) => string,
  handler: ToolHandler<In, Out>,
): McpToolHandler {
  return async (ctx, req) => {
    try {
      const args = req.params.arguments ?? {};
      validateToolArguments(inputSchema, args);
      let input: In;
      try {
        input = decodeInput(utf8Bytes(jsonEncodeAny(args)));
      } catch {
        // The schema check above already refused wrong-typed arguments with
        // the client-facing message; a decode failure here is a value the
        // schema admits but Go's decoder rejects (for example a number out
        // of int64 range). Name it as invalid arguments, never echo the
        // decoder's internals.
        throw new PortError("invalid tool arguments");
      }
      const output = await handler({ signal: ctx }, req, input);
      const text = marshalOutput(output);
      return {
        content: [{ type: "text", text }],
        structuredContent: jsonUnmarshal(utf8Bytes(text)),
      };
    } catch (err) {
      return toolErrorResult(req.params.name, err);
    }
  };
}

// noInputToolHandler is toolHandler for Go's struct{} inputs.
export function noInputToolHandler<Out>(
  inputSchema: Record<string, unknown>,
  marshalOutput: (output: Out) => string,
  handler: (ctx: ServiceContext, req: McpToolRequest) => Promise<Out>,
): McpToolHandler {
  return async (ctx, req) => {
    try {
      validateToolArguments(inputSchema, req.params.arguments ?? {});
      const output = await handler({ signal: ctx }, req);
      const text = marshalOutput(output);
      return {
        content: [{ type: "text", text }],
        structuredContent: jsonUnmarshal(utf8Bytes(text)),
      };
    } catch (err) {
      return toolErrorResult(req.params.name, err);
    }
  };
}

// toolErrorResult renders a handler/validation failure the way Go's SDK
// does: an isError result whose text is the error message. PortErrors are
// client-safe by construction (handlers mask internal failures); anything
// else is logged and masked.
function toolErrorResult(name: string, err: unknown): McpToolResult {
  if (err instanceof PortError) {
    return {
      content: [{ type: "text", text: err.message }],
      isError: true,
    };
  }
  configLogger().printf("mcp tool %s failed unexpectedly: %v", name, err);
  return {
    content: [{ type: "text", text: "tool execution failed" }],
    isError: true,
  };
}

// validateToolArguments is the SDK's input-schema validation for the schema
// shapes this package declares: a flat object of string/integer properties,
// required fields, and no additional properties. Message text and check
// order mirror the Go SDK's validator (golden-captured from
// modelcontextprotocol/go-sdk v1.7.0): additional properties first, then
// missing required, then per-property types. The one deliberate divergence:
// the SDK echoes the offending value in type errors; here a long value is
// truncated, so a caller cannot make the server reflect an unbounded string
// back through logs and clients.
export function validateToolArguments(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): void {
  const properties = (schema["properties"] ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const required = (schema["required"] ?? []) as string[];
  if (schema["additionalProperties"] === false) {
    const additional = Object.keys(args)
      .filter((name) => !(name in properties))
      .sort();
    if (additional.length > 0) {
      throw new PortError(
        `validating "arguments": validating root: unexpected additional properties ${jsonEncodeAny(additional)}`,
      );
    }
  }
  const missing = required.filter((name) => !(name in args));
  if (missing.length > 0) {
    throw new PortError(
      `validating "arguments": validating root: required: missing properties: ${jsonEncodeAny(missing)}`,
    );
  }
  for (const name of Object.keys(properties).sort()) {
    if (!(name in args)) {
      continue;
    }
    const value = args[name];
    const want = properties[name]["type"];
    const got = jsonTypeOf(value);
    if (typeof want === "string" && got !== want) {
      throw new PortError(
        `validating "arguments": validating root: validating /properties/${name}: type: ${renderArgumentValue(value)} has type "${got}", want "${want}"`,
      );
    }
  }
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "boolean":
      return "boolean";
    case "number":
      return Number.isInteger(value) ? "integer" : "number";
    default:
      return "object";
  }
}

function renderArgumentValue(value: unknown): string {
  const rendered =
    typeof value === "string" ? value : jsonEncodeAny(value ?? null);
  return rendered.length > 64 ? rendered.slice(0, 64) + "…" : rendered;
}
