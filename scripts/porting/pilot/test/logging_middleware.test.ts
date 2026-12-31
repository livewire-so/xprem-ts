import assert from "node:assert/strict";
import test from "node:test";
import {
  loggingMiddleware,
  type HeaderMap,
  type HttpRequest,
  type HttpResponseWriter,
  type LoggingDependencies,
} from "../src/internal/middleware/logging_middleware.ts";

function request(path: string, rawQuery = "", headers: HeaderMap = new Map()): HttpRequest {
  const requestUri = rawQuery === "" ? path : path + "?" + rawQuery;
  const webRequest = new Request("http://example.test" + requestUri, { method: "POST" });
  return { method: webRequest.method, signal: webRequest.signal, path, requestUri, rawQuery, headers };
}

function recorder() {
  const headers = new Headers();
  const writes: number[] = [];
  let response: Response | undefined;
  let body = "";
  let flushes = 0;
  const writer: HttpResponseWriter = {
    headers,
    writeHeader(code) {
      writes.push(code);
      if (response === undefined && code >= 200) response = new Response(null, { status: code, headers });
    },
    write(bytes) {
      if (response === undefined) this.writeHeader(200);
      body += new TextDecoder().decode(bytes);
    },
    flush() {
      flushes++;
      if (response === undefined) this.writeHeader(200);
    },
  };
  return { writer, writes, response: () => response ?? new Response(null, { headers }), body: () => body, flushes: () => flushes };
}

function dependencies(hide = false, elapsed = 1_234_567n) {
  const logs: string[] = [];
  const start = 1_000_000_000n;
  const reads: bigint[] = [];
  const calls: string[] = [];
  const deps: LoggingDependencies = {
    hideIpAddressInLogs() {
      calls.push("redact");
      return hide;
    },
    monotonicNow() {
      const time = reads.length === 0 ? start : start + elapsed;
      reads.push(time);
      return time;
    },
    log: (message) => logs.push(message),
    formatPanic: (err) => err instanceof Error ? err.message : String(err),
    stack: () => "goroutine 7 [running]:\nfixture stack\n",
  };
  return { deps, logs, reads, calls };
}

test("logs Go request URI, raw query, sorted header map, status, and monotonic duration", async () => {
  const { deps, logs, reads } = dependencies();
  const { writer, response } = recorder();
  const r = request("/a/../b%2Fc", "x=a+b&x=%20", new Map([
    ["X-Z", ["last"]],
    ["z", ["lowercase"]],
    ["Authorization", ["secret one", "secret two"]],
    ["X-A", ["a value", "", "second"]],
    ["\u{10000}", ["astral"]],
    ["\uffff", ["BMP"]],
  ]));
  await loggingMiddleware((w, received) => {
    assert.equal(received, r);
    w.writeHeader(204);
  }, deps)(writer, r);
  assert.equal(response().status, 204);
  assert.deepEqual(reads, [1_000_000_000n, 1_001_234_567n]);
  assert.deepEqual(logs, [
    "Started POST /a/../b%2Fc?x=a+b&x=%20 with query: x=a+b&x=%20 and headers: map[Authorization:[REDACTED] X-A:[a value  second] X-Z:[last] z:[lowercase] \uffff:[BMP] \u{10000}:[astral]]",
    "Completed /a/../b%2Fc?x=a+b&x=%20 204 in 1.234567ms",
  ]);
});

const ipHeaders = [
  "ali-cdn-real-ip", "cf-connecting-ip", "cf-connecting-ipv6", "cf-pseudo-ipv4",
  "client-ip", "cloudfront-viewer-address", "do-connecting-ip", "fastly-client-ip",
  "fly-client-ip", "forwarded", "forwarded-for", "incap-client-ip", "true-client-ip",
  "x-appengine-user-ip", "x-azure-clientip", "x-azure-socketip", "x-client-ip",
  "x-cluster-client-ip", "x-envoy-external-address", "x-forwarded", "x-forwarded-for",
  "x-nf-client-connection-ip", "x-original-forwarded-for", "x-real-ip",
  "x-sucuri-clientip", "x-vercel-forwarded-for",
];

test("all client-IP headers toggle redaction and the three credentials always redact", async () => {
  for (const hide of [false, true]) {
    const { deps, logs } = dependencies(hide);
    const { writer } = recorder();
    const headers = new Map<string, readonly string[] | null>();
    for (const name of ipHeaders) headers.set(name.toUpperCase(), ["192.0.2.1", "2001:db8::1"]);
    headers.set("authorization", ["auth"]);
    headers.set("X-eXpo-Access-ToKen", ["expo"]);
    headers.set("LOCAL-UPLOAD-TOKEN", ["local"]);
    headers.set("AUTHORIZATİON", ["distinct"]);
    headers.set("X-Real-İP", ["rune-map"]);
    headers.set("X-Forwarded-Proto", ["https"]);
    headers.set("X-Real-Ip-Extra", ["keep"]);
    headers.set("X-Empty", []);
    headers.set("X-Nil", null);
    await loggingMiddleware((_w, r) => {
      assert.equal(r.headers, headers);
      assert.deepEqual(r.headers.get("FORWARDED"), ["192.0.2.1", "2001:db8::1"]);
      assert.deepEqual(r.headers.get("authorization"), ["auth"]);
    }, deps)(writer, request("/api", "", headers));
    const redacted = hide ? "REDACTED" : "192.0.2.1 2001:db8::1";
    const values = new Map([
      ...ipHeaders.map((name) => [name.toUpperCase(), redacted] as const),
      ["authorization", "REDACTED"], ["X-eXpo-Access-ToKen", "REDACTED"], ["LOCAL-UPLOAD-TOKEN", "REDACTED"],
      ["AUTHORIZATİON", "distinct"], ["X-Real-İP", hide ? "REDACTED" : "rune-map"],
      ["X-Forwarded-Proto", "https"], ["X-Real-Ip-Extra", "keep"], ["X-Empty", ""], ["X-Nil", ""],
    ]);
    const pairs = [...values.keys()].sort().map((name) => name + ":[" + values.get(name) + "]");
    assert.equal(logs[0], "Started POST /api with query:  and headers: map[" + pairs.join(" ") + "]");
  }
});

test("redacted map preserves aliases for unredacted header values through a panic", async () => {
  const { deps, logs } = dependencies();
  const { writer, response } = recorder();
  const visible = ["before"];
  const hidden = ["private"];
  const headers = new Map([["X-Visible", visible], ["Authorization", hidden]]);
  await loggingMiddleware(() => {
    visible.push("after");
    hidden.push("still private");
    headers.set("X-New", ["unlogged"]);
    throw new Error("broken");
  }, deps)(writer, request("/api", "", headers));
  assert.equal(response().status, 500);
  assert.equal(logs[0], "Started POST /api with query:  and headers: map[Authorization:[REDACTED] X-Visible:[before]]");
  assert.equal(logs[1], "Panic recovered during POST /api\nQuery: \nHeaders: map[Authorization:[REDACTED] X-Visible:[before after]]\nError: broken\nStack Trace:\ngoroutine 7 [running]:\nfixture stack\n");
});

test("async panic recovery produces Go HTTP error bytes, header overrides, and only recovery logging", async () => {
  const { deps, logs } = dependencies();
  const { writer, writes, response, body } = recorder();
  writer.headers.set("Content-Type", "application/json");
  writer.headers.set("Content-Length", "999");
  writer.headers.set("Content-Encoding", "gzip");
  writer.headers.set("X-Custom", "keep");
  await loggingMiddleware(async () => {
    await Promise.resolve();
    throw new Error("bad thing");
  }, deps)(writer, request("/api", "raw=%2B", new Map([["local-upload-token", ["secret"]]])));
  assert.deepEqual(writes, [500]);
  assert.equal(response().status, 500);
  assert.equal(response().headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(response().headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response().headers.get("Content-Length"), null);
  assert.equal(response().headers.get("Content-Encoding"), "gzip");
  assert.equal(response().headers.get("X-Custom"), "keep");
  assert.equal(body(), "Internal Server Error\n");
  assert.deepEqual(logs, [
    "Started POST /api?raw=%2B with query: raw=%2B and headers: map[local-upload-token:[REDACTED]]",
    "Panic recovered during POST /api?raw=%2B\nQuery: raw=%2B\nHeaders: map[local-upload-token:[REDACTED]]\nError: bad thing\nStack Trace:\ngoroutine 7 [running]:\nfixture stack\n",
  ]);
});

test("panic after a committed status logs recovery and appends the error to the existing body", async () => {
  const { deps, logs } = dependencies();
  const { writer, writes, response, body } = recorder();
  await loggingMiddleware((w) => {
    w.writeHeader(202);
    w.write(new TextEncoder().encode("started\n"));
    throw new Error("too late");
  }, deps)(writer, request("/api"));
  assert.deepEqual(writes, [202, 500]);
  assert.equal(response().status, 202);
  assert.equal(body(), "started\nInternal Server Error\n");
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^Panic recovered during POST \/api\n/);
});

test("implicit 200, write forwarding, flush and unwrap use the underlying writer", async () => {
  const { deps, logs } = dependencies(false, 0n);
  const { writer, response, body, flushes } = recorder();
  await loggingMiddleware((w) => {
    assert.equal(w.unwrap?.(), writer);
    assert.equal(w.headers, writer.headers);
    w.headers.set("X-Custom", "forwarded");
    w.write(new TextEncoder().encode("body"));
    w.flush?.();
  }, deps)(writer, request("/api"));
  assert.equal(response().status, 200);
  assert.equal(response().headers.get("X-Custom"), "forwarded");
  assert.equal(body(), "body");
  assert.equal(flushes(), 1);
  assert.equal(logs[1], "Completed /api 200 in 0s");

  const noFlusher = recorder();
  delete noFlusher.writer.flush;
  const noFlusherDeps = dependencies(false, 20n);
  await loggingMiddleware((w) => w.flush?.(), noFlusherDeps.deps)(noFlusher.writer, request("/api"));
  assert.deepEqual(noFlusher.writes, []);
  assert.equal(noFlusherDeps.logs[1], "Completed /api 200 in 20ns");
});

test("double WriteHeader forwards both codes and logs the last code", async () => {
  const { deps, logs } = dependencies();
  const { writer, writes, response } = recorder();
  await loggingMiddleware((w) => {
    w.writeHeader(201);
    w.writeHeader(503);
  }, deps)(writer, request("/api"));
  assert.deepEqual(writes, [201, 503]);
  assert.equal(response().status, 201);
  assert.deepEqual(logs, [
    "Started POST /api with query:  and headers: map[]",
    "Error detected: POST /api returned status 503",
    "Completed /api 503 in 1.234567ms",
  ]);
});

test("informational write is captured even when body triggers implicit 200", async () => {
  const { deps, logs } = dependencies();
  const { writer, writes, response } = recorder();
  await loggingMiddleware((w) => {
    w.writeHeader(103);
    w.write(new TextEncoder().encode("body"));
  }, deps)(writer, request("/api"));
  assert.deepEqual(writes, [103, 200]);
  assert.equal(response().status, 200);
  assert.equal(logs[1], "Completed /api 103 in 1.234567ms");
});

test("health and metrics probes bypass redaction, clock, recorder and recovery", async () => {
  const panic = new Error("outside middleware recovery");
  for (const path of ["/hc", "/metrics", "/health"]) {
    const { deps, logs, reads, calls } = dependencies();
    const { writer, writes } = recorder();
    await assert.rejects(async () => {
      await loggingMiddleware((w) => {
        assert.equal(w, writer);
        throw panic;
      }, deps)(writer, request(path, "probe=1"));
    }, (err) => err === panic);
    assert.deepEqual([logs, reads, calls, writes], [[], [], [], []]);
  }
});

test("telemetry suffixes skip routine logging and still recover panics", async () => {
  for (const path of ["/v1/logs", "/prefix/v1/metrics"]) {
    const { deps, logs, reads, calls } = dependencies(true);
    const ok = recorder();
    await loggingMiddleware((w) => {
      assert.equal(w, ok.writer);
      w.writeHeader(503);
    }, deps)(ok.writer, request(path));
    assert.equal(ok.response().status, 503);
    assert.deepEqual([logs, reads, calls], [[], [], ["redact"]]);

    const failed = recorder();
    await loggingMiddleware(() => {
      throw new Error("telemetry");
    }, deps)(failed.writer, request(path, "", new Map([["Cf-Connecting-Ip", ["192.0.2.1"]]])));
    assert.equal(failed.response().status, 500);
    assert.equal(failed.body(), "Internal Server Error\n");
    assert.deepEqual(logs, [
      "Panic recovered during POST " + path + "\nQuery: \nHeaders: map[Cf-Connecting-Ip:[REDACTED]]\nError: telemetry\nStack Trace:\ngoroutine 7 [running]:\nfixture stack\n",
    ]);
    assert.deepEqual(reads, []);
  }
});

test("Go duration text across nanoseconds, microseconds, seconds, and duration bounds", async () => {
  for (const [elapsed, text] of [
    [999n, "999ns"], [1000n, "1µs"], [1001n, "1.001µs"], [1000000n, "1ms"],
    [1000000000n, "1s"], [1000000001n, "1.000000001s"], [60000000000n, "1m0s"],
    [3600000000000n, "1h0m0s"], [-1500n, "-1.5µs"],
    [9223372036854775900n, "2562047h47m16.854775807s"],
    [-9223372036854775900n, "-2562047h47m16.854775808s"],
  ] as const) {
    const { deps, logs } = dependencies(false, elapsed);
    await loggingMiddleware(() => {}, deps)(recorder().writer, request("/api"));
    assert.equal(logs[1], "Completed /api 200 in " + text);
  }
});
