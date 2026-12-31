// Port of internal/router/routes_mcp_test.go at the seams this shard
// declares (MCP handler and OAuth service are fakes).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PortError } from "../types/errors.ts";
import { MuxRouter } from "./router.ts";
import { registerMcpRoutes } from "./routes_mcp.ts";
import { makeContainer, serve, setupConfig } from "./test_helpers.ts";

test("mcp endpoint CORS", async () => {
  setupConfig({
    BASE_URL: "https://ota.example.com",
    JWT_SECRET: "test-secret",
  });
  const container = makeContainer({
    mcpHandler: {
      globalHandler: async () => new Response(null, { status: 200 }),
    },
    oauthService: {
      scopeMcp: "mcp",
      resourceMetadataUrl: () =>
        "https://ota.example.com/.well-known/oauth-protected-resource/mcp",
      async authenticateMcpToken() {
        throw new PortError("invalid token");
      },
    },
  });
  const router = new MuxRouter();
  registerMcpRoutes(router, container);

  // The preflight carries no Authorization header and must be answered
  // before authentication.
  let response = await serve(router, "OPTIONS", "/mcp");
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(
    (response.headers.get("Access-Control-Allow-Headers") ?? "").includes(
      "Mcp-Session-Id",
    ),
    true,
  );

  // The unauthenticated 401 must stay CORS-readable, or a browser client
  // never sees the WWW-Authenticate challenge that starts the flow.
  response = await serve(router, "POST", "/mcp");
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(
    (response.headers.get("Access-Control-Expose-Headers") ?? "").includes(
      "WWW-Authenticate",
    ),
    true,
  );
  assert.notEqual(response.headers.get("WWW-Authenticate"), null);
});

test("mcp routes absent without handler or oauth service", async () => {
  setupConfig({ BASE_URL: "https://ota.example.com" });
  const router = new MuxRouter();
  registerMcpRoutes(router, makeContainer());
  assert.equal((await serve(router, "POST", "/mcp")).status, 404);
});
