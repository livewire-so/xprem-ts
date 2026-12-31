// Port of internal/mcptools/get_branches.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import { equalFold } from "../gostd/strings.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import type {
  BranchMapping,
  RuntimeVersionWithStats,
} from "../types/types.ts";
import {
  decodeGetBranchesInput,
  decodeGetRuntimeVersionsInput,
  marshalGetBranchesOutput,
  marshalGetRuntimeVersionsOutput,
} from "./get_branches.marshal.ts";
import { principalFromRequest, requireAppVisible } from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

export class GetBranchesInput {
  appId = "";
  name = "";

  constructor(init?: Partial<GetBranchesInput>) {
    Object.assign(this, init);
  }
}

// matchesBranch applies the optional name narrowing.
export function matchesBranch(branch: BranchMapping, name: string): boolean {
  if (name !== "" && !equalFold(branch.branchName, name)) {
    return false;
  }
  return true;
}

export class GetBranchesOutput {
  branches: BranchMapping[] | null = null;

  constructor(init?: Partial<GetBranchesOutput>) {
    Object.assign(this, init);
  }
}

export function getBranchesHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetBranchesInput,
) => Promise<GetBranchesOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);
    let branches: BranchMapping[];
    try {
      if (deps.branches === null) {
        throw new PortError("branches service not wired");
      }
      branches = await deps.branches.getBranches(ctx, input.appId);
    } catch (err) {
      configLogger().printf(
        "mcp get_branches failed for app %s: %v",
        input.appId,
        err,
      );
      throw new PortError("could not list the branches, try again later");
    }
    const output = new GetBranchesOutput({ branches: [] });
    for (const branch of branches) {
      if (!matchesBranch(branch, input.name)) {
        continue;
      }
      output.branches?.push(branch);
    }
    return output;
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getBranchesTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"List branches"},
  description:
    "The branches of an app (appId required, from get_apps), with their release channel, protection flag and current update. Pass name to fetch a single branch.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"name":{"type":"string","description":"exact branch name, to fetch a single branch"}},"required":["appId"],"additionalProperties":false},
  name: "get_branches",
  outputSchema: {"type":"object","properties":{"branches":{"type":["null","array"],"items":{"type":"object","properties":{"branchName":{"type":"string"},"branchId":{"type":["null","string"]},"releaseChannel":{"type":["null","string"]},"createdAt":{"type":["null","string"]},"protected":{"type":"boolean"},"currentUpdate":{"type":["null","object"],"properties":{"runtimeVersion":{"type":"string"},"commitHash":{"type":"string"},"createdAt":{"type":"string"},"rolloutPercentage":{"type":["null","integer"]}},"required":["runtimeVersion","commitHash","createdAt"],"additionalProperties":false}},"required":["branchName","branchId","releaseChannel","createdAt","protected"],"additionalProperties":false}}},"required":["branches"],"additionalProperties":false},
  title: "",
};

export function registerGetBranches(server: McpServer, deps: Deps): void {
  server.addTool(
    getBranchesTool,
    toolHandler(
      getBranchesTool.inputSchema ?? {},
      getBranchesTool.outputSchema ?? {},
      decodeGetBranchesInput,
      marshalGetBranchesOutput,
      getBranchesHandler(deps),
    ),
  );
}

export class GetRuntimeVersionsInput {
  appId = "";
  branch = "";

  constructor(init?: Partial<GetRuntimeVersionsInput>) {
    Object.assign(this, init);
  }
}

export class GetRuntimeVersionsOutput {
  runtimeVersions: RuntimeVersionWithStats[] | null = null;

  constructor(init?: Partial<GetRuntimeVersionsOutput>) {
    Object.assign(this, init);
  }
}

export function getRuntimeVersionsHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetRuntimeVersionsInput,
) => Promise<GetRuntimeVersionsOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);
    if (input.branch === "") {
      throw new PortError(
        "branch is required; list the branches with get_branches",
      );
    }
    let versions: RuntimeVersionWithStats[];
    try {
      if (deps.branches === null) {
        throw new PortError("branches service not wired");
      }
      versions = await deps.branches.getRuntimeVersionsWithUpdateStats(
        ctx,
        input.appId,
        input.branch,
      );
    } catch (err) {
      configLogger().printf(
        "mcp get_runtime_versions failed for app %s branch %s: %v",
        input.appId,
        input.branch,
        err,
      );
      throw new PortError(
        "could not list the runtime versions, try again later",
      );
    }
    return new GetRuntimeVersionsOutput({ runtimeVersions: versions });
  };
}

const getRuntimeVersionsTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"List runtime versions"},
  description:
    "The runtime versions published on a branch (appId and branch name required, from get_branches), with update counts, last publication date and active rollout state.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"branch":{"type":"string","description":"the branch name, as returned by get_branches"}},"required":["appId","branch"],"additionalProperties":false},
  name: "get_runtime_versions",
  outputSchema: {"type":"object","properties":{"runtimeVersions":{"type":["null","array"],"items":{"type":"object","properties":{"runtimeVersion":{"type":"string"},"lastUpdatedAt":{"type":"string"},"createdAt":{"type":"string"},"numberOfUpdates":{"type":"integer"},"activeRollout":{"type":"boolean"},"rolloutPercentage":{"type":["null","integer"]}},"required":["runtimeVersion","lastUpdatedAt","createdAt","numberOfUpdates"],"additionalProperties":false}}},"required":["runtimeVersions"],"additionalProperties":false},
  title: "",
};

export function registerGetRuntimeVersions(
  server: McpServer,
  deps: Deps,
): void {
  server.addTool(
    getRuntimeVersionsTool,
    toolHandler(
      getRuntimeVersionsTool.inputSchema ?? {},
      getRuntimeVersionsTool.outputSchema ?? {},
      decodeGetRuntimeVersionsInput,
      marshalGetRuntimeVersionsOutput,
      getRuntimeVersionsHandler(deps),
    ),
  );
}
