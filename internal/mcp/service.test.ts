// Judge tests for the stateless MCP transport seam.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DashboardPrincipal,
  type PrincipalContext,
} from "../oauth/service.ts";
import { McpHandler } from "./handler.ts";
import { McpService, McpTool } from "./service.ts";

const ctx = (principal: DashboardPrincipal | null): PrincipalContext => ({
  principal,
  signal: new AbortController().signal,
});

function handler(): McpHandler {
  const service = new McpService(async (_signal, principal, server) => {
    server.addTool(
      new McpTool({ name: "echo", description: "echoes" }),
      async (_ctx, request) => ({
        content: [
          {
            type: "text",
            text: String(request.params.arguments?.["text"] ?? ""),
          },
        ],
      }),
    );
    if (principal?.isAdmin) {
      server.addTool(
        new McpTool({ name: "admin-only" }),
        async () => "secret",
      );
    }
    server.addTool(new McpTool({ name: "boom" }), async () => {
      throw new Error("kaput");
    });
  });
  return new McpHandler(service);
}

async function rpc(
  h: McpHandler,
  body: unknown,
  principal: DashboardPrincipal | null = null,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await h.globalHandler(
    new Request("https://example.com/mcp", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    ctx(principal),
  );
  const text = await response.text();
  return {
    status: response.status,
    json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

test("initialize, ping, tools/list filtered by principal", async () => {
  const h = handler();
  const init = await rpc(h, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  const result = init.json["result"] as Record<string, unknown>;
  assert.equal(result["protocolVersion"], "2025-03-26");
  assert.equal(
    (result["serverInfo"] as Record<string, unknown>)["name"],
    "xprem",
  );

  const anon = await rpc(h, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const anonTools = (
    (anon.json["result"] as Record<string, unknown>)["tools"] as Array<
      Record<string, unknown>
    >
  ).map((tool) => tool["name"]);
  assert.deepEqual(anonTools, ["echo", "boom"]);

  const admin = await rpc(
    h,
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    new DashboardPrincipal({ userId: "u", isAdmin: true }),
  );
  const adminTools = (
    (admin.json["result"] as Record<string, unknown>)["tools"] as Array<
      Record<string, unknown>
    >
  ).map((tool) => tool["name"]);
  assert.deepEqual(adminTools, ["echo", "admin-only", "boom"]);

  const ping = await rpc(h, { jsonrpc: "2.0", id: 4, method: "ping" });
  assert.deepEqual(ping.json["result"], {});
});

test("tools/call success, tool error, unknown tool", async () => {
  const h = handler();
  const call = await rpc(h, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "hi" } },
  });
  const result = call.json["result"] as Record<string, unknown>;
  assert.deepEqual(result["content"], [{ type: "text", text: "hi" }]);

  const boom = await rpc(h, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "boom", arguments: {} },
  });
  const boomResult = boom.json["result"] as Record<string, unknown>;
  assert.equal(boomResult["isError"], true);

  const unknown = await rpc(h, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "nope" },
  });
  assert.equal(
    (unknown.json["error"] as Record<string, unknown>)["code"],
    -32602,
  );
});

test("notification 202, parse error, method not found, GET 405, no session", async () => {
  const h = handler();
  const notification = await h.globalHandler(
    new Request("https://example.com/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    }),
    ctx(null),
  );
  assert.equal(notification.status, 202);
  assert.equal(notification.headers.get("mcp-session-id"), null);

  const parse = await rpc(h, "{nope");
  assert.equal((parse.json["error"] as Record<string, unknown>)["code"], -32700);

  const missing = await rpc(h, { jsonrpc: "2.0", id: 9, method: "nope/nope" });
  assert.equal(
    (missing.json["error"] as Record<string, unknown>)["code"],
    -32601,
  );

  const get = await h.globalHandler(
    new Request("https://example.com/mcp", { method: "GET" }),
    ctx(null),
  );
  assert.equal(get.status, 405);
});
