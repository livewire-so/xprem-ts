// Port of internal/mcptools/manage_channels.go.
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
  decodeCreateChannelInput,
  decodeDeleteChannelInput,
  marshalCreateChannelOutput,
  marshalDeleteChannelOutput,
} from "./manage_channels.marshal.ts";
import {
  Access,
  fallbackAdminOnly,
  requireAppPermission,
  writeError,
} from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

export const channelCreateAccess = Object.freeze(new Access({
  perm: "channel:create",
  fallback: fallbackAdminOnly,
}));
export const channelDeleteAccess = Object.freeze(new Access({
  perm: "channel:delete",
  fallback: fallbackAdminOnly,
}));

export class CreateChannelInput {
  appId = "";
  channel = "";
  branch = "";

  constructor(init?: Partial<CreateChannelInput>) {
    Object.assign(this, init);
  }
}

export class CreateChannelOutput {
  channelId = "";
  channel = "";
  branch = "";

  constructor(init?: Partial<CreateChannelOutput>) {
    Object.assign(this, init);
  }
}

export function createChannelHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: CreateChannelInput,
) => Promise<CreateChannelOutput> {
  return async (ctx, req, input) => {
    const [principalCtx, principal] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      channelCreateAccess,
    );
    if (input.channel === "") {
      throw new PortError("channel is required");
    }
    let branchName: string | null = null;
    if (input.branch !== "") {
      branchName = input.branch;
    }
    let channelId: bigint;
    try {
      if (deps.channelWriter === null) {
        throw new PortError("channel writer not wired");
      }
      channelId = await deps.channelWriter.createChannel(
        principalCtx,
        input.appId,
        branchName,
        input.channel,
      );
    } catch (err) {
      throw writeError(
        err,
        "create the channel",
        "mcp create_channel",
        principal,
        input.appId,
      );
    }
    // Ids travel as strings: an int64 as a JSON number corrupts past 2^53.
    return new CreateChannelOutput({
      channelId: formatInt(channelId, 10),
      channel: input.channel,
      branch: input.branch,
    });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const createChannelTool: McpTool = {
  annotations: {"destructiveHint":false,"idempotentHint":false,"readOnlyHint":false,"title":"Create channel"},
  description:
    "Create a release channel on an app (appId and channel required), optionally pointing it at a branch. Requires the channel:create permission.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"channel":{"type":"string","description":"the release channel name to create"},"branch":{"type":"string","description":"optional branch name to point the channel at, as returned by get_branches; the channel is created unmapped when omitted"}},"required":["appId","channel"],"additionalProperties":false},
  name: "create_channel",
  outputSchema: {"type":"object","properties":{"channelId":{"type":"string"},"channel":{"type":"string"},"branch":{"type":"string"}},"required":["channelId","channel"],"additionalProperties":false},
  title: "",
};

export function registerCreateChannel(server: McpServer, deps: Deps): void {
  server.addTool(
    createChannelTool,
    toolHandler(
      createChannelTool.inputSchema ?? {},
      createChannelTool.outputSchema ?? {},
      decodeCreateChannelInput,
      marshalCreateChannelOutput,
      createChannelHandler(deps),
    ),
  );
}

export class DeleteChannelInput {
  appId = "";
  channel = "";

  constructor(init?: Partial<DeleteChannelInput>) {
    Object.assign(this, init);
  }
}

export class DeleteChannelOutput {
  deleted = false;
  channel = "";

  constructor(init?: Partial<DeleteChannelOutput>) {
    Object.assign(this, init);
  }
}

export function deleteChannelHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: DeleteChannelInput,
) => Promise<DeleteChannelOutput> {
  return async (ctx, req, input) => {
    const [principalCtx, principal] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      channelDeleteAccess,
    );
    if (input.channel === "") {
      throw new PortError(
        "channel is required; list the channels with get_channels",
      );
    }
    try {
      if (deps.channelWriter === null) {
        throw new PortError("channel writer not wired");
      }
      await deps.channelWriter.deleteChannel(
        principalCtx,
        input.channel,
        input.appId,
      );
    } catch (err) {
      throw writeError(
        err,
        "delete the channel",
        "mcp delete_channel",
        principal,
        input.appId,
      );
    }
    configLogger().printf(
      "mcp delete_channel: user %s deleted channel %s of app %s",
      principal.userId,
      input.channel,
      input.appId,
    );
    return new DeleteChannelOutput({ deleted: true, channel: input.channel });
  };
}

const deleteChannelTool: McpTool = {
  annotations: {"destructiveHint":true,"idempotentHint":false,"readOnlyHint":false,"title":"Delete channel"},
  description:
    "Delete a release channel of an app (appId and channel required). Devices still pointing at this channel stop receiving updates. Requires the channel:delete permission.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"channel":{"type":"string","description":"the release channel name to delete, as returned by get_channels"}},"required":["appId","channel"],"additionalProperties":false},
  name: "delete_channel",
  outputSchema: {"type":"object","properties":{"deleted":{"type":"boolean"},"channel":{"type":"string"}},"required":["deleted","channel"],"additionalProperties":false},
  title: "",
};

export function registerDeleteChannel(server: McpServer, deps: Deps): void {
  server.addTool(
    deleteChannelTool,
    toolHandler(
      deleteChannelTool.inputSchema ?? {},
      deleteChannelTool.outputSchema ?? {},
      decodeDeleteChannelInput,
      marshalDeleteChannelOutput,
      deleteChannelHandler(deps),
    ),
  );
}
