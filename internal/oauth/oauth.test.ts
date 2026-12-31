// Judge tests adapted from handler_test.go / authorize_test.go /
// token_test.go, plus fail-closed extras (PKCE burn, replay).

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { base64RawUrlEncode } from "../gostd/encoding_base64.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { ErrResourceNotFound } from "../repository/errors.ts";
import { OAuthClient } from "../repository/oauth_client_postgres.ts";
import { OAuthAuthorizationCode } from "../repository/oauth_code_postgres.ts";
import { RefreshToken } from "../repository/refresh_token_postgres.ts";
import { User } from "../repository/user_postgres.ts";
import { FakeClock } from "../types/clock.ts";
import { errorsIs } from "../types/errors.ts";
import {
  createAuthorizationCode,
  denyAuthorization,
  errInvalidAuthorizationRequest,
  validateAuthorizationRequest,
  AuthorizationRequest,
} from "./authorize.ts";
import { OAuthHandler } from "./handler.ts";
import { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import {
  errInvalidClientMetadata,
  OAuthService,
  validateRedirectUri,
} from "./service.ts";
import {
  authenticateMcpToken,
  errInvalidGrant,
  exchangeAuthorizationCode,
  issueAccessToken,
  marshalMcpClaims,
  McpClaims,
  refreshAccessToken,
  ExchangeAuthorizationCodeRequest,
} from "./token.ts";

const NOW_NS = 1_767_225_600_000_000_000n;
const USER_ID = "11111111-1111-4111-8111-111111111111";
const VERIFIER = "a".repeat(43);
const CHALLENGE = base64RawUrlEncode(sha256(utf8Bytes(VERIFIER)));

let uuidCounter = 0;
function fakeRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  uuidCounter++;
  bytes[0] = uuidCounter;
  bytes[1] = uuidCounter >> 8;
  for (let i = 2; i < length; i++) bytes[i] = i * 7 + uuidCounter;
  return bytes;
}

class FakeRepos {
  clients = new Map<string, OAuthClient>();
  codes = new Map<string, OAuthAuthorizationCode>();
  refresh = new Map<string, RefreshToken>();
  users = new Map<string, User>();
  bumped: string[] = [];
  clock = new FakeClock({ wallNs: NOW_NS, monotonicNs: 0n });

  service(): OAuthService {
    const repos = this;
    return new OAuthService(
      {
        insertOAuthClient: async (_ctx, params) => {
          repos.clients.set(params.id, new OAuthClient(params));
        },
        getOAuthClient: async (_ctx, id) => {
          const client = repos.clients.get(id);
          if (!client) throw new ErrResourceNotFound({ resource: "OAuthClient", identifier: id });
          return client;
        },
      },
      {
        insertOAuthAuthorizationCode: async (_ctx, params) => {
          repos.codes.set(params.id, new OAuthAuthorizationCode(params));
        },
        consumeOAuthAuthorizationCode: async (_ctx, id) => {
          const code = repos.codes.get(id);
          if (!code || code.expiresAt <= repos.clock.nowWallNs()) {
            repos.codes.delete(id);
            throw new ErrResourceNotFound({ resource: "OAuthAuthorizationCode", identifier: id });
          }
          repos.codes.delete(id);
          return code;
        },
        deleteExpiredOAuthAuthorizationCodes: async () => undefined,
      },
      {
        insertRefreshToken: async (_ctx, params) => {
          repos.refresh.set(params.id, new RefreshToken(params));
        },
        rotateRefreshToken: async (_ctx, params) => {
          const old = repos.refresh.get(params.oldId);
          if (!old || old.usedAt !== null || old.expiresAt <= repos.clock.nowWallNs()) {
            throw new ErrResourceNotFound({ resource: "RefreshToken", identifier: params.oldId });
          }
          old.usedAt = repos.clock.nowWallNs();
          old.replacedBy = params.newId;
          const next = new RefreshToken({
            id: params.newId,
            userId: old.userId,
            familyId: old.familyId,
            expiresAt: params.expiresAt,
          });
          repos.refresh.set(next.id, next);
          return next;
        },
        getRefreshToken: async (_ctx, id, grace) => {
          const token = repos.refresh.get(id);
          if (!token) throw new ErrResourceNotFound({ resource: "RefreshToken", identifier: id });
          const copy = new RefreshToken(token);
          copy.usedRecently =
            token.usedAt !== null &&
            repos.clock.nowWallNs() - token.usedAt <= grace;
          return copy;
        },
        deleteRefreshTokenFamily: async (_ctx, familyId) => {
          for (const [id, token] of repos.refresh) {
            if (token.familyId === familyId) repos.refresh.delete(id);
          }
        },
        deleteExpiredRefreshTokens: async () => undefined,
      },
      {
        getUserById: async (_ctx, id) => {
          const user = repos.users.get(id);
          if (!user) throw new ErrResourceNotFound({ resource: "User", identifier: id });
          return user;
        },
        bumpUserSessionVersion: async (_ctx, id) => {
          repos.bumped.push(id);
          const user = repos.users.get(id);
          if (user) user.sessionVersion++;
        },
      },
      { clock: repos.clock, randomBytes: fakeRandomBytes, secret: "test-secret" },
    );
  }
}

function setup(): { repos: FakeRepos; service: OAuthService; handler: OAuthHandler } {
  const repos = new FakeRepos();
  repos.users.set(
    USER_ID,
    new User({ id: USER_ID, email: "a@example.com", enabled: true, sessionVersion: 3 }),
  );
  const service = repos.service();
  return { repos, service, handler: new OAuthHandler(service, null) };
}

const ctx = (principal: DashboardPrincipal | null = null): ServiceContext => ({
  principal,
  signal: new AbortController().signal,
  peerAddress: "127.0.0.1:1234",
  getenv: () => "",
});

beforeEach(() => {
  resetConfigForTest();
  initConfigDefaults((key) =>
    key === "BASE_URL" ? "https://example.com" : "",
  );
});

test("redirect URI validation table", () => {
  const ok = [
    "https://client.example/callback",
    "myapp://callback",
    "com.example.app:/oauth2redirect",
    "http://localhost:8080/cb",
    "http://127.0.0.1/cb",
    "http://[::1]:9/cb",
  ];
  for (const uri of ok) validateRedirectUri(uri);
  const bad = [
    "",
    "http://client.example/cb",
    "/relative",
    "https://client.example/cb#frag",
    "javascript:alert(1)",
    "javascript://x/%0aalert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "custom:opaque",
  ];
  for (const uri of bad) {
    assert.throws(
      () => validateRedirectUri(uri),
      (err: unknown) => errorsIs(err, errInvalidClientMetadata),
      uri,
    );
  }
});

test("register, authorize, consent, exchange, refresh, replay", async () => {
  const { repos, service, handler } = setup();
  const register = await handler.registerClient(
    new Request("https://example.com/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Test Client",
        redirect_uris: ["https://client.example/callback"],
      }),
    }),
    ctx(),
  );
  assert.equal(register.status, 201);
  const registered = (await register.json()) as Record<string, unknown>;
  const clientId = registered["client_id"] as string;
  assert.equal(registered["client_name"], "Test Client");
  assert.equal(registered["token_endpoint_auth_method"], "none");

  const authorizeUrl =
    "https://example.com/oauth/authorize?client_id=" + clientId +
    "&redirect_uri=" + encodeURIComponent("https://client.example/callback") +
    "&response_type=code&code_challenge=" + CHALLENGE +
    "&code_challenge_method=S256&scope=mcp&state=xyz";
  const authorize = await handler.authorize(new Request(authorizeUrl), ctx());
  assert.equal(authorize.status, 302);
  const location = authorize.headers.get("location") ?? "";
  assert.match(location, /^https:\/\/example\.com\/dashboard\/oauth\/consent\?/);
  assert.match(location, /client_name=Test\+Client/);
  assert.match(location, /state=xyz/);

  const principal = new DashboardPrincipal({
    userId: USER_ID, email: "a@example.com", sessionVersion: 3,
  });
  const form = new URLSearchParams({
    decision: "approve",
    client_id: clientId,
    redirect_uri: "https://client.example/callback",
    response_type: "code",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    scope: "mcp",
    state: "xyz",
  });
  const consent = await handler.consent(
    new Request("https://example.com/dashboard/oauth/consent", {
      method: "POST",
      body: form,
    }),
    ctx(principal),
  );
  assert.equal(consent.status, 200);
  const { redirectUrl } = (await consent.json()) as { redirectUrl: string };
  const code = new URL(redirectUrl).searchParams.get("code") ?? "";
  assert.ok(code);
  assert.equal(new URL(redirectUrl).searchParams.get("state"), "xyz");

  // Wrong verifier burns the code.
  const tokenForm = (verifier: string) =>
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      code_verifier: verifier,
    });
  const badExchange = await handler.token(
    new Request("https://example.com/oauth/token", {
      method: "POST",
      body: tokenForm("b".repeat(43)),
    }),
    ctx(),
  );
  assert.equal(badExchange.status, 400);
  assert.equal(badExchange.headers.get("cache-control"), "no-store");
  assert.equal(((await badExchange.json()) as Record<string, unknown>)["error"], "invalid_grant");
  // Burned: even the right verifier now fails.
  const burned = await handler.token(
    new Request("https://example.com/oauth/token", {
      method: "POST",
      body: tokenForm(VERIFIER),
    }),
    ctx(),
  );
  assert.equal(burned.status, 400);

  // Fresh code, correct exchange.
  const redirect2 = await createAuthorizationCode(
    service,
    ctx().signal,
    USER_ID,
    new AuthorizationRequest({
      clientId,
      redirectUri: "https://client.example/callback",
      responseType: "code",
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
    }),
  );
  const code2 = new URL(redirect2).searchParams.get("code") ?? "";
  const exchange = await exchangeAuthorizationCode(
    service,
    ctx().signal,
    new ExchangeAuthorizationCodeRequest({
      code: code2,
      clientId,
      redirectUri: "https://client.example/callback",
      codeVerifier: VERIFIER,
    }),
  );
  assert.equal(exchange.expiresIn, 3600n);
  assert.equal(exchange.scope, "mcp");

  const authenticated = await authenticateMcpToken(
    service,
    ctx().signal,
    exchange.accessToken,
  );
  assert.equal(authenticated.principal.userId, USER_ID);

  // Refresh rotates; racing reuse within grace returns successor;
  // replay after grace revokes family + bumps session version.
  const refreshed = await refreshAccessToken(service, ctx().signal, exchange.refreshToken);
  assert.notEqual(refreshed.refreshToken, exchange.refreshToken);
  const raced = await refreshAccessToken(service, ctx().signal, exchange.refreshToken);
  assert.ok(raced.accessToken);
  repos.clock.advance(31_000_000_000n);
  await assert.rejects(
    refreshAccessToken(service, ctx().signal, exchange.refreshToken),
    (err: unknown) => errorsIs(err, errInvalidGrant),
  );
  assert.deepEqual(repos.bumped, [USER_ID]);
  assert.equal(repos.refresh.size, 0);
});

test("authorize rejects plain PKCE, bad scope/resource, unregistered redirect", async () => {
  const { service } = setup();
  const client = await service.registerClient(ctx().signal, "C", [
    "https://client.example/callback",
  ]);
  const base = {
    clientId: client.id,
    redirectUri: "https://client.example/callback",
    responseType: "code",
    codeChallenge: CHALLENGE,
    codeChallengeMethod: "S256",
  };
  for (const patch of [
    { codeChallengeMethod: "plain" },
    { codeChallenge: "short" },
    { scope: "admin" },
    { resource: "https://other.example/mcp" },
    { redirectUri: "https://evil.example/callback" },
    { responseType: "token" },
    { clientId: "not-a-uuid" },
  ]) {
    await assert.rejects(
      validateAuthorizationRequest(
        service,
        ctx().signal,
        new AuthorizationRequest({ ...base, ...patch }),
      ),
      (err: unknown) => errorsIs(err, errInvalidAuthorizationRequest),
    );
  }
  const denied = await denyAuthorization(
    service,
    ctx().signal,
    new AuthorizationRequest({ ...base, state: "s1" }),
  );
  assert.match(denied, /error=access_denied/);
  assert.match(denied, /state=s1/);
});

test("consent without principal is 401; metadata and CORS", async () => {
  const { handler } = setup();
  const consent = await handler.consent(
    new Request("https://example.com/x", { method: "POST", body: "decision=approve" }),
    ctx(null),
  );
  assert.equal(consent.status, 401);

  const metadata = await handler.protectedResourceMetadata();
  const body = (await metadata.json()) as Record<string, unknown>;
  assert.equal(body["resource"], "https://example.com/mcp");
  assert.deepEqual(body["authorization_servers"], ["https://example.com"]);

  const cors = handler.withCors(async () => new Response("ok"));
  const preflight = await cors(
    new Request("https://example.com/oauth/token", { method: "OPTIONS" }),
    ctx(),
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
});

test("claims marshal order and dashboard token rejected as refresh", async () => {
  const { service } = setup();
  assert.equal(
    marshalMcpClaims(
      new McpClaims({
        subject: "mcp",
        audience: ["https://example.com/mcp"],
        expiresAt: NOW_NS + 3_600_000_000_000n,
        issuedAt: NOW_NS,
        userId: USER_ID,
        sessionVersion: 3,
        scope: "mcp",
      }),
    ),
    `{"sub":"mcp","aud":"https://example.com/mcp","exp":${NOW_NS / 1_000_000_000n + 3600n},"iat":${NOW_NS / 1_000_000_000n},"userId":"${USER_ID}","sv":3,"scope":"mcp"}`,
  );
  const access = await issueAccessToken(
    service,
    new DashboardPrincipal({ userId: USER_ID, sessionVersion: 3 }),
  );
  await assert.rejects(
    refreshAccessToken(service, ctx().signal, access),
    (err: unknown) => errorsIs(err, errInvalidGrant),
  );
  // Disabled user: access token no longer authenticates.
  const { repos, service: service2 } = setup();
  const token2 = await issueAccessToken(
    service2,
    new DashboardPrincipal({ userId: USER_ID, sessionVersion: 3 }),
  );
  const user = repos.users.get(USER_ID);
  if (user) user.enabled = false;
  await assert.rejects(authenticateMcpToken(service2, ctx().signal, token2));
});

test("double-rotation replay within grace revokes family and bumps", async () => {
  const { repos, service } = setup();
  const client = await service.registerClient(ctx().signal, "C", [
    "https://client.example/callback",
  ]);
  const redirect = await createAuthorizationCode(
    service,
    ctx().signal,
    USER_ID,
    new AuthorizationRequest({
      clientId: client.id,
      redirectUri: "https://client.example/callback",
      responseType: "code",
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
    }),
  );
  const code = new URL(redirect).searchParams.get("code") ?? "";
  const exchange = await exchangeAuthorizationCode(
    service,
    ctx().signal,
    new ExchangeAuthorizationCodeRequest({
      code,
      clientId: client.id,
      redirectUri: "https://client.example/callback",
      codeVerifier: VERIFIER,
    }),
  );
  // A -> B -> C, all inside the grace window. Reusing A now finds
  // its successor B already used: that is a replay, not a race.
  const second = await refreshAccessToken(
    service,
    ctx().signal,
    exchange.refreshToken,
  );
  await refreshAccessToken(service, ctx().signal, second.refreshToken);
  await assert.rejects(
    refreshAccessToken(service, ctx().signal, exchange.refreshToken),
    (err: unknown) => errorsIs(err, errInvalidGrant),
  );
  assert.deepEqual(repos.bumped, [USER_ID]);
  assert.equal(repos.refresh.size, 0);
});

test("register trailing garbage, null body, [null] redirect uris", async () => {
  const { handler } = setup();
  const trailing = await handler.registerClient(
    new Request("https://example.com/oauth/register", {
      method: "POST",
      body:
        '{"client_name":"T","redirect_uris":["https://client.example/cb"]} garbage',
    }),
    ctx(),
  );
  assert.equal(trailing.status, 201);

  // JSON null is the zero struct: registration then fails metadata
  // validation, not JSON parsing.
  const nullBody = await handler.registerClient(
    new Request("https://example.com/oauth/register", {
      method: "POST",
      body: "null",
    }),
    ctx(),
  );
  assert.equal(nullBody.status, 400);
  assert.doesNotMatch(await nullBody.text(), /not valid JSON/);

  // [null] decodes to [""] and fails redirect validation the same way.
  const nullUri = await handler.registerClient(
    new Request("https://example.com/oauth/register", {
      method: "POST",
      body: '{"client_name":"T","redirect_uris":[null]}',
    }),
    ctx(),
  );
  assert.equal(nullUri.status, 400);
  assert.doesNotMatch(await nullUri.text(), /not valid JSON/);
});

test("form content-type respected, query errors 400, stateless consent 401", async () => {
  const { handler } = setup();
  // A text/plain body is not PostForm: grant_type reads empty.
  const plain = await handler.token(
    new Request("https://example.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "grant_type=refresh_token&refresh_token=x",
    }),
    ctx(),
  );
  assert.equal(plain.status, 400);
  const plainBody = (await plain.json()) as Record<string, unknown>;
  assert.equal(plainBody["error"], "unsupported_grant_type");
  assert.equal(
    plainBody["error_description"],
    "supported grant types are authorization_code and refresh_token",
  );

  const badQuery = await handler.authorize(
    new Request("https://example.com/oauth/authorize?client_id=%zz"),
    ctx(),
  );
  assert.equal(badQuery.status, 400);

  const stateless = await handler.consent(
    new Request("https://example.com/dashboard/oauth/consent", {
      method: "POST",
      body: new URLSearchParams({ decision: "approve" }),
    }),
    ctx(new DashboardPrincipal({ userId: "" })),
  );
  assert.equal(stateless.status, 401);
});
