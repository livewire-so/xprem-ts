// Port of internal/mcptools/get_update_rollout.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) and
// internal/services/rollout_service.ts (services shard) are not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until they land.

import { configLogger } from "../../config/config.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import { errRolloutsRequireControlPlane } from "../services/rollout_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import type { RolloutUpdate } from "../types/types.ts";
import {
  decodeGetUpdateRolloutInput,
  marshalGetUpdateRolloutOutput,
} from "./get_update_rollout.marshal.ts";
import { principalFromRequest, requireAppVisible } from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

export class GetUpdateRolloutInput {
  appId = "";
  branch = "";
  runtimeVersion = "";

  constructor(init?: Partial<GetUpdateRolloutInput>) {
    Object.assign(this, init);
  }
}

export class GetUpdateRolloutOutput {
  active = false;
  updates: RolloutUpdate[] | null = null;

  constructor(init?: Partial<GetUpdateRolloutOutput>) {
    Object.assign(this, init);
  }
}

export function getUpdateRolloutHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetUpdateRolloutInput,
) => Promise<GetUpdateRolloutOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);
    if (input.branch === "" || input.runtimeVersion === "") {
      throw new PortError(
        "branch and runtimeVersion are required; find them with get_branches and get_runtime_versions",
      );
    }
    let updates: RolloutUpdate[] | null;
    try {
      if (deps.updateRollouts === null) {
        throw new PortError("update rollouts service not wired");
      }
      updates = await deps.updateRollouts.getUpdateRollout(
        ctx,
        input.appId,
        input.branch,
        input.runtimeVersion,
      );
    } catch (err) {
      if (errorsIs(err, errRolloutsRequireControlPlane)) {
        throw new PortError(
          "rollouts require the control plane; this deployment runs in stateless mode",
        );
      }
      configLogger().printf(
        "mcp get_update_rollout failed for app %s branch %s: %v",
        input.appId,
        input.branch,
        err,
      );
      throw new PortError("could not read the update rollout, try again later");
    }
    if (updates === null) {
      updates = [];
    }
    return new GetUpdateRolloutOutput({
      active: updates.length > 0,
      updates,
    });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getUpdateRolloutTool: McpTool = {
  name: "get_update_rollout",
  title: "",
  description:
    "The progressive rollout state of the latest update on one branch and runtime version (appId, branch and runtimeVersion required): the rolled-out percentage per platform, or active=false when no rollout is in progress.",
    inputSchema: {"additionalProperties":false,"properties":{"appId":{"description":"the app id, as returned by get_apps","type":"string"},"branch":{"description":"the branch name, as returned by get_branches","type":"string"},"runtimeVersion":{"description":"the runtime version, as returned by get_runtime_versions","type":"string"}},"required":["appId","branch","runtimeVersion"],"type":"object"},
  outputSchema: {"additionalProperties":false,"properties":{"active":{"description":"false when no progressive rollout is in progress on this branch and runtime version","type":"boolean"},"updates":{"description":"the rolled-out percentage per platform for the latest update","items":{"additionalProperties":false,"properties":{"controlUpdateId":{"type":["null","string"]},"createdAt":{"type":"string"},"percentage":{"type":"integer"},"platform":{"type":"string"},"updateId":{"type":"string"}},"required":["updateId","platform","percentage","createdAt"],"type":"object"},"type":["null","array"]}},"required":["active","updates"],"type":"object"},
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"Update rollout state"},
};

export function registerGetUpdateRollout(server: McpServer, deps: Deps): void {
  server.addTool(
    getUpdateRolloutTool,
    toolHandler(
      getUpdateRolloutTool.inputSchema ?? {},
      decodeGetUpdateRolloutInput,
      marshalGetUpdateRolloutOutput,
      getUpdateRolloutHandler(deps),
    ),
  );
}
