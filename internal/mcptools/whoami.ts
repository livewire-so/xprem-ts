// Port of internal/mcptools/whoami.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { principalFromRequest } from "./principal.ts";
import {
  AccountPermissions,
  noInputToolHandler,
  type Deps,
} from "./register.ts";
import { marshalWhoamiOutput } from "./whoami.marshal.ts";

export class WhoamiOutput {
  userId = "";
  email = "";
  // Permissions is the account's full authorization picture: what it holds
  // and what it lacks, so a denied action never needs guessing.
  permissions: AccountPermissions = new AccountPermissions();

  constructor(init?: Partial<WhoamiOutput>) {
    Object.assign(this, init);
  }
}

export function whoamiHandler(
  deps: Deps,
): (ctx: ServiceContext, req: McpToolRequest) => Promise<WhoamiOutput> {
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
      configLogger().printf("mcp whoami could not list apps: %v", err);
      throw new PortError(
        "could not resolve the account's permissions, try again later",
      );
    }
    const appIds: string[] = apps.map((app) => app.id);
    let permissions: AccountPermissions;
    try {
      if (typeof deps.describePermissions !== "function") {
        throw new PortError("describe-permissions decision not wired");
      }
      permissions = await deps.describePermissions(ctx, principal, appIds);
    } catch {
      throw new PortError(
        "could not resolve the account's permissions, try again later",
      );
    }
    return new WhoamiOutput({
      userId: principal.userId,
      email: principal.email,
      permissions,
    });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const whoamiTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"Current account"},
  description:
    "The account this MCP connection acts as, with its full permission picture: role, and for each app the account can see, every permission granted or denied. Apps not listed are not visible to this account. Every other tool runs with these permissions.",
  inputSchema: {"type":"object","additionalProperties":false},
  name: "whoami",
  outputSchema: {"type":"object","properties":{"userId":{"type":"string"},"email":{"type":"string"},"permissions":{"type":"object","properties":{"role":{"type":"string","description":"admin or member; admins hold every permission on every app"},"rolesEnforced":{"type":"boolean","description":"whether per-app roles are enforced; when false, the community defaults decide"},"apps":{"type":["null","array"],"items":{"type":"object","properties":{"appId":{"type":"string"},"granted":{"type":["null","array"],"items":{"type":"string"}},"denied":{"type":["null","array"],"items":{"type":"string"}}},"required":["appId","granted","denied"],"additionalProperties":false},"description":"one entry per app this account can see; apps not listed are invisible to it"}},"required":["role","rolesEnforced","apps"],"additionalProperties":false}},"required":["userId","email","permissions"],"additionalProperties":false},
  title: "",
};

export function registerWhoami(server: McpServer, deps: Deps): void {
  server.addTool(
    whoamiTool,
    noInputToolHandler(
      whoamiTool.inputSchema ?? {},
      whoamiTool.outputSchema ?? {},
      marshalWhoamiOutput,
      whoamiHandler(deps),
    ),
  );
}
