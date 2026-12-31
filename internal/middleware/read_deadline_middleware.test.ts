// Port of internal/middleware/read_deadline_middleware_test.go. The Go
// test runs against a real server because the deadline lives on the
// connection; here the deadline bounds the body stream, so a stalling
// stream is the same fixture.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newReadDeadlineMiddleware } from "./read_deadline_middleware.ts";
import { newRequestScope, type Handler } from "./http.ts";

function stallingBody(): ReadableStream<Uint8Array> {
  let sentFirst = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(new TextEncoder().encode("{"));
      }
      // Then never send the rest, the way a slowloris client does.
    },
  });
}

async function readAll(request: Request): Promise<string> {
  return new Response(request.body).text();
}

test("read deadline refuses a body that never arrives", async () => {
  let readError: unknown = null;
  const next: Handler = async (request) => {
    try {
      await readAll(request);
    } catch (err) {
      readError = err;
    }
    return new Response(null, { status: 200 });
  };
  const request = new Request("http://test/v1/logs", {
    method: "POST",
    body: stallingBody(),
    // Node fetch requires duplex for stream bodies.
    duplex: "half",
  } as RequestInit);
  const start = Date.now();
  await newReadDeadlineMiddleware(150_000_000n)(next)(
    request,
    newRequestScope({ path: "/v1/logs" }),
  );
  assert.notEqual(readError, null);
  assert.equal(Date.now() - start < 2000, true);
});

test("read deadline lets a normal body through", async () => {
  let seen = "";
  const next: Handler = async (request) => {
    seen = await readAll(request);
    return new Response(null, { status: 200 });
  };
  const response = await newReadDeadlineMiddleware(5_000_000_000n)(next)(
    new Request("http://test/v1/logs", {
      method: "POST",
      body: '{"resourceLogs":[]}',
      headers: { "Content-Type": "application/json" },
    }),
    newRequestScope({ path: "/v1/logs" }),
  );
  assert.equal(response.status, 200);
  assert.equal(seen, '{"resourceLogs":[]}');
});

test("read deadline is silent where it cannot apply", async () => {
  const next: Handler = async () => new Response(null, { status: 202 });
  const response = await newReadDeadlineMiddleware(1_000_000_000n)(next)(
    new Request("http://test/v1/logs", { method: "POST" }),
    newRequestScope({ path: "/v1/logs" }),
  );
  assert.equal(response.status, 202);
});

test("read deadline cancels an unread body when the handler returns", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() {
      cancelled = true;
    },
  });
  const next: Handler = async () => new Response(null, { status: 200 });
  const response = await newReadDeadlineMiddleware(5_000_000_000n)(next)(
    new Request("http://test/v1/logs", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit),
    newRequestScope({ path: "/v1/logs" }),
  );
  assert.equal(response.status, 200);
  // Cancellation propagates asynchronously through the stream chain.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cancelled, true);
});

test("read deadline does not accumulate abort listeners per chunk", async () => {
  const { getEventListeners } = (await import("node:events")) as unknown as {
    getEventListeners: (target: EventTarget, type: string) => unknown[];
  };
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunks++;
      if (chunks > 50) {
        controller.close();
      } else {
        controller.enqueue(new TextEncoder().encode("x"));
      }
    },
  });
  let listenersDuringRead = -1;
  const next: Handler = async (request, scope) => {
    const text = await readAll(request);
    assert.equal(text.length, 50);
    listenersDuringRead = getEventListeners(scope.signal, "abort").length;
    return new Response(null, { status: 200 });
  };
  await newReadDeadlineMiddleware(5_000_000_000n)(next)(
    new Request("http://test/v1/logs", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit),
    newRequestScope({ path: "/v1/logs" }),
  );
  assert.equal(listenersDuringRead, 0);
});
