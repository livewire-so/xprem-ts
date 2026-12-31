// Port of internal/router/public_path_test.go at the seam this shard
// declares: the OAuth handler is a fake answering the discovery documents
// the Go handler derives from BASE_URL, so the mount/strip behavior is
// what is judged here.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mountPublicPath } from "./public_path.ts";
import { MuxRouter } from "./router.ts";
import { registerOAuthRoutes, type OAuthHandler } from "./routes_oauth.ts";
import { makeContainer, serve, setupConfig } from "./test_helpers.ts";

function fakeOAuthHandler(): OAuthHandler {
  const json = (body: unknown) => async (): Promise<Response> =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  return {
    protectedResourceMetadataHandler: json({
      resource: "https://api.example.com/a/b/mcp",
    }),
    authorizationServerMetadataHandler: json({
      issuer: "https://api.example.com/a/b",
      authorization_endpoint: "https://api.example.com/a/b/oauth/authorize",
    }),
    registerHandler: json({}),
    tokenHandler: json({}),
    authorizeHandler: json({}),
    consentHandler: json({}),
  };
}

test("mount public path serves inserted oauth discovery", async () => {
  setupConfig({
    BASE_URL: "https://api.example.com/a/b",
    SERVE_FROM_SUB_PATH: "true",
  });
  const container = makeContainer({ oauthHandler: fakeOAuthHandler() });
  const inner = new MuxRouter();
  inner.skipClean(true);
  registerOAuthRoutes(inner, container);
  const router = mountPublicPath(inner, container);

  let response = await serve(
    router,
    "GET",
    "/.well-known/oauth-authorization-server/a/b",
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  const asMeta = (await response.json()) as {
    issuer: string;
    authorization_endpoint: string;
  };
  assert.equal(asMeta.issuer, "https://api.example.com/a/b");
  assert.equal(
    asMeta.authorization_endpoint,
    "https://api.example.com/a/b/oauth/authorize",
  );

  response = await serve(
    router,
    "GET",
    "/.well-known/oauth-protected-resource/a/b/mcp",
  );
  assert.equal(response.status, 200);
  const prMeta = (await response.json()) as { resource: string };
  assert.equal(prMeta.resource, "https://api.example.com/a/b/mcp");

  // The suffixed form non-conforming clients probe, reached through the
  // prefix strip.
  response = await serve(
    router,
    "GET",
    "/a/b/.well-known/oauth-authorization-server",
  );
  assert.equal(response.status, 200);

  // The inserted routes must not leak to other paths.
  response = await serve(
    router,
    "GET",
    "/.well-known/oauth-authorization-server/other",
  );
  assert.equal(response.status, 404);

  // Infra stays at the process root either way.
  assert.equal((await serve(router, "GET", "/hc")).status, 200);
  // The prefix itself strips to the inner root.
  assert.equal((await serve(router, "GET", "/a/b")).status, 404);
});

test("mount public path is identity without sub-path serving", async () => {
  setupConfig({ BASE_URL: "https://api.example.com/a/b" });
  const container = makeContainer({ oauthHandler: fakeOAuthHandler() });
  const inner = new MuxRouter();
  registerOAuthRoutes(inner, container);
  assert.equal(mountPublicPath(inner, container), inner);
});
