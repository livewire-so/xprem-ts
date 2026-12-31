// Port of internal/middleware/oauth_middleware_test.go at the seam this
// shard declares: the OAuth service is a fake (token minting/verification
// is the oauth shard), the middleware contract is the Go test's.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PortError } from "../types/errors.ts";
import {
  newOAuthMiddleware,
  type OAuthService,
} from "./oauth_middleware.ts";
import {
  errAuthUnavailable,
  newRequestScope,
  type Handler,
  type RequestScope,
} from "./http.ts";

function fakeService(
  behavior: "valid" | "invalid" | "outage",
): OAuthService {
  return {
    scopeMcp: "mcp",
    resourceMetadataUrl: () =>
      "https://ota.example.com/.well-known/oauth-protected-resource/mcp",
    async authenticateMcpToken(_scope, token) {
      if (behavior === "outage") {
        throw new PortError("wrapped", { causes: [errAuthUnavailable] });
      }
      if (behavior === "invalid" || token !== "valid-token") {
        throw new PortError("invalid token");
      }
      return {
        principal: {
          userId: "user-1",
          email: "a@b.c",
          isAdmin: false,
          sessionVersion: 3,
        },
        expiresAtNs: 1_900_000_000_000_000_000n,
      };
    },
  };
}

async function runOAuth(
  behavior: "valid" | "invalid" | "outage",
  token: string,
): Promise<{ response: Response; scope: RequestScope | null }> {
  let seen: RequestScope | null = null;
  const next: Handler = async (_request, scope) => {
    seen = scope;
    return new Response(null, { status: 200 });
  };
  const headers = new Headers();
  if (token !== "") headers.set("Authorization", "Bearer " + token);
  const response = await newOAuthMiddleware(fakeService(behavior))(next)(
    new Request("http://test/mcp", { method: "POST", headers }),
    newRequestScope({ path: "/mcp" }),
  );
  return { response, scope: seen };
}

test("oauth middleware missing token", async () => {
  const { response } = await runOAuth("valid", "");
  assert.equal(response.status, 401);
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  assert.equal(
    challenge.includes(
      'resource_metadata="https://ota.example.com/.well-known/oauth-protected-resource/mcp"',
    ),
    true,
  );
});

test("oauth middleware valid token plants principal and token info", async () => {
  const { response, scope } = await runOAuth("valid", "valid-token");
  assert.equal(response.status, 200);
  assert.equal(scope?.principal?.email, "a@b.c");
  assert.equal(scope?.principal?.userId, "user-1");
  // The streamable transport pins sessions to TokenInfo.UserID.
  assert.equal(scope?.tokenInfo?.userId, "user-1");
  assert.deepEqual(scope?.tokenInfo?.scopes, ["mcp"]);
});

test("oauth middleware rejections carry the discovery challenge", async () => {
  for (const token of [
    "dashboard-token",
    "expired-token",
    "wrong-audience",
    "stale-session-version",
    "unknown-user",
  ]) {
    const { response } = await runOAuth("invalid", token);
    assert.equal(response.status, 401, token);
    assert.equal(
      (response.headers.get("WWW-Authenticate") ?? "").includes(
        "resource_metadata",
      ),
      true,
      token,
    );
  }
});

test("oauth middleware database outage is a bare 500", async () => {
  const { response } = await runOAuth("outage", "valid-token");
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("WWW-Authenticate"), null);
  const body = await response.text();
  assert.equal(body.includes("connection refused"), false);
  assert.equal(body, "could not verify the account against the database\n");
});

test("oauth middleware refuses an expired token from the verifier", async () => {
  const service: OAuthService = {
    scopeMcp: "mcp",
    resourceMetadataUrl: () => "https://ota.example.com/.well-known/x",
    async authenticateMcpToken() {
      return {
        principal: {
          userId: "user-1",
          email: "a@b.c",
          isAdmin: false,
          sessionVersion: 0,
        },
        // Expired in 2001; the middleware must not trust the
        // verifier to have checked.
        expiresAtNs: 1_000_000_000_000_000_000n,
      };
    },
  };
  const response = await newOAuthMiddleware(service)(
    async () => new Response(null, { status: 200 }),
  )(
    new Request("http://test/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer stale-token" },
    }),
    newRequestScope({ path: "/mcp" }),
  );
  assert.equal(response.status, 401);
  assert.equal(
    (response.headers.get("WWW-Authenticate") ?? "").includes(
      "invalid_token",
    ),
    true,
  );
});

test("oauth middleware refuses an under-scoped token", async () => {
  const service: OAuthService = {
    scopeMcp: "mcp",
    resourceMetadataUrl: () => "https://ota.example.com/.well-known/x",
    async authenticateMcpToken() {
      return {
        principal: {
          userId: "user-1",
          email: "a@b.c",
          isAdmin: false,
          sessionVersion: 0,
        },
        expiresAtNs: 1_900_000_000_000_000_000n,
        scopes: ["profile"],
      };
    },
  };
  const response = await newOAuthMiddleware(service)(
    async () => new Response(null, { status: 200 }),
  )(
    new Request("http://test/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer narrow-token" },
    }),
    newRequestScope({ path: "/mcp" }),
  );
  assert.equal(response.status, 403);
  assert.equal(
    (response.headers.get("WWW-Authenticate") ?? "").includes(
      "insufficient_scope",
    ),
    true,
  );
});
