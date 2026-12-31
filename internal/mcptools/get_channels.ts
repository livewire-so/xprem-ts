// Port of internal/mcptools/get_channels.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import { equalFold } from "../gostd/strings.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { ChannelRollout, type ChannelMapping } from "../types/types.ts";
import {
  decodeGetChannelsInput,
  marshalGetChannelRolloutsOutput,
  marshalGetChannelsOutput,
} from "./get_channels.marshal.ts";
import { principalFromRequest, requireAppVisible } from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

export class GetChannelsInput {
  appId = "";
  name = "";
  id = "";

  constructor(init?: Partial<GetChannelsInput>) {
    Object.assign(this, init);
  }
}

// matchesChannel applies the optional name/id narrowing.
export function matchesChannel(
  channel: ChannelMapping,
  name: string,
  id: string,
): boolean {
  if (name !== "" && !equalFold(channel.releaseChannelName, name)) {
    return false;
  }
  if (id !== "" && channel.releaseChannelId !== id) {
    return false;
  }
  return true;
}

export class GetChannelsOutput {
  channels: ChannelMapping[] | null = null;

  constructor(init?: Partial<GetChannelsOutput>) {
    Object.assign(this, init);
  }
}

export function getChannelsHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetChannelsInput,
) => Promise<GetChannelsOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);
    let channels: ChannelMapping[];
    try {
      if (deps.channels === null) {
        throw new PortError("channels service not wired");
      }
      channels = await deps.channels.getChannels(ctx, input.appId);
    } catch (err) {
      configLogger().printf(
        "mcp get_channels failed for app %s: %v",
        input.appId,
        err,
      );
      throw new PortError("could not list the channels, try again later");
    }
    const output = new GetChannelsOutput({ channels: [] });
    for (const channel of channels) {
      if (!matchesChannel(channel, input.name, input.id)) {
        continue;
      }
      output.channels?.push(channel);
    }
    return output;
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getChannelsTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"List channels"},
  description:
    "The release channels of an app (appId required, from get_apps), with their linked branch, current updates, and the active progressive rollout if any. Pass name or id to fetch a single channel.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"name":{"type":"string","description":"exact channel name, to fetch a single channel"},"id":{"type":"string","description":"exact channel id, to fetch a single channel"}},"required":["appId"],"additionalProperties":false},
  name: "get_channels",
  outputSchema: {"type":"object","properties":{"channels":{"type":["null","array"],"items":{"type":"object","properties":{"releaseChannelName":{"type":"string"},"releaseChannelId":{"type":"string"},"branchName":{"type":["null","string"]},"branchId":{"type":["null","string"]},"createdAt":{"type":["null","string"]},"branchCurrentUpdate":{"type":["null","object"],"properties":{"runtimeVersion":{"type":"string"},"commitHash":{"type":"string"},"createdAt":{"type":"string"},"rolloutPercentage":{"type":["null","integer"]}},"required":["runtimeVersion","commitHash","createdAt"],"additionalProperties":false},"rolloutBranchCurrentUpdate":{"type":["null","object"],"properties":{"runtimeVersion":{"type":"string"},"commitHash":{"type":"string"},"createdAt":{"type":"string"},"rolloutPercentage":{"type":["null","integer"]}},"required":["runtimeVersion","commitHash","createdAt"],"additionalProperties":false},"rollout":{"type":["null","object"],"properties":{"id":{"type":"string"},"channelName":{"type":"string"},"defaultBranchName":{"type":"string"},"rolloutBranchName":{"type":"string"},"percentage":{"type":"integer"},"createdAt":{"type":"string"},"updatedAt":{"type":"string"}},"required":["id","channelName","defaultBranchName","rolloutBranchName","percentage","createdAt","updatedAt"],"additionalProperties":false},"branchSurfing":{"type":["null","object"],"properties":{"enabled":{"type":"boolean"},"pattern":{"type":"string"}},"required":["enabled","pattern"],"additionalProperties":false}},"required":["releaseChannelName","releaseChannelId","branchName","branchId","createdAt"],"additionalProperties":false}}},"required":["channels"],"additionalProperties":false},
  title: "",
};

export function registerGetChannels(server: McpServer, deps: Deps): void {
  server.addTool(
    getChannelsTool,
    toolHandler(
      getChannelsTool.inputSchema ?? {},
      getChannelsTool.outputSchema ?? {},
      decodeGetChannelsInput,
      marshalGetChannelsOutput,
      getChannelsHandler(deps),
    ),
  );
}

export class ChannelRolloutOutput {
  channelName = "";
  rollout: ChannelRollout = new ChannelRollout();

  constructor(init?: Partial<ChannelRolloutOutput>) {
    Object.assign(this, init);
  }
}

export class GetChannelRolloutsOutput {
  rollouts: ChannelRolloutOutput[] | null = null;

  constructor(init?: Partial<GetChannelRolloutsOutput>) {
    Object.assign(this, init);
  }
}

export function getChannelRolloutsHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetChannelsInput,
) => Promise<GetChannelRolloutsOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);
    let channels: ChannelMapping[];
    try {
      if (deps.channels === null) {
        throw new PortError("channels service not wired");
      }
      channels = await deps.channels.getChannels(ctx, input.appId);
    } catch (err) {
      configLogger().printf(
        "mcp get_channel_rollouts failed for app %s: %v",
        input.appId,
        err,
      );
      throw new PortError(
        "could not list the channel rollouts, try again later",
      );
    }
    const output = new GetChannelRolloutsOutput({ rollouts: [] });
    for (const channel of channels) {
      if (channel.rollout === null) {
        continue;
      }
      if (!matchesChannel(channel, input.name, input.id)) {
        continue;
      }
      output.rollouts?.push(
        new ChannelRolloutOutput({
          channelName: channel.releaseChannelName,
          rollout: channel.rollout,
        }),
      );
    }
    return output;
  };
}

const getChannelRolloutsTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"Channel rollouts"},
  description:
    "The active progressive rollouts between branches on the channels of an app (appId required). An empty list means no channel rollout is in progress. Pass name or id to check a single channel.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"name":{"type":"string","description":"exact channel name, to fetch a single channel"},"id":{"type":"string","description":"exact channel id, to fetch a single channel"}},"required":["appId"],"additionalProperties":false},
  name: "get_channel_rollouts",
  outputSchema: {"type":"object","properties":{"rollouts":{"type":["null","array"],"items":{"type":"object","properties":{"channelName":{"type":"string"},"rollout":{"type":"object","properties":{"id":{"type":"string"},"channelName":{"type":"string"},"defaultBranchName":{"type":"string"},"rolloutBranchName":{"type":"string"},"percentage":{"type":"integer"},"createdAt":{"type":"string"},"updatedAt":{"type":"string"}},"required":["id","channelName","defaultBranchName","rolloutBranchName","percentage","createdAt","updatedAt"],"additionalProperties":false}},"required":["channelName","rollout"],"additionalProperties":false}}},"required":["rollouts"],"additionalProperties":false},
  title: "",
};

export function registerGetChannelRollouts(
  server: McpServer,
  deps: Deps,
): void {
  server.addTool(
    getChannelRolloutsTool,
    toolHandler(
      getChannelRolloutsTool.inputSchema ?? {},
      getChannelRolloutsTool.outputSchema ?? {},
      decodeGetChannelsInput,
      marshalGetChannelRolloutsOutput,
      getChannelRolloutsHandler(deps),
    ),
  );
}
