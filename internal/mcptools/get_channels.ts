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
  name: "get_channels",
  title: "",
  description:
    "The release channels of an app (appId required, from get_apps), with their linked branch, current updates, and the active progressive rollout if any. Pass name or id to fetch a single channel.",
    inputSchema: {"additionalProperties":false,"properties":{"appId":{"description":"the app id, as returned by get_apps","type":"string"},"id":{"description":"exact channel id, to fetch a single channel","type":"string"},"name":{"description":"exact channel name, to fetch a single channel","type":"string"}},"required":["appId"],"type":"object"},
  outputSchema: {"additionalProperties":false,"properties":{"channels":{"items":{"additionalProperties":false,"properties":{"branchCurrentUpdate":{"additionalProperties":false,"properties":{"commitHash":{"type":"string"},"createdAt":{"type":"string"},"rolloutPercentage":{"type":["null","integer"]},"runtimeVersion":{"type":"string"}},"required":["runtimeVersion","commitHash","createdAt"],"type":["null","object"]},"branchId":{"type":["null","string"]},"branchName":{"type":["null","string"]},"branchSurfing":{"additionalProperties":false,"properties":{"enabled":{"type":"boolean"},"pattern":{"type":"string"}},"required":["enabled","pattern"],"type":["null","object"]},"createdAt":{"type":["null","string"]},"releaseChannelId":{"type":"string"},"releaseChannelName":{"type":"string"},"rollout":{"additionalProperties":false,"properties":{"channelName":{"type":"string"},"createdAt":{"type":"string"},"defaultBranchName":{"type":"string"},"id":{"type":"string"},"percentage":{"type":"integer"},"rolloutBranchName":{"type":"string"},"updatedAt":{"type":"string"}},"required":["id","channelName","defaultBranchName","rolloutBranchName","percentage","createdAt","updatedAt"],"type":["null","object"]},"rolloutBranchCurrentUpdate":{"additionalProperties":false,"properties":{"commitHash":{"type":"string"},"createdAt":{"type":"string"},"rolloutPercentage":{"type":["null","integer"]},"runtimeVersion":{"type":"string"}},"required":["runtimeVersion","commitHash","createdAt"],"type":["null","object"]}},"required":["releaseChannelName","releaseChannelId","branchName","branchId","createdAt"],"type":"object"},"type":["null","array"]}},"required":["channels"],"type":"object"},
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"List channels"},
};

export function registerGetChannels(server: McpServer, deps: Deps): void {
  server.addTool(
    getChannelsTool,
    toolHandler(
      getChannelsTool.inputSchema ?? {},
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
  name: "get_channel_rollouts",
  title: "",
  description:
    "The active progressive rollouts between branches on the channels of an app (appId required). An empty list means no channel rollout is in progress. Pass name or id to check a single channel.",
    inputSchema: {"additionalProperties":false,"properties":{"appId":{"description":"the app id, as returned by get_apps","type":"string"},"id":{"description":"exact channel id, to fetch a single channel","type":"string"},"name":{"description":"exact channel name, to fetch a single channel","type":"string"}},"required":["appId"],"type":"object"},
  outputSchema: {"additionalProperties":false,"properties":{"rollouts":{"items":{"additionalProperties":false,"properties":{"channelName":{"type":"string"},"rollout":{"additionalProperties":false,"properties":{"channelName":{"type":"string"},"createdAt":{"type":"string"},"defaultBranchName":{"type":"string"},"id":{"type":"string"},"percentage":{"type":"integer"},"rolloutBranchName":{"type":"string"},"updatedAt":{"type":"string"}},"required":["id","channelName","defaultBranchName","rolloutBranchName","percentage","createdAt","updatedAt"],"type":"object"}},"required":["channelName","rollout"],"type":"object"},"type":["null","array"]}},"required":["rollouts"],"type":"object"},
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"Channel rollouts"},
};

export function registerGetChannelRollouts(
  server: McpServer,
  deps: Deps,
): void {
  server.addTool(
    getChannelRolloutsTool,
    toolHandler(
      getChannelRolloutsTool.inputSchema ?? {},
      decodeGetChannelsInput,
      marshalGetChannelRolloutsOutput,
      getChannelRolloutsHandler(deps),
    ),
  );
}
