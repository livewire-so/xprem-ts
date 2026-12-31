// Port of internal/mcptools/get_update_patches.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) and
// internal/services/bsdiff_service.ts (services shard) are not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until they land.

import { configLogger } from "../../config/config.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import { errBundleDiffingUnavailable } from "../services/bsdiff_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError, errorsAs, errorsIs } from "../types/errors.ts";
import type { BundlePatch } from "../types/types.ts";
import { ValidationError } from "../validation/validation.ts";
import {
  decodeGetUpdatePatchesInput,
  marshalGetUpdatePatchesOutput,
} from "./get_update_patches.marshal.ts";
import { principalFromRequest, requireAppVisible } from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

export class GetUpdatePatchesInput {
  appId = "";
  branch = "";
  updateId = "";

  constructor(init?: Partial<GetUpdatePatchesInput>) {
    Object.assign(this, init);
  }
}

export class GetUpdatePatchesOutput {
  patches: BundlePatch[] | null = null;

  constructor(init?: Partial<GetUpdatePatchesOutput>) {
    Object.assign(this, init);
  }
}

export function getUpdatePatchesHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetUpdatePatchesInput,
) => Promise<GetUpdatePatchesOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);
    if (input.branch === "" || input.updateId === "") {
      throw new PortError(
        "branch and updateId are required; find them with get_branches and get_updates",
      );
    }
    let patches: BundlePatch[];
    try {
      if (deps.bundlePatches === null) {
        throw new PortError("bundle patches service not wired");
      }
      patches = await deps.bundlePatches.listPatches(
        ctx,
        input.appId,
        input.branch,
        input.updateId,
      );
    } catch (err) {
      if (errorsIs(err, errBundleDiffingUnavailable)) {
        throw new PortError(
          "bundle diffing is disabled on this server (BUNDLE_DIFFING) or needs the control plane",
        );
      }
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        throw valErr;
      }
      configLogger().printf(
        "mcp get_update_patches failed for app %s update %s: %v",
        input.appId,
        input.updateId,
        err,
      );
      throw new PortError("could not read the bundle patches, try again later");
    }
    return new GetUpdatePatchesOutput({ patches });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getUpdatePatchesTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"Update bundle patches"},
  description:
    "The bsdiff bundle patches planned toward one update (appId, branch and updateId required): per earlier update of the same platform, whether a patch was stored, skipped, failed or is still computing, and how much smaller than the full bundle download it is. Only when bundle diffing is enabled on the server.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"branch":{"type":"string","description":"the branch name, as returned by get_branches"},"updateId":{"type":"string","description":"the update id, as returned by get_updates"}},"required":["appId","branch","updateId"],"additionalProperties":false},
  name: "get_update_patches",
  outputSchema: {"type":"object","properties":{"patches":{"type":["null","array"],"items":{"type":"object","properties":{"targetUpdateId":{"type":"string"},"targetUpdateUUID":{"type":"string"},"sourceUpdateId":{"type":"string"},"sourceUpdateUUID":{"type":"string"},"sourceCommitHash":{"type":"string"},"sourceMessage":{"type":"string"},"sourceCreatedAt":{"type":"string"},"status":{"type":"string"},"reason":{"type":"string"},"patchSize":{"type":["null","integer"]},"fullDownloadSize":{"type":["null","integer"]},"attempts":{"type":"integer"},"updatedAt":{"type":"string"}},"required":["targetUpdateId","targetUpdateUUID","sourceUpdateId","sourceUpdateUUID","sourceCommitHash","sourceCreatedAt","status","attempts","updatedAt"],"additionalProperties":false},"description":"one row per earlier update a bsdiff patch toward this update was planned from: its status (pending, running, stored, skipped, failed, cancelled), the reason when no patch was stored, and the patch size against the full download size"}},"required":["patches"],"additionalProperties":false},
  title: "",
};

export function registerGetUpdatePatches(server: McpServer, deps: Deps): void {
  server.addTool(
    getUpdatePatchesTool,
    toolHandler(
      getUpdatePatchesTool.inputSchema ?? {},
      getUpdatePatchesTool.outputSchema ?? {},
      decodeGetUpdatePatchesInput,
      marshalGetUpdatePatchesOutput,
      getUpdatePatchesHandler(deps),
    ),
  );
}
