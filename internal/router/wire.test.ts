// Wire hardening tests: GeoIP detection spellings, explicit-null
// geoMiddleware, missing-part refusal, and the F-1 API-key access
// policies (community proof-of-no-restrictions, stateless scope,
// fail-closed default).

import assert from "node:assert/strict";
import { test } from "node:test";
import { mustParseAddr } from "../gostd/net_netip.ts";
import { newRequestScope } from "../middleware/http.ts";
import { errCliAccessDenied } from "../services/cli_auth_service.ts";
import { errorsIs } from "../types/errors.ts";
import { actionPublish, type CliRequest } from "./access_app.ts";
import { makeContainer, setupConfig } from "./test_helpers.ts";
import {
  communityApiKeyAccessPolicy,
  failClosedApiKeyAccess,
  geoConfigured,
  initDependencies,
  statelessApiKeyAccessPolicy,
} from "./wire.ts";

function cliRequest(appId = "app-1"): CliRequest {
  return {
    appId,
    apiKeyId: 42n,
    branch: "production",
    action: actionPublish,
    clientIp: mustParseAddr("203.0.113.7"),
  };
}

async function assertDenied(promise: Promise<void>): Promise<void> {
  await assert.rejects(promise, (err: unknown) =>
    errorsIs(err, errCliAccessDenied),
  );
}

test("geo detection is conservative about spellings", () => {
  const env = (values: Record<string, string>) => (key: string) =>
    values[key] ?? "";
  for (const value of ["true", "True", "TRUE", "1", "yes", "on", "t"]) {
    assert.equal(
      geoConfigured(env({ TRUST_GEOIP_HEADERS: value })),
      true,
      value,
    );
  }
  for (const value of ["", "false", "False", "FALSE", "0", "f", "F"]) {
    assert.equal(
      geoConfigured(env({ TRUST_GEOIP_HEADERS: value })),
      false,
      value,
    );
  }
  assert.equal(geoConfigured(env({ MAXMIND_ACCOUNT_ID: "123" })), true);
  assert.equal(geoConfigured(env({ MAXMIND_LICENSE_KEY: "key" })), true);
  assert.equal(geoConfigured(env({})), false);
});

test("explicit null geoMiddleware still denies when configured", async () => {
  setupConfig();
  const container = makeContainer({ geoMiddleware: null });
  assert.notEqual(container.geoMiddleware, null);
  const middleware = container.geoMiddleware as NonNullable<
    typeof container.geoMiddleware
  >;
  const next = async () => new Response(null, { status: 200 });
  const configured = await middleware(next)(
    new Request("http://test/manifest"),
    newRequestScope({
      path: "/manifest",
      getenv: (key) => (key === "TRUST_GEOIP_HEADERS" ? "1" : ""),
    }),
  );
  assert.equal(configured.status, 403);
  const unconfigured = await middleware(next)(
    new Request("http://test/manifest"),
    newRequestScope({ path: "/manifest", getenv: () => "" }),
  );
  assert.equal(unconfigured.status, 200);
});

test("initDependencies refuses missing required parts", () => {
  setupConfig();
  assert.throws(
    () =>
      initDependencies({
        authRepo: null as never,
      } as never),
    /missing required parts: authRepo/,
  );
});

test("initDependencies constructs the real handler graph", () => {
  setupConfig({ JWT_SECRET: "test-secret" });
  const fake = {} as never;
  const [container] = initDependencies({
    authRepo: fake,
    appRepo: fake,
    branchRepo: fake,
    channelRepo: fake,
    updateRepo: fake,
    blobRepo: fake,
    blobStore: fake,
    updateStore: fake,
    patchStore: fake,
    cache: fake,
  });
  assert.equal(typeof container.authHandler.loginHandler, "function");
  assert.equal(typeof container.expoProtocolHandler.handleManifest, "function");
  assert.equal(typeof container.expoProtocolHandler.handleAssets, "function");
  assert.equal(typeof container.uploadHandler.requestUploadUrlHandler, "function");
  assert.equal(container.userRepo, null);
  assert.equal(container.mcpHandler, null);
});

test("community policy allows only on proof of no restriction rows", async () => {
  const scope = newRequestScope();
  const seen: bigint[] = [];
  const policy = communityApiKeyAccessPolicy(async (_scope, req) => {
    seen.push(req.apiKeyId);
    return true;
  });
  await policy.authorize(scope, cliRequest());
  assert.deepEqual(seen, [42n]);
});

test("community policy refuses when restriction rows exist", async () => {
  const policy = communityApiKeyAccessPolicy(async () => false);
  await assertDenied(policy.authorize(newRequestScope(), cliRequest()));
});

test("community policy refuses when the restriction lookup fails", async () => {
  const policy = communityApiKeyAccessPolicy(async () => {
    throw new Error("database unreachable");
  });
  await assertDenied(policy.authorize(newRequestScope(), cliRequest()));
});

test("stateless policy allows configured apps and refuses others", async () => {
  const policy = statelessApiKeyAccessPolicy((appId) => appId === "app-1");
  await policy.authorize(newRequestScope(), cliRequest("app-1"));
  await assertDenied(
    policy.authorize(newRequestScope(), cliRequest("other-app")),
  );
});

test("default API-key policy stays fail-closed", async () => {
  await assertDenied(
    failClosedApiKeyAccess.authorize(newRequestScope(), cliRequest()),
  );
});

test("mcp read tools honor the injected visibleApps seam", async () => {
  // Regression: SINGLE_TENANT_DASHBOARD injected visibleApps for the
  // dashboard, but wire never passed it to the MCP deps, so every
  // app-scoped MCP read tool refused ("visible-apps decision not
  // wired") in a deployment whose operator had asserted one tenant.
  setupConfig({ JWT_SECRET: "test-secret" });
  const fake = {} as never;
  const build = (visibleApps: unknown) =>
    initDependencies({
      authRepo: fake,
      appRepo: {
        getApps: async () => [{ id: "app-1", name: "App One" }],
      } as never,
      branchRepo: fake,
      channelRepo: fake,
      updateRepo: fake,
      blobRepo: fake,
      blobStore: fake,
      updateStore: fake,
      patchStore: fake,
      cache: fake,
      oauthClientRepo: fake,
      oauthCodeRepo: fake,
      visibleApps: visibleApps as never,
    })[0];
  const callGetApps = async (container: ReturnType<typeof build>) => {
    assert.notEqual(container.mcpHandler, null);
    const response = await container.mcpHandler!.globalHandler(
      new Request("http://test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_apps", arguments: {} },
        }),
      }),
      {
        signal: new AbortController().signal,
        principal: {
          userId: "user-1",
          email: "admin@example.com",
          isAdmin: true,
          sessionVersion: 1,
        } as never,
      },
    );
    assert.equal(response.status, 200);
    return response.text();
  };
  // With the seam: the app list is served.
  const withSeam = await callGetApps(
    build(async () => ({ restricted: false, visible: new Map() })),
  );
  assert.match(withSeam, /app-1/);
  assert.doesNotMatch(withSeam, /could not list the apps/);
  // Without the seam: still fail-closed.
  const withoutSeam = await callGetApps(build(null));
  assert.match(withoutSeam, /could not list the apps/);
});
