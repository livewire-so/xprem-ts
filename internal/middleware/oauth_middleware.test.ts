// Port of internal/middleware/oauth_middleware_test.go, against the
// real OAuth service: tokens are minted by issueAccessToken and
// verified by authenticateMcpToken, the middleware contract is the
// Go test's.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { generateJWTToken } from "../crypto/jwt.ts";
import { OAuthService } from "../oauth/service.ts";
import {
  issueAccessToken,
  marshalMcpClaims,
  McpClaims,
  resourceUrl,
} from "../oauth/token.ts";
import { User } from "../repository/user_postgres.ts";
import { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import { FakeClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { newOAuthMiddleware } from "./oauth_middleware.ts";
import {
  newRequestScope,
  type Handler,
  type RequestScope,
} from "./http.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const NOW_NS = 1_767_225_600_000_000_000n;

beforeEach(() => {
  resetConfigForTest();
  initConfigDefaults((key) =>
    key === "BASE_URL" ? "https://ota.example.com" : "",
  );
});

function fakeService(behavior: "valid" | "outage"): OAuthService {
  return new OAuthService(
    {
      insertOAuthClient: async () => undefined,
      getOAuthClient: async () => {
        throw new PortError("not found");
      },
    },
    {
      insertOAuthAuthorizationCode: async () => undefined,
      consumeOAuthAuthorizationCode: async () => {
        throw new PortError("not found");
      },
      deleteExpiredOAuthAuthorizationCodes: async () => undefined,
    },
    null,
    {
      getUserById: async () => {
        if (behavior === "outage") {
          throw new PortError("connection refused");
        }
        return new User({
          id: USER_ID,
          email: "a@b.c",
          enabled: true,
          sessionVersion: 3,
        });
      },
      bumpUserSessionVersion: async () => undefined,
    },
    { clock: new FakeClock({ wallNs: NOW_NS }), secret: "test-secret" },
  );
}

async function validToken(service: OAuthService): Promise<string> {
  return issueAccessToken(
    service,
    new DashboardPrincipal({
      userId: USER_ID,
      email: "a@b.c",
      sessionVersion: 3,
    }),
  );
}

async function runOAuth(
  behavior: "valid" | "outage",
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
    newRequestScope({ path: "/mcp", clock: new FakeClock({ wallNs: NOW_NS }) }),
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
  const token = await validToken(fakeService("valid"));
  const { response, scope } = await runOAuth("valid", token);
  assert.equal(response.status, 200);
  assert.equal(scope?.principal?.email, "a@b.c");
  assert.equal(scope?.principal?.userId, USER_ID);
  // The streamable transport pins sessions to TokenInfo.UserID.
  assert.equal(scope?.tokenInfo?.userId, USER_ID);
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
    const { response } = await runOAuth("valid", token);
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
  const token = await validToken(fakeService("valid"));
  const { response } = await runOAuth("outage", token);
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("WWW-Authenticate"), null);
  const body = await response.text();
  assert.equal(body.includes("connection refused"), false);
  assert.equal(body, "could not verify the account against the database\n");
});

test("oauth middleware refuses an expired token", async () => {
  const service = fakeService("valid");
  const token = await generateJWTToken(
    service.secret,
    marshalMcpClaims(
      new McpClaims({
        subject: "mcp",
        audience: [resourceUrl()],
        // Expired in 2001; the verifier must not accept it.
        expiresAt: 1_000_000_000_000_000_000n,
        issuedAt: 999_000_000_000_000_000n,
        userId: USER_ID,
        sessionVersion: 3,
        scope: "mcp",
      }),
    ),
  );
  const { response } = await runOAuth("valid", token);
  assert.equal(response.status, 401);
  assert.equal(
    (response.headers.get("WWW-Authenticate") ?? "").includes(
      "invalid_token",
    ),
    true,
  );
});

test("oauth middleware refuses an under-scoped token", async () => {
  const service = fakeService("valid");
  const token = await generateJWTToken(
    service.secret,
    marshalMcpClaims(
      new McpClaims({
        subject: "mcp",
        audience: [resourceUrl()],
        expiresAt: NOW_NS + 3_600_000_000_000n,
        issuedAt: NOW_NS,
        userId: USER_ID,
        sessionVersion: 3,
        scope: "profile",
      }),
    ),
  );
  const { response } = await runOAuth("valid", token);
  assert.equal(response.status, 401);
  assert.equal(
    (response.headers.get("WWW-Authenticate") ?? "").includes(
      "invalid_token",
    ),
    true,
  );
});
