// Judge tests for the stateless MCP transport seam: Go SDK wire
// behavior (header validation, plain-text errors, SSE framing,
// batch rules) plus the fail-closed principal rule.

import assert from "node:assert/strict";
import { test } from "node:test";

import { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { McpHandler } from "./handler.ts";
import { McpService, McpTool } from "./service.ts";

const ctx = (principal: DashboardPrincipal | null): ServiceContext => ({
  principal,
  signal: new AbortController().signal,
});

const user = new DashboardPrincipal({ userId: "u" });

function handler(): McpHandler {
  const service = new McpService(async (_signal, principal, server) => {
    server.addTool(
      new McpTool({
        name: "echo",
        description: "echoes",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      }),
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
      throw new Error("kaput: /internal/path sql detail");
    });
  });
  return new McpHandler(service);
}

interface RpcOutcome {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown>;
}

async function raw(
  h: McpHandler,
  init: RequestInit,
  principal: DashboardPrincipal | null = user,
): Promise<RpcOutcome> {
  const response = await h.globalHandler(
    new Request("https://example.com/mcp", init),
    ctx(principal),
  );
  const text = await response.text();
  // SSE framing: each message is one `data:` line.
  const dataLines = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length));
  return {
    status: response.status,
    headers: response.headers,
    text,
    json:
      dataLines.length === 1
        ? (JSON.parse(dataLines[0]) as Record<string, unknown>)
        : {},
  };
}

async function rpc(
  h: McpHandler,
  body: unknown,
  principal: DashboardPrincipal | null = user,
  headers: Record<string, string> = {},
): Promise<RpcOutcome> {
  return raw(
    h,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    principal,
  );
}

const resultOf = (outcome: RpcOutcome): Record<string, unknown> =>
  outcome.json["result"] as Record<string, unknown>;
const errorOf = (outcome: RpcOutcome): Record<string, unknown> =>
  outcome.json["error"] as Record<string, unknown>;

test("initialize caps protocolVersion, capabilities, SSE framing", async () => {
  const h = handler();
  const init = await rpc(h, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("content-type"), "text/event-stream");
  assert.match(init.text, /^event: message\ndata: /);
  const result = resultOf(init);
  assert.equal(result["protocolVersion"], "2025-03-26");
  assert.deepEqual(result["capabilities"], {
    logging: {},
    tools: { listChanged: true },
  });
  assert.equal(
    (result["serverInfo"] as Record<string, unknown>)["name"],
    "xprem",
  );

  // Unsupported and future versions cap at 2025-11-25.
  for (const version of ["1999-01-01", "2026-07-28", ""]) {
    const capped = await rpc(h, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: version },
    });
    assert.equal(resultOf(capped)["protocolVersion"], "2025-11-25");
  }

  const ping = await rpc(h, { jsonrpc: "2.0", id: 4, method: "ping" });
  assert.deepEqual(resultOf(ping), {});
});

test("principal null fails closed: no tools exposed or executed", async () => {
  const h = handler();
  const anon = await rpc(
    h,
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    null,
  );
  assert.deepEqual(resultOf(anon)["tools"], []);

  const call = await rpc(
    h,
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hi" } },
    },
    null,
  );
  assert.equal(errorOf(call)["code"], -32602);
  assert.equal(errorOf(call)["message"], 'unknown tool "echo"');

  const init = await rpc(
    h,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    },
    null,
  );
  assert.deepEqual(resultOf(init)["capabilities"], { logging: {} });
});

test("tools/list is name-sorted and principal-filtered", async () => {
  const h = handler();
  const names = async (principal: DashboardPrincipal) => {
    const listed = await rpc(
      h,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      principal,
    );
    return (resultOf(listed)["tools"] as Array<Record<string, unknown>>).map(
      (tool) => tool["name"],
    );
  };
  assert.deepEqual(await names(user), ["boom", "echo"]);
  assert.deepEqual(
    await names(new DashboardPrincipal({ userId: "u", isAdmin: true })),
    ["admin-only", "boom", "echo"],
  );
});

test("tools/call success, schema validation, masked tool error", async () => {
  const h = handler();
  const call = await rpc(h, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "hi" } },
  });
  assert.deepEqual(resultOf(call)["content"], [{ type: "text", text: "hi" }]);

  // Missing required property and wrong type never reach the handler.
  for (const args of [{}, { text: 3 }, { text: "x", extra: 1 }]) {
    const invalid = await rpc(h, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "echo", arguments: args },
    });
    assert.equal(resultOf(invalid)["isError"], true);
    assert.match(
      String(
        (resultOf(invalid)["content"] as Array<Record<string, unknown>>)[0][
          "text"
        ],
      ),
      /validating "arguments"/,
    );
  }

  // Non-object arguments are rejected, not silently nulled.
  const badArgs = await rpc(h, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "echo", arguments: "hi" },
  });
  assert.equal(resultOf(badArgs)["isError"], true);

  const boom = await rpc(h, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "boom", arguments: {} },
  });
  assert.equal(resultOf(boom)["isError"], true);
  assert.doesNotMatch(boom.text, /kaput|internal\/path/);

  const unknown = await rpc(h, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "nope" },
  });
  assert.equal(errorOf(unknown)["code"], -32602);
  assert.equal(errorOf(unknown)["message"], 'unknown tool "nope"');
});

test("empty list methods, setLevel, complete, discover", async () => {
  const h = handler();
  for (const [method, key] of [
    ["resources/list", "resources"],
    ["resources/templates/list", "resourceTemplates"],
    ["prompts/list", "prompts"],
  ] as const) {
    const listed = await rpc(h, { jsonrpc: "2.0", id: 1, method });
    assert.deepEqual(resultOf(listed)[key], []);
  }
  const level = await rpc(h, {
    jsonrpc: "2.0",
    id: 2,
    method: "logging/setLevel",
    params: { level: "info" },
  });
  assert.deepEqual(resultOf(level), {});

  const complete = await rpc(h, {
    jsonrpc: "2.0",
    id: 3,
    method: "completion/complete",
    params: {
      ref: { type: "ref/prompt", name: "p" },
      argument: { name: "a", value: "" },
    },
  });
  assert.equal(errorOf(complete)["code"], -32601);

  const discover = await rpc(h, {
    jsonrpc: "2.0",
    id: 4,
    method: "server/discover",
  });
  assert.ok(
    (resultOf(discover)["supportedVersions"] as string[]).includes(
      "2025-11-25",
    ),
  );
});

test("transport validation: method, content-type, accept, version", async () => {
  const h = handler();
  const get = await raw(h, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal(get.text, "Method Not Allowed\n");

  const del = await raw(h, { method: "DELETE" });
  assert.equal(del.status, 405);

  const wrongType = await raw(h, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      accept: "application/json, text/event-stream",
    },
    body: "{}",
  });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.text, "Content-Type must be 'application/json'\n");

  const wrongAccept = await raw(h, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  assert.equal(wrongAccept.status, 400);
  assert.match(wrongAccept.text, /Accept must contain both/);

  const badVersion = await rpc(
    h,
    { jsonrpc: "2.0", id: 1, method: "ping" },
    user,
    { "mcp-protocol-version": "2020-01-01" },
  );
  assert.equal(badVersion.status, 400);
  assert.match(badVersion.text, /Unsupported protocol version/);
});

test("malformed, empty, unknown, missing params/id are 400 plain text", async () => {
  const h = handler();
  const empty = await rpc(h, "");
  assert.equal(empty.status, 400);
  assert.equal(empty.text, "POST requires a non-empty body\n");

  const malformed = await rpc(h, "{nope");
  assert.equal(malformed.status, 400);
  assert.match(malformed.text, /^malformed payload: /);

  const unknown = await rpc(h, { jsonrpc: "2.0", id: 9, method: "nope/nope" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.text, 'JSON RPC not handled: "nope/nope" unsupported\n');

  const noId = await rpc(h, { jsonrpc: "2.0", method: "ping" });
  assert.equal(noId.status, 400);
  assert.match(noId.text, /missing id for "ping"/);

  const noParams = await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/call" });
  assert.equal(noParams.status, 400);
  assert.match(noParams.text, /missing required "params"/);

  // params: null is the invalid-params JSON-RPC error instead.
  const nullParams = await rpc(h, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: null,
  });
  assert.equal(nullParams.status, 200);
  assert.equal(errorOf(nullParams)["code"], -32602);

  const badId = await rpc(
    h,
    '{"jsonrpc":"2.0","id":true,"method":"ping"}',
  );
  assert.equal(badId.status, 400);
  assert.match(badId.text, /invalid ID type bool/);

  // Fractional numeric ids truncate to int64.
  const fracId = await rpc(h, { jsonrpc: "2.0", id: 1.9, method: "ping" });
  assert.equal(fracId.json["id"], 1);
});

test("batch: legacy version ok, 2025-06-18 rejected", async () => {
  const h = handler();
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const legacy = await rpc(h, batch, user, {
    "mcp-protocol-version": "2025-03-26",
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.text.split("event: message").length - 1, 2);

  const modern = await rpc(h, batch, user, {
    "mcp-protocol-version": "2025-06-18",
  });
  assert.equal(modern.status, 400);
  assert.match(modern.text, /batching is not supported/);

  const huge = Array.from({ length: 101 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i,
    method: "ping",
  }));
  const capped = await rpc(h, huge, user, {
    "mcp-protocol-version": "2025-03-26",
  });
  assert.equal(capped.status, 200);
  assert.equal(capped.text.split("event: message").length - 1, 101);
});

test("notification 202, no session id", async () => {
  const h = handler();
  const notification = await rpc(h, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.status, 202);
  assert.equal(notification.headers.get("mcp-session-id"), null);
  assert.equal(notification.text, "");
});


test("unsupported or malformed schemas fail closed in every branch", async () => {
  let calls = 0;
  for (const schema of [
    { type: "object", minProperties: 1 },
    { type: "object", properties: { unused: { format: "email" } } },
    { type: "object", anyOf: [{}, { type: 4 }] },
    { type: "object", required: "name" },
    { type: "object", properties: { x: { pattern: "[" } } },
    { type: "object", properties: { x: false } },
  ]) {
    const h = new McpHandler(new McpService((_ctx, _principal, server) => {
      server.addTool(new McpTool({ name: "guarded", inputSchema: schema }), async () => { calls++; return "ok"; });
    }));
    const outcome = await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "guarded", arguments: {} } });
    assert.equal(resultOf(outcome)["isError"], true);
  }
  assert.equal(calls, 0);
});

test("servers are fresh per request and receive the principal and context", async () => {
  const seen: DashboardPrincipal[] = [];
  const h = new McpHandler(new McpService((context, principal, server) => {
    assert.equal(context.principal, principal);
    if (principal) seen.push(principal);
    server.addTool(new McpTool({ name: principal?.userId ?? "none" }), async (context, request) => {
      assert.equal(request.principal, context.principal);
      assert.equal(request.signal, context.signal);
      return "ok";
    });
  }));
  const other = new DashboardPrincipal({ userId: "other" });
  for (const principal of [user, other]) {
    const listed = await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/list" }, principal);
    assert.deepEqual((resultOf(listed)["tools"] as Array<Record<string, unknown>>).map(t => t["name"]), [principal.userId]);
    await rpc(h, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: principal.userId } }, principal);
  }
  assert.deepEqual(seen, [user, user, other, other]);
});

test("tool names sort by UTF-8 bytes", async () => {
  const h = new McpHandler(new McpService((_ctx, _principal, server) => {
    for (const name of ["𐀀", "\ue000"]) server.addTool(new McpTool({ name }), async () => "ok");
  }));
  const listed = await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual((resultOf(listed)["tools"] as Array<Record<string, unknown>>).map(t => t["name"]), ["\ue000", "𐀀"]);
});


test("required properties must be present as own properties", async () => {
  let calls = 0;
  const h = new McpHandler(new McpService((_ctx, _principal, server) => {
    server.addTool(new McpTool({ name: "guarded", inputSchema: { type: "object", required: ["toString"] } }), async () => { calls++; return "ok"; });
  }));
  const outcome = await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "guarded", arguments: {} } });
  assert.equal(resultOf(outcome)["isError"], true);
  assert.equal(calls, 0);
});
