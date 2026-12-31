// Port of internal/mcptools/get_updates.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import { parseRFC3339Nano } from "../gostd/time.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import {
  UpdateFeedQuery,
  parsePlatform,
  type Platform,
  type UpdateFeedItem,
} from "../types/types.ts";
import {
  decodeUpdateFeedCursor,
  encodeUpdateFeedCursor,
} from "../types/update_feed_cursor.ts";
import {
  decodeGetUpdatesInput,
  marshalGetUpdatesOutput,
} from "./get_updates.marshal.ts";
import { principalFromRequest, requireAppVisible } from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

const defaultUpdatesLimit = 20n;
const maxUpdatesLimit = 50n;

export class GetUpdatesInput {
  appId = "";
  branch = "";
  runtimeVersion = "";
  platform = "";
  updateUUID = "";
  publishGroup = "";
  commitHash = "";
  from = "";
  to = "";
  limit: bigint = 0n;
  cursor = "";

  constructor(init?: Partial<GetUpdatesInput>) {
    Object.assign(this, init);
  }
}

export class GetUpdatesOutput {
  updates: UpdateFeedItem[] | null = null;
  // NextCursor is set when more updates exist past this page.
  nextCursor = "";

  constructor(init?: Partial<GetUpdatesOutput>) {
    Object.assign(this, init);
  }
}

export function getUpdatesHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetUpdatesInput,
) => Promise<GetUpdatesOutput> {
  return async (ctx, req, input) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    await requireAppVisible(ctx, deps, principal, input.appId);

    let platform: Platform = "";
    if (input.platform !== "") {
      try {
        platform = parsePlatform(input.platform);
      } catch {
        throw new PortError("platform must be ios or android");
      }
    }
    let limit = input.limit;
    if (limit <= 0n) {
      limit = defaultUpdatesLimit;
    }
    if (limit > maxUpdatesLimit) {
      limit = maxUpdatesLimit;
    }
    // One extra row answers "is there a next page"; it is never returned.
    const query = new UpdateFeedQuery({
      branch: input.branch,
      runtimeVersion: input.runtimeVersion,
      platform,
      updateUUID: input.updateUUID,
      publishGroup: input.publishGroup,
      commitHash: input.commitHash,
      limit: limit + 1n,
    });
    let cursor;
    try {
      cursor = decodeUpdateFeedCursor(input.cursor);
    } catch {
      throw new PortError(
        "cursor is invalid; pass a nextCursor from a previous answer",
      );
    }
    if (cursor !== null) {
      query.cursorCreatedAt = cursor.createdAt;
      query.cursorBranchId = cursor.branchId;
      query.cursorUpdateId = cursor.updateId;
    }
    for (const bound of [
      { raw: input.from, target: "from" as const },
      { raw: input.to, target: "to" as const },
    ]) {
      if (bound.raw === "") {
        continue;
      }
      let parsed: bigint;
      try {
        parsed = parseRFC3339Nano(bound.raw);
      } catch {
        throw new PortError("from and to must be RFC3339 timestamps");
      }
      query[bound.target] = parsed;
    }

    let updates: UpdateFeedItem[] | null;
    try {
      if (deps.updateFeed === null) {
        throw new PortError("update feed service not wired");
      }
      updates = await deps.updateFeed.getUpdateFeed(ctx, input.appId, query);
    } catch (err) {
      if (errorsIs(err, errNotSupportedInStatelessMode)) {
        throw new PortError(
          "the update feed requires the control plane; this deployment runs in stateless mode",
        );
      }
      configLogger().printf(
        "mcp get_updates failed for app %s: %v",
        input.appId,
        err,
      );
      throw new PortError("could not list the updates, try again later");
    }
    if (updates === null) {
      updates = [];
    }
    const output = new GetUpdatesOutput({ updates });
    if (BigInt(updates.length) > limit) {
      output.updates = updates.slice(0, Number(limit));
      let nextCursor = "";
      try {
        nextCursor = encodeUpdateFeedCursor(
          output.updates[output.updates.length - 1],
        );
      } catch (err) {
        // The page is valid; only paging past it is not. Answer it
        // without a cursor rather than failing the call.
        configLogger().printf(
          "mcp get_updates could not encode the cursor for app %s: %v",
          input.appId,
          err,
        );
      }
      output.nextCursor = nextCursor;
    }
    return output;
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getUpdatesTool: McpTool = {
  name: "get_updates",
  title: "",
  description:
    "The published updates of an app (appId required), newest first, max 50 per call. Narrow with branch, runtimeVersion, platform, updateUUID, publishGroup, commitHash, or a from/to date range; when nextCursor is present, pass it back as cursor for the next page.",
    inputSchema: {"additionalProperties":false,"properties":{"appId":{"description":"the app id, as returned by get_apps","type":"string"},"branch":{"description":"filter by branch name, as returned by get_branches","type":"string"},"commitHash":{"description":"filter by the git commit hash the update was built from; matches by substring, case-insensitive","type":"string"},"cursor":{"description":"page forward: pass the nextCursor of a previous answer to fetch older updates","type":"string"},"from":{"description":"only updates published at or after this RFC3339 timestamp","type":"string"},"limit":{"description":"maximum updates returned; default 20, max 50; prefer narrowing with filters over raising it","type":"integer"},"platform":{"description":"filter by platform: ios or android","type":"string"},"publishGroup":{"description":"filter by publish group id (the updates published together); matches by substring, case-insensitive","type":"string"},"runtimeVersion":{"description":"filter by runtime version, as returned by get_runtime_versions","type":"string"},"to":{"description":"only updates published at or before this RFC3339 timestamp","type":"string"},"updateUUID":{"description":"filter by updateUUID; matches any update whose uuid contains this value, case-insensitive","type":"string"}},"required":["appId"],"type":"object"},
  outputSchema: {"additionalProperties":false,"properties":{"nextCursor":{"description":"present when more updates exist; pass it back as cursor to fetch the next page","type":"string"},"updates":{"items":{"additionalProperties":false,"properties":{"branch":{"type":"string"},"commitHash":{"type":"string"},"controlUpdateId":{"type":["null","string"]},"createdAt":{"type":"string"},"message":{"type":"string"},"platform":{"type":"string"},"publishGroup":{"type":["null","string"]},"rolloutPercentage":{"type":["null","integer"]},"runtimeVersion":{"type":"string"},"updateId":{"type":"string"},"updateUUID":{"type":"string"}},"required":["updateUUID","updateId","createdAt","commitHash","platform","branch","runtimeVersion"],"type":"object"},"type":["null","array"]}},"required":["updates"],"type":"object"},
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"List updates"},
};

export function registerGetUpdates(server: McpServer, deps: Deps): void {
  server.addTool(
    getUpdatesTool,
    toolHandler(
      getUpdatesTool.inputSchema ?? {},
      decodeGetUpdatesInput,
      marshalGetUpdatesOutput,
      getUpdatesHandler(deps),
    ),
  );
}
