// Port of internal/router/routes_mcp_test.go (the MCP handler is a
// fake; the OAuth service is real but never reached without a token).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpHandler } from "../mcp/handler.ts";
import { OAuthService } from "../oauth/service.ts";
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
    } as unknown as McpHandler,
    oauthService: new OAuthService(
      {
        insertOAuthClient: async () => undefined,
        getOAuthClient: async () => {
          throw new Error("not found");
        },
      },
      {
        insertOAuthAuthorizationCode: async () => undefined,
        consumeOAuthAuthorizationCode: async () => {
          throw new Error("not found");
        },
        deleteExpiredOAuthAuthorizationCodes: async () => undefined,
      },
      null,
      null,
      { secret: "test-secret" },
    ),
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
