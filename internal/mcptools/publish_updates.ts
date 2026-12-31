// Port of internal/mcptools/publish_updates.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import { trimSpace } from "../gostd/strings.ts";
import { formatRFC3339Nano } from "../gostd/time.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import {
  parsePlatform,
  platformAndroid,
  platformIos,
  type Platform,
  type Update,
} from "../types/types.ts";
import { displayName, numericId } from "../validation/validation.ts";
import {
  Access,
  fallbackAdminOnly,
  requireAppPermission,
  requireBranchRuntimeVersion,
  writeError,
} from "./principal.ts";
import {
  decodeRepublishInput,
  decodeRollbackInput,
  marshalPublishOutput,
} from "./publish_updates.marshal.ts";
import { toolHandler, type Deps } from "./register.ts";

// publishAccess gates both write tools below, like the route twin: rolling
// back and republishing are the same permission.
export const publishAccess = Object.freeze(new Access({
  perm: "update:publish",
  fallback: fallbackAdminOnly,
}));

export class RollbackInput {
  appId = "";
  branch = "";
  runtimeVersion = "";
  message = "";
  platform = "";

  constructor(init?: Partial<RollbackInput>) {
    Object.assign(this, init);
  }
}

// PublishedUpdate is what a publish action created. types.Update carries its
// creation time as Unix nanoseconds in a time.Duration, which serializes as an
// integer beyond the JSON-safe range and disagrees with the RFC3339 timestamps
// every read tool returns; this is the caller-facing shape.
export class PublishedUpdate {
  updateId = "";
  branch = "";
  runtimeVersion = "";
  platform = "";
  createdAt = "";

  constructor(init?: Partial<PublishedUpdate>) {
    Object.assign(this, init);
  }
}

export function publishedUpdate(
  update: Update,
  platform: Platform,
): PublishedUpdate {
  // Go: time.Unix(0, int64(update.CreatedAt)).UTC().Format(time.RFC3339) —
  // second precision, the fraction truncated by the layout. The division
  // floors, not truncates: a negative nanosecond count belongs to the
  // second before the epoch (time.Unix(0, -1) is 1969-12-31T23:59:59Z at
  // second precision), where bigint division would round it up to 0.
  const nanos = update.createdAt;
  const seconds =
    nanos >= 0n
      ? nanos / 1000000000n
      : -((-nanos + 999999999n) / 1000000000n);
  return new PublishedUpdate({
    updateId: update.updateId,
    branch: update.branch,
    runtimeVersion: update.runtimeVersion,
    platform: platform,
    createdAt: formatRFC3339Nano(seconds * 1000000000n),
  });
}

export class PublishOutput {
  updates: PublishedUpdate[] | null = null;
  publishGroup = "";

  constructor(init?: Partial<PublishOutput>) {
    Object.assign(this, init);
  }
}

export function rollbackHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: RollbackInput,
) => Promise<PublishOutput> {
  return async (ctx, req, input) => {
    // Authorization first, before any input is acted on: an unwired or
    // denying decision refuses the publish outright (principal.ts).
    const [principalCtx, principal] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      publishAccess,
    );
    if (input.branch === "" || input.runtimeVersion === "") {
      throw new PortError(
        "branch and runtimeVersion are required; find them with get_branches and get_runtime_versions",
      );
    }
    const message = trimSpace(input.message);
    if (message === "") {
      throw new PortError("message is required: say why this rollback happens");
    }
    displayName("message", message);
    await requireBranchRuntimeVersion(
      principalCtx,
      deps,
      input.appId,
      input.branch,
      input.runtimeVersion,
    );
    let platforms: Platform[] = [platformIos, platformAndroid];
    if (input.platform !== "") {
      let platform: Platform;
      try {
        platform = parsePlatform(input.platform);
      } catch {
        throw new PortError("platform must be ios or android");
      }
      platforms = [platform];
    }

    const output = new PublishOutput({ updates: [] });
    const rolledBack: string[] = [];
    for (const platform of platforms) {
      let update: Update;
      try {
        if (deps.deployments === null) {
          throw new PortError("deployments service not wired");
        }
        update = await deps.deployments.createRollback(
          principalCtx,
          input.appId,
          platform,
          "",
          input.runtimeVersion,
          input.branch,
          message,
        );
      } catch (err) {
        // A partial rollback must name what happened: the SDK drops the
        // structured output of a failing call, so the facts have to live
        // in the message. The underlying error goes to the log only,
        // like the dashboard does with the same case.
        if (rolledBack.length > 0) {
          configLogger().printf(
            "mcp rollback_branch partially failed for user %s on app %s (%s/%s): rolled back %s, then %s failed: %v",
            principal.userId,
            input.appId,
            input.branch,
            input.runtimeVersion,
            rolledBack.join(" and "),
            platform,
            err,
          );
          throw new PortError(
            "rolled back " +
              rolledBack.join(" and ") +
              " but " +
              platform +
              " failed and is still serving the update; retry with platform=" +
              platform,
          );
        }
        throw writeError(
          err,
          "roll back the branch",
          "mcp rollback_branch",
          principal,
          input.appId,
        );
      }
      rolledBack.push(platform);
      output.updates?.push(publishedUpdate(update, platform));
    }
    configLogger().printf(
      "mcp rollback_branch: user %s rolled back %s/%s of app %s",
      principal.userId,
      input.branch,
      input.runtimeVersion,
      input.appId,
    );
    return output;
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const rollbackTool: McpTool = {
  annotations: {"destructiveHint":true,"idempotentHint":false,"readOnlyHint":false,"title":"Roll back to the embedded bundle"},
  description:
    "Roll a branch and runtime version back to the bundle embedded in the app binary (appId, branch, runtimeVersion and message required). Devices stop receiving the OTA update on their next check. Refused while a progressive rollout is active. Requires the update:publish permission.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"branch":{"type":"string","description":"the branch name to roll back, as returned by get_branches"},"runtimeVersion":{"type":"string","description":"the runtime version to roll back, as returned by get_runtime_versions"},"message":{"type":"string","description":"why this rollback happens; recorded on the update and in the audit log"},"platform":{"type":"string","description":"limit the rollback to ios or android; both platforms when omitted"}},"required":["appId","branch","runtimeVersion","message"],"additionalProperties":false},
  name: "rollback_branch",
  outputSchema: {"type":"object","properties":{"updates":{"type":["null","array"],"items":{"type":"object","properties":{"updateId":{"type":"string"},"branch":{"type":"string"},"runtimeVersion":{"type":"string"},"platform":{"type":"string"},"createdAt":{"type":"string","description":"RFC3339 timestamp"}},"required":["updateId","branch","runtimeVersion","createdAt"],"additionalProperties":false},"description":"the updates this action created, one per platform it acted on"},"publishGroup":{"type":"string","description":"the new publish group, set only when republishing a group"}},"required":["updates"],"additionalProperties":false},
  title: "",
};

export function registerRollback(server: McpServer, deps: Deps): void {
  server.addTool(
    rollbackTool,
    toolHandler(
      rollbackTool.inputSchema ?? {},
      rollbackTool.outputSchema ?? {},
      decodeRollbackInput,
      marshalPublishOutput,
      rollbackHandler(deps),
    ),
  );
}

export class RepublishInput {
  appId = "";
  branch = "";
  runtimeVersion = "";
  updateId = "";
  publishGroup = "";

  constructor(init?: Partial<RepublishInput>) {
    Object.assign(this, init);
  }
}

export function republishHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: RepublishInput,
) => Promise<PublishOutput> {
  return async (ctx, req, input) => {
    const [principalCtx, principal] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      publishAccess,
    );
    if (input.branch === "" || input.runtimeVersion === "") {
      throw new PortError(
        "branch and runtimeVersion are required; find them with get_branches and get_runtime_versions",
      );
    }
    if ((input.updateId === "") === (input.publishGroup === "")) {
      throw new PortError("provide either updateId or publishGroup, not both");
    }
    await requireBranchRuntimeVersion(
      principalCtx,
      deps,
      input.appId,
      input.branch,
      input.runtimeVersion,
    );
    if (input.updateId !== "") {
      try {
        numericId("updateId", input.updateId);
      } catch (err) {
        throw new PortError(
          (err as Error).message +
            "; get_updates returns it as updateId (updateUUID is a different field)",
        );
      }
    }

    if (input.publishGroup !== "") {
      if (!isUuidParseable(input.publishGroup)) {
        throw new PortError(
          "publishGroup must be a UUID, as returned by get_updates",
        );
      }
      let result;
      try {
        if (deps.deployments === null) {
          throw new PortError("deployments service not wired");
        }
        result = await deps.deployments.republishPublishGroup(
          principalCtx,
          input.appId,
          input.branch,
          input.runtimeVersion,
          input.publishGroup,
        );
      } catch (err) {
        throw writeError(
          err,
          "republish the publish group",
          "mcp republish_update",
          principal,
          input.appId,
        );
      }
      configLogger().printf(
        "mcp republish_update: user %s republished group %s of app %s",
        principal.userId,
        input.publishGroup,
        input.appId,
      );
      const updates: PublishedUpdate[] = result.updates.map((update) =>
        publishedUpdate(update, ""),
      );
      return new PublishOutput({
        updates,
        publishGroup: result.publishGroup,
      });
    }

    let update: Update;
    try {
      if (deps.deployments === null) {
        throw new PortError("deployments service not wired");
      }
      update = await deps.deployments.republishUpdateById(
        principalCtx,
        input.appId,
        input.branch,
        input.runtimeVersion,
        input.updateId,
      );
    } catch (err) {
      throw writeError(
        err,
        "republish the update",
        "mcp republish_update",
        principal,
        input.appId,
      );
    }
    configLogger().printf(
      "mcp republish_update: user %s republished update %s of app %s",
      principal.userId,
      input.updateId,
      input.appId,
    );
    return new PublishOutput({
      updates: [publishedUpdate(update, "")],
    });
  };
}

// isUuidParseable is google/uuid.Parse acceptance: canonical hyphenated,
// braced, urn:uuid:-prefixed, or 32 raw hex digits, either case. The parsed
// value is discarded in Go too (only validity gates the call); the group id
// travels to the service exactly as supplied.
export function isUuidParseable(value: string): boolean {
  const hex = "[0-9a-fA-F]";
  const canonical = `${hex}{8}-${hex}{4}-${hex}{4}-${hex}{4}-${hex}{12}`;
  return (
    new RegExp(`^${canonical}$`).test(value) ||
    new RegExp(`^\\{${canonical}\\}$`).test(value) ||
    new RegExp(`^urn:uuid:${canonical}$`, "i").test(value) ||
    new RegExp(`^${hex}{32}$`).test(value)
  );
}

const republishTool: McpTool = {
  annotations: {"destructiveHint":false,"idempotentHint":false,"readOnlyHint":false,"title":"Republish a past update"},
  description:
    "Republish a past update, or every platform of a publish group, as the newest update of its branch and runtime version (appId, branch, runtimeVersion, and either updateId or publishGroup). Devices receive it on their next check. Refused while a progressive rollout is active. Requires the update:publish permission.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"branch":{"type":"string","description":"the branch name, as returned by get_branches"},"runtimeVersion":{"type":"string","description":"the runtime version, as returned by get_runtime_versions"},"updateId":{"type":"string","description":"republish this single update; provide either updateId or publishGroup, not both"},"publishGroup":{"type":"string","description":"republish every platform of this publish group (a UUID from get_updates); provide either updateId or publishGroup, not both"}},"required":["appId","branch","runtimeVersion"],"additionalProperties":false},
  name: "republish_update",
  outputSchema: {"type":"object","properties":{"updates":{"type":["null","array"],"items":{"type":"object","properties":{"updateId":{"type":"string"},"branch":{"type":"string"},"runtimeVersion":{"type":"string"},"platform":{"type":"string"},"createdAt":{"type":"string","description":"RFC3339 timestamp"}},"required":["updateId","branch","runtimeVersion","createdAt"],"additionalProperties":false},"description":"the updates this action created, one per platform it acted on"},"publishGroup":{"type":"string","description":"the new publish group, set only when republishing a group"}},"required":["updates"],"additionalProperties":false},
  title: "",
};

export function registerRepublish(server: McpServer, deps: Deps): void {
  server.addTool(
    republishTool,
    toolHandler(
      republishTool.inputSchema ?? {},
      republishTool.outputSchema ?? {},
      decodeRepublishInput,
      marshalPublishOutput,
      republishHandler(deps),
    ),
  );
}
