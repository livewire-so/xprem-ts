// Port of internal/middleware/request_meta_middleware_test.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import { metaFromContext, RequestMeta } from "../auditlog/auditlog.ts";
import { requestMetaMiddleware } from "./request_meta_middleware.ts";
import {
  newRequestScope,
  type Handler,
  type RequestScope,
} from "./http.ts";

test("request meta middleware stamps context", async () => {
  const seen: { meta: RequestMeta | null } = { meta: null };
  const next: Handler = async (_request, scope: RequestScope) => {
    seen.meta = scope.requestMeta;
    return new Response(null, { status: 200 });
  };
  await requestMetaMiddleware(next)(
    new Request("http://test/api/settings", {
      headers: { "User-Agent": "test-agent/1.0" },
    }),
    newRequestScope({
      path: "/api/settings",
      peerAddress: "203.0.113.9:51234",
      getenv: () => "",
    }),
  );
  assert.equal(seen.meta?.ip, "203.0.113.9");
  assert.equal(seen.meta?.userAgent, "test-agent/1.0");
});

test("meta from context outside a request is zero", () => {
  const meta = metaFromContext({ signal: new AbortController().signal });
  assert.equal(meta.ip, "");
  assert.equal(meta.userAgent, "");
});

test("unparseable peer stamps no ip", async () => {
  const seen: { meta: RequestMeta | null } = { meta: null };
  const next: Handler = async (_request, scope: RequestScope) => {
    seen.meta = scope.requestMeta;
    return new Response(null, { status: 200 });
  };
  await requestMetaMiddleware(next)(
    new Request("http://test/api/settings"),
    newRequestScope({ peerAddress: null, getenv: () => "" }),
  );
  assert.equal(seen.meta?.ip, "");
});
