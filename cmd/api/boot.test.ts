import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { createApp, UNKNOWN_REQUEST_CONTEXT } from "./boot.ts";
import type { CompositionRoot, RequestContext } from "./boot.ts";
import { newBodyLimitMiddleware } from "../../internal/middleware/body_limit_middleware.ts";
import { newRequestScope } from "../../internal/middleware/http.ts";
import { newReadDeadlineMiddleware } from "../../internal/middleware/read_deadline_middleware.ts";
import { startServer } from "./main.ts";

const ctx = (rawTarget: string | null): RequestContext => ({
  rawTarget,
  peerAddress: "127.0.0.1:1234",
  httpVersion: "HTTP/1.1",
});

function pendingApp() {
  return createApp(() => new Promise<CompositionRoot>(() => undefined));
}

test("boot probes judge on the raw target, ServeMux-cleaned", async () => {
  const app = pendingApp();
  const hc = await app.fetch(new Request("http://x/hc"), ctx("/hc"));
  assert.equal(hc.status, 200);
  // /./hc is not /hc to Go's boot ServeMux: it 301s to the cleaned
  // path. A normalized Request.url would hide this entirely.
  const dot = await app.fetch(new Request("http://x/hc"), ctx("/./hc"));
  assert.equal(dot.status, 301);
  assert.equal(dot.headers.get("location"), "/hc");
  const dbl = await app.fetch(
    new Request("http://x/hc"),
    ctx("//hc?probe=1"),
  );
  assert.equal(dbl.status, 301);
  assert.equal(dbl.headers.get("location"), "/hc?probe=1");
  const ready = await app.fetch(new Request("http://x/ready"), ctx("/ready"));
  assert.equal(ready.status, 503);
  assert.equal(ready.headers.get("retry-after"), "15");
  const encoded = await app.fetch(
    new Request("http://x/hc"),
    ctx("/%68c"),
  );
  assert.equal(encoded.status, 200);
});

test("boot redirect escapes decoded markup and controls (no reflected XSS)", async () => {
  const app = pendingApp();
  // Decoded path: /./"><svg onload=alert(1)> -- the cleaned form must
  // reach neither the Location header nor the HTML body verbatim.
  const res = await app.fetch(
    new Request("http://x/hc"),
    ctx("/./%22%3E%3Csvg%20onload=alert(1)%3E?x=1&y=2"),
  );
  assert.equal(res.status, 301);
  const location = res.headers.get("location") ?? "";
  assert.ok(!location.includes('"'), location);
  assert.ok(!location.includes("<"), location);
  const body = await res.text();
  assert.ok(!body.includes("<svg"), body);
  assert.ok(body.includes("&amp;y=2"), body);
  // Decoded CRLF must not split the Location header or throw.
  const crlf = await app.fetch(
    new Request("http://x/hc"),
    ctx("/./%0d%0aSet-Cookie:%20evil"),
  );
  assert.equal(crlf.status, 301);
  assert.ok(!(crlf.headers.get("location") ?? "").includes("\r"));
  assert.equal(crlf.headers.get("set-cookie"), null);
});

test("boot handler without raw target uses normalized path (edge)", async () => {
  const app = pendingApp();
  const res = await app.fetch(
    new Request("http://x/hc"),
    UNKNOWN_REQUEST_CONTEXT,
  );
  assert.equal(res.status, 200);
});

test("root handler receives context; sync throw becomes rejection", async () => {
  let seen: RequestContext | null = null;
  const app = createApp(async () => ({
    handler: (_req, context) => {
      seen = context;
      throw new Error("sync boom");
    },
    cleanup: async () => undefined,
  }));
  await app.ready;
  await assert.rejects(
    app.fetch(new Request("http://x/"), ctx("/a?b=1")),
    /sync boom/,
  );
  assert.deepEqual(seen, ctx("/a?b=1"));
});

test("drain during init still cleans up the arriving root", async () => {
  let resolveInit: (root: CompositionRoot) => void = () => undefined;
  let cleaned = false;
  const app = createApp(
    () =>
      new Promise<CompositionRoot>((resolve) => {
        resolveInit = resolve;
      }),
  );
  app.beginDrain();
  const shutdown = app.shutdown();
  resolveInit({
    handler: async () => new Response("ok"),
    cleanup: async () => {
      cleaned = true;
    },
  });
  await shutdown;
  assert.equal(cleaned, true);
  // Fetch stayed on the boot shape throughout the drain.
  const res = await app.fetch(new Request("http://x/ready"), ctx("/ready"));
  assert.equal(res.status, 503);
});

interface RawResult {
  status: number;
  location: string | null;
  body: string;
}

function rawRequest(
  port: number,
  path: string,
  method = "GET",
): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            location: (res.headers.location as string) ?? null,
            body,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("node entry: raw target, absolute-form, OPTIONS *, bad escape", async () => {
  const started = startServer({
    env: { port: "0", bindAddress: "127.0.0.1", preDotenvEnv: {} },
    init: () => new Promise<CompositionRoot>(() => undefined),
    drainDeadlineMs: 200,
  });
  try {
    await new Promise<void>((resolve) =>
      started.server.once("listening", resolve),
    );
    const address = started.server.address();
    assert.ok(address !== null && typeof address === "object");
    const port = address.port;

    const dot = await rawRequest(port, "/./hc");
    assert.equal(dot.status, 301);
    assert.equal(dot.location, "/hc");

    const absolute = await rawRequest(port, "http://example.com/hc");
    assert.equal(absolute.status, 200);

    const options = await rawRequest(port, "*", "OPTIONS");
    assert.equal(options.status, 301);
    assert.equal(options.location, "/*");

    const badEscape = await rawRequest(port, "/%zz");
    assert.equal(badEscape.status, 400);
  } finally {
    await started.close();
  }
});

test("node entry: IPv6 bind address serves probes", async () => {
  const started = startServer({
    env: { port: "0", bindAddress: "::1", preDotenvEnv: {} },
    init: () => new Promise<CompositionRoot>(() => undefined),
    drainDeadlineMs: 200,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      started.server.once("listening", resolve);
      started.server.once("error", reject);
    });
    const address = started.server.address();
    assert.ok(address !== null && typeof address === "object");
    const res = await fetch(`http://[::1]:${address.port}/hc`);
    assert.equal(res.status, 200);
  } catch (err) {
    // No IPv6 loopback in this environment: the bind failure is the
    // environment's, not the adapter's; the URL-construction path is
    // covered by the bracketed host in toRequest.
    if ((err as NodeJS.ErrnoException).code !== "EADDRNOTAVAIL") throw err;
  } finally {
    await started.close();
  }
});

test("node entry: duplicate header lines keep Go Get/Values semantics", async () => {
  const started = startServer({
    env: { port: "0", bindAddress: "127.0.0.1", preDotenvEnv: {} },
    init: async () => ({
      handler: async (req: Request) =>
        new Response(
          JSON.stringify({
            clientId: req.headers.get("eas-client-id"),
            useCliAuth: req.headers.get("use-cli-auth"),
            expectSignature: req.headers.get("expo-expect-signature"),
            forwardedFor: req.headers.get("x-forwarded-for"),
            authorization: req.headers.get("authorization"),
          }),
          { headers: { "content-type": "application/json" } },
        ),
      cleanup: async () => undefined,
    }),
    drainDeadlineMs: 200,
  });
  try {
    await new Promise<void>((resolve) =>
      started.server.once("listening", resolve),
    );
    const address = started.server.address();
    assert.ok(address !== null && typeof address === "object");
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(address.port, "127.0.0.1", () => {
        socket.write(
          "GET /manifest HTTP/1.0\r\n" +
            "Host: 127.0.0.1\r\n" +
            "EAS-Client-ID: device-a\r\n" +
            "EAS-Client-ID: device-b\r\n" +
            "Use-Cli-Auth: true\r\n" +
            "Use-Cli-Auth: false\r\n" +
            'expo-expect-signature: sig, keyid="first"\r\n' +
            'expo-expect-signature: keyid="second"\r\n' +
            "X-Forwarded-For: 198.51.100.1\r\n" +
            "X-Forwarded-For: 203.0.113.9\r\n" +
            "Authorization: Bearer first\r\n" +
            "Authorization: Bearer second\r\n" +
            "Connection: close\r\n\r\n",
        );
      });
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
    const seen = JSON.parse(body) as Record<string, string | null>;
    // Go Header.Get: first line only, never the ", "-folded form.
    assert.equal(seen.clientId, "device-a");
    assert.equal(seen.useCliAuth, "true");
    assert.equal(seen.authorization, "Bearer first");
    // Go Header.Values joined: both dictionary lines survive.
    assert.equal(
      seen.expectSignature,
      'sig, keyid="first", keyid="second"',
    );
    // The forwarding chain is the whole list.
    assert.equal(seen.forwardedFor, "198.51.100.1, 203.0.113.9");
  } finally {
    await started.close();
  }
});

test("node entry: unread body cancelled after a 404 does not crash the process", async () => {
  // Dashboard-disabled shape: /auth/login sits behind the
  // read-deadline and body-limit middleware, and the handler
  // answers 404 without reading the body. The deadline
  // middleware then cancels its reader on the entry point's
  // body stream while the posted bytes are still buffered on
  // the socket; that cancel must neither throw out of the
  // socket's data path (ERR_INVALID_STATE, process death) nor
  // eat the 404, and the connection must stay usable.
  const chain = newReadDeadlineMiddleware(10_000_000_000n)(
    newBodyLimitMiddleware(64n << 10n)(
      async () =>
        new Response("Dashboard is disabled\n", { status: 404 }),
    ),
  );
  const started = startServer({
    env: { port: "0", bindAddress: "127.0.0.1", preDotenvEnv: {} },
    init: async () => ({
      handler: async (req: Request) => {
        // The read path through the same adapter: a handler
        // that does consume the body sees it whole.
        if (new URL(req.url).pathname === "/echo") {
          return new Response(await req.text());
        }
        return chain(req, newRequestScope({ signal: req.signal }));
      },
      cleanup: async () => undefined,
    }),
    drainDeadlineMs: 500,
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    await new Promise<void>((resolve) =>
      started.server.once("listening", resolve),
    );
    const address = started.server.address();
    assert.ok(address !== null && typeof address === "object");
    const post = (body: string, path = "/auth/login"): Promise<RawResult> =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: address.port,
            path,
            method: "POST",
            agent,
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "content-length": Buffer.byteLength(body),
            },
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                location: null,
                body: data,
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    const login = "email=a%40b.c&password=secret";
    const first = await post(login);
    assert.equal(first.status, 404);
    assert.match(first.body, /Dashboard is disabled/);
    // Same keep-alive socket: the unread body was discarded,
    // not left to poison the next request.
    const second = await post(login);
    assert.equal(second.status, 404);
    // Far past the discard budget the connection closes after
    // the response (Go parity), but gracefully: the client
    // still sees its 404, not a reset, and the next request
    // succeeds on a fresh connection.
    const large = await post("x".repeat(1024 * 1024));
    assert.equal(large.status, 404);
    const after = await post(login);
    assert.equal(after.status, 404);
    const echoBody = "y".repeat(200 * 1024);
    const echo = await post(echoBody, "/echo");
    assert.equal(echo.status, 200);
    assert.equal(echo.body, echoBody);
  } finally {
    agent.destroy();
    await started.close();
  }
});
