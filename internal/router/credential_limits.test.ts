// Unauthenticated credential endpoints bound body size and arrival
// time (hardening divergence from Go, which bounds only /auth/*
// arrival). The handler reads the whole body; an oversized body must
// error instead of arriving whole.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthHandler } from "../handlers/dashboard/auth_handler.ts";
import type { Handler } from "../middleware/http.ts";
import type { OAuthHandler } from "../oauth/handler.ts";
import { newRouter } from "./router.ts";
import { makeContainer, setupConfig } from "./test_helpers.ts";
import { newRequestScope } from "../middleware/http.ts";
import { decodeRawTargetPath } from "./router.ts";

const readingHandler: Handler = async (request) => {
  try {
    const body = await new Response(request.body).text();
    return new Response("read " + body.length, { status: 200 });
  } catch {
    return new Response("too large", { status: 413 });
  }
};

async function post(
  router: ReturnType<typeof newRouter>,
  target: string,
  size: number,
): Promise<Response> {
  const request = new Request("http://test" + target, {
    method: "POST",
    body: "x".repeat(size),
    headers: { "Content-Type": "application/json" },
  });
  const { path, rawQuery } = decodeRawTargetPath(request, target);
  const scope = newRequestScope({
    path,
    rawQuery,
    rawTarget: target,
    peerAddress: "203.0.113.9:51234",
    getenv: () => "",
    logger: {
      printf() {},
      fatalf(format: string): never {
        throw new Error(format);
      },
    },
  });
  return router.serve(request, scope);
}

test("credential endpoints refuse oversized bodies", async () => {
  setupConfig({ BASE_URL: "https://ota.example.com" });
  const router = newRouter(
    makeContainer({
      authHandler: {
        loginHandler: readingHandler,
        refreshTokenHandler: readingHandler,
      } as unknown as AuthHandler,
      oauthHandler: {
        protectedResourceMetadata: readingHandler,
        authorizationServerMetadata: readingHandler,
        registerClient: readingHandler,
        token: readingHandler,
        authorize: readingHandler,
        consent: readingHandler,
      } as unknown as OAuthHandler,
    }),
  );
  assert.equal((await post(router, "/auth/login", 1024)).status, 200);
  assert.equal((await post(router, "/auth/login", 128 * 1024)).status, 413);
  assert.equal((await post(router, "/auth/refreshToken", 128 * 1024)).status, 413);
  assert.equal((await post(router, "/oauth/token", 1024)).status, 200);
  assert.equal((await post(router, "/oauth/token", 512 * 1024)).status, 413);
  assert.equal((await post(router, "/oauth/register", 512 * 1024)).status, 413);
});
