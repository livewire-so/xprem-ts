// Port of internal/mcptools/get_apps.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { marshalGetAppsOutput } from "./get_apps.marshal.ts";
import { principalFromRequest } from "./principal.ts";
import { noInputToolHandler, type Deps } from "./register.ts";

export class AppOutput {
  id = "";
  name = "";

  constructor(init?: Partial<AppOutput>) {
    Object.assign(this, init);
  }
}

export class GetAppsOutput {
  apps: AppOutput[] | null = null;

  constructor(init?: Partial<GetAppsOutput>) {
    Object.assign(this, init);
  }
}

export function getAppsHandler(
  deps: Deps,
): (ctx: ServiceContext, req: McpToolRequest) => Promise<GetAppsOutput> {
  return async (ctx, req) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    let apps;
    try {
      if (deps.apps === null) throw new PortError("apps service not wired");
      apps = await deps.apps.getApps(ctx);
    } catch (err) {
      configLogger().printf("mcp get_apps could not list apps: %v", err);
      throw new PortError("could not list the apps, try again later");
    }
    let restricted: boolean;
    let visible: Map<string, boolean> | null;
    try {
      if (typeof deps.visibleApps !== "function") {
        throw new PortError("visible-apps decision not wired");
      }
      [restricted, visible] = await deps.visibleApps(ctx, principal);
    } catch (err) {
      configLogger().printf(
        "mcp get_apps could not resolve the visible apps of user %s: %v",
        principal.userId,
        err,
      );
      throw new PortError("could not list the apps, try again later");
    }
    const output = new GetAppsOutput({ apps: [] });
    for (const app of apps) {
      if (restricted && (visible === null || visible.get(app.id) !== true)) {
        continue;
      }
      output.apps?.push(new AppOutput({ id: app.id, name: app.name }));
    }
    return output;
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getAppsTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"List apps"},
  description:
    "The apps this account can see, with their id and name. Apps not listed are not visible to this account. Use the id as the appId argument of the other tools.",
  inputSchema: {"type":"object","additionalProperties":false},
  name: "get_apps",
  outputSchema: {"type":"object","properties":{"apps":{"type":["null","array"],"items":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"}},"required":["id"],"additionalProperties":false}}},"required":["apps"],"additionalProperties":false},
  title: "",
};

export function registerGetApps(server: McpServer, deps: Deps): void {
  server.addTool(
    getAppsTool,
    noInputToolHandler(
      getAppsTool.inputSchema ?? {},
      getAppsTool.outputSchema ?? {},
      marshalGetAppsOutput,
      getAppsHandler(deps),
    ),
  );
}
