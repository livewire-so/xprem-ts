// Judge tests for body_limit_middleware.ts (no Go test file): Go
// http.MaxBytesReader semantics — prefix up to the limit, then
// "http: request body too large"; a lower inner limit never raises the
// outer one.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  errRequestBodyTooLarge,
  newBodyLimitMiddleware,
} from "./body_limit_middleware.ts";
import { newRequestScope, type Handler } from "./http.ts";

async function runBodyLimit(
  limit: bigint,
  body: string,
): Promise<{ status: number; read: string; error: unknown }> {
  let read = "";
  let error: unknown = null;
  const next: Handler = async (request) => {
    try {
      read = await new Response(request.body).text();
    } catch (err) {
      error = err;
    }
    return new Response(null, { status: 200 });
  };
  const response = await newBodyLimitMiddleware(limit)(next)(
    new Request("http://test/api/me", { method: "POST", body }),
    newRequestScope({ path: "/api/me" }),
  );
  return { status: response.status, read, error };
}

test("body at the limit passes whole", async () => {
  const { read, error } = await runBodyLimit(5n, "12345");
  assert.equal(read, "12345");
  assert.equal(error, null);
});

test("body over the limit errors after the in-limit prefix", async () => {
  let prefix = "";
  let error: unknown = null;
  const next: Handler = async (request) => {
    const reader = (request.body as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        prefix += new TextDecoder().decode(value);
      }
    } catch (err) {
      error = err;
    }
    return new Response(null, { status: 200 });
  };
  await newBodyLimitMiddleware(5n)(next)(
    new Request("http://test/api/me", { method: "POST", body: "123456789" }),
    newRequestScope({ path: "/api/me" }),
  );
  assert.equal(prefix, "12345");
  assert.equal(error, errRequestBodyTooLarge);
});

test("a lower inner limit applies, a higher one does not raise the outer", async () => {
  const read = async (request: Request): Promise<string> =>
    new Response(request.body).text();
  let innerError: unknown = null;
  const handler: Handler = async (request) => {
    try {
      await read(request);
    } catch (err) {
      innerError = err;
    }
    return new Response(null, { status: 200 });
  };
  // Outer 5, inner 100: still trips at 5.
  await newBodyLimitMiddleware(5n)(newBodyLimitMiddleware(100n)(handler))(
    new Request("http://test/api/me", { method: "POST", body: "123456789" }),
    newRequestScope({ path: "/api/me" }),
  );
  assert.equal(innerError, errRequestBodyTooLarge);
});

test("no body passes through", async () => {
  const next: Handler = async () => new Response(null, { status: 204 });
  const response = await newBodyLimitMiddleware(5n)(next)(
    new Request("http://test/api/me"),
    newRequestScope({ path: "/api/me" }),
  );
  assert.equal(response.status, 204);
});

test("wrapped request drops the stale Content-Length", async () => {
  let seen: string | null = "unset";
  const next: Handler = async (request) => {
    seen = request.headers.get("Content-Length");
    await new Response(request.body).text();
    return new Response(null, { status: 200 });
  };
  await newBodyLimitMiddleware(100n)(next)(
    new Request("http://test/api/me", {
      method: "POST",
      body: "12345",
      headers: { "Content-Length": "5" },
    }),
    newRequestScope({ path: "/api/me" }),
  );
  assert.equal(seen, null);
});
