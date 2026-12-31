// Port of internal/mcptools/manage_branches.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import { formatInt } from "../gostd/strconv.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import {
  decodeCreateBranchInput,
  decodeDeleteBranchInput,
  marshalCreateBranchOutput,
  marshalDeleteBranchOutput,
} from "./manage_branches.marshal.ts";
import {
  Access,
  fallbackAdminOnly,
  requireAppPermission,
  writeError,
} from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

export const branchCreateAccess = new Access({
  perm: "branch:create",
  fallback: fallbackAdminOnly,
});
export const branchDeleteAccess = new Access({
  perm: "branch:delete",
  fallback: fallbackAdminOnly,
});

export class CreateBranchInput {
  appId = "";
  branch = "";

  constructor(init?: Partial<CreateBranchInput>) {
    Object.assign(this, init);
  }
}

export class CreateBranchOutput {
  branchId = "";
  branch = "";

  constructor(init?: Partial<CreateBranchOutput>) {
    Object.assign(this, init);
  }
}

export function createBranchHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: CreateBranchInput,
) => Promise<CreateBranchOutput> {
  return async (ctx, req, input) => {
    const [principalCtx, principal] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      branchCreateAccess,
    );
    if (input.branch === "") {
      throw new PortError("branch is required");
    }
    let branchId: bigint;
    try {
      if (deps.branchWriter === null) {
        throw new PortError("branch writer not wired");
      }
      branchId = await deps.branchWriter.createBranch(
        principalCtx,
        input.appId,
        input.branch,
      );
    } catch (err) {
      throw writeError(
        err,
        "create the branch",
        "mcp create_branch",
        principal,
        input.appId,
      );
    }
    // Ids travel as strings: an int64 as a JSON number corrupts past 2^53.
    return new CreateBranchOutput({
      branchId: formatInt(branchId, 10),
      branch: input.branch,
    });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const createBranchTool: McpTool = {
  name: "create_branch",
  title: "",
  description:
    "Create a branch on an app (appId and branch required). Requires the branch:create permission.",
    inputSchema: {"additionalProperties":false,"properties":{"appId":{"description":"the app id, as returned by get_apps","type":"string"},"branch":{"description":"the branch name to create","type":"string"}},"required":["appId","branch"],"type":"object"},
  outputSchema: {"additionalProperties":false,"properties":{"branch":{"type":"string"},"branchId":{"type":"string"}},"required":["branchId","branch"],"type":"object"},
  annotations: {"destructiveHint":false,"idempotentHint":false,"readOnlyHint":false,"title":"Create branch"},
};

export function registerCreateBranch(server: McpServer, deps: Deps): void {
  server.addTool(
    createBranchTool,
    toolHandler(
      createBranchTool.inputSchema ?? {},
      decodeCreateBranchInput,
      marshalCreateBranchOutput,
      createBranchHandler(deps),
    ),
  );
}

export class DeleteBranchInput {
  appId = "";
  branch = "";

  constructor(init?: Partial<DeleteBranchInput>) {
    Object.assign(this, init);
  }
}

export class DeleteBranchOutput {
  deleted = false;
  branch = "";

  constructor(init?: Partial<DeleteBranchOutput>) {
    Object.assign(this, init);
  }
}

export function deleteBranchHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: DeleteBranchInput,
) => Promise<DeleteBranchOutput> {
  return async (ctx, req, input) => {
    const [principalCtx, principal] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      branchDeleteAccess,
    );
    if (input.branch === "") {
      throw new PortError(
        "branch is required; list the branches with get_branches",
      );
    }
    // Protection, active channels and active rollouts are all refused by
    // the service and the repository; their messages name what to unblock.
    try {
      if (deps.branchWriter === null) {
        throw new PortError("branch writer not wired");
      }
      await deps.branchWriter.deleteBranch(
        principalCtx,
        input.branch,
        input.appId,
      );
    } catch (err) {
      throw writeError(
        err,
        "delete the branch",
        "mcp delete_branch",
        principal,
        input.appId,
      );
    }
    configLogger().printf(
      "mcp delete_branch: user %s deleted branch %s of app %s",
      principal.userId,
      input.branch,
      input.appId,
    );
    return new DeleteBranchOutput({ deleted: true, branch: input.branch });
  };
}

const deleteBranchTool: McpTool = {
  name: "delete_branch",
  title: "",
  description:
    "Delete a branch of an app (appId and branch required), along with the update files it holds. Refused when the branch is protected, mapped to a channel, or serving an active rollout. Requires the branch:delete permission.",
    inputSchema: {"additionalProperties":false,"properties":{"appId":{"description":"the app id, as returned by get_apps","type":"string"},"branch":{"description":"the branch name to delete, as returned by get_branches","type":"string"}},"required":["appId","branch"],"type":"object"},
  outputSchema: {"additionalProperties":false,"properties":{"branch":{"type":"string"},"deleted":{"type":"boolean"}},"required":["deleted","branch"],"type":"object"},
  annotations: {"destructiveHint":true,"idempotentHint":false,"readOnlyHint":false,"title":"Delete branch"},
};

export function registerDeleteBranch(server: McpServer, deps: Deps): void {
  server.addTool(
    deleteBranchTool,
    toolHandler(
      deleteBranchTool.inputSchema ?? {},
      decodeDeleteBranchInput,
      marshalDeleteBranchOutput,
      deleteBranchHandler(deps),
    ),
  );
}

