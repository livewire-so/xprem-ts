import { test } from "node:test";
import assert from "node:assert/strict";
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from "node:zlib";
import { serveCompressedAsset } from "./compression.ts";
import type { CompressionEncoder } from "./compression.ts";

// The platform encoder the Node composition root injects: node:zlib
// brotli. Mirrored code has no brotli of its own.
const brotliEncoder: CompressionEncoder = async (data) =>
  new Uint8Array(brotliCompressSync(data));

function request(accept: string | null): Request {
  const headers = new Headers();
  if (accept !== null) headers.set("Accept-Encoding", accept);
  return new Request("https://example.com/", { headers });
}

async function bodyBytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

const cases = [
  { name: "brotli preferred", accept: "gzip, br", encoding: "br", data: new TextEncoder().encode("hello") },
  { name: "gzip only", accept: "gzip", encoding: "gzip", data: new Uint8Array() },
  { name: "gzip q zero", accept: "gzip;q=0", encoding: "gzip", data: new TextEncoder().encode("repeat".repeat(20000)) },
  { name: "brotli substring", accept: "xbrx", encoding: "br", data: new TextEncoder().encode("repeat".repeat(20000)) },
  { name: "no header", accept: null, encoding: null, data: new TextEncoder().encode("identity") },
];

for (const entry of cases) {
  test(entry.name, async () => {
    const logs: string[] = [];
    const response = await serveCompressedAsset(
      request(entry.accept),
      entry.data,
      "application/example",
      "req-1",
      { encoders: { brotli: brotliEncoder }, logPrintf: (m) => logs.push(m) },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/example");
    assert.equal(response.headers.get("Content-Encoding"), entry.encoding);
    assert.equal(response.headers.get("Vary"), null);
    assert.deepEqual(logs, ["[RequestID: req-1] Serving asset with content type: application/example"]);
    const body = await bodyBytes(response);
    const decoded =
      entry.encoding === "br"
        ? new Uint8Array(brotliDecompressSync(body))
        : entry.encoding === "gzip"
          ? new Uint8Array(gunzipSync(body))
          : body;
    assert.deepEqual(decoded, entry.data);
  });
}

test("brotli unavailable falls back to gzip, then identity, never 500", async () => {
  const data = new TextEncoder().encode("hello");
  // Edge runtime shape: no brotli encoder injected.
  const gz = await serveCompressedAsset(request("br, gzip"), data, "x/test", "r", {
    logPrintf: () => {},
  });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get("Content-Encoding"), "gzip");
  assert.deepEqual(new Uint8Array(gunzipSync(await bodyBytes(gz))), data);

  const identity = await serveCompressedAsset(request("br"), data, "x/test", "r", {
    logPrintf: () => {},
  });
  assert.equal(identity.status, 200);
  assert.equal(identity.headers.get("Content-Encoding"), null);
  assert.deepEqual(await bodyBytes(identity), data);

  // Both encoders explicitly unavailable.
  const none = await serveCompressedAsset(request("br, gzip"), data, "x/test", "r", {
    encoders: { brotli: null, gzip: null },
    logPrintf: () => {},
  });
  assert.equal(none.status, 200);
  assert.equal(none.headers.get("Content-Encoding"), null);
  assert.deepEqual(await bodyBytes(none), data);
});

test("caller headers preserved, owned headers overwritten, input not mutated", async () => {
  const preset = new Headers({
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=0",
    "Content-Type": "text/html",
    "Content-Encoding": "deflate",
    "Content-Length": "999",
  });
  const data = new TextEncoder().encode("hello");
  for (const accept of ["br", null] as const) {
    const response = await serveCompressedAsset(request(accept), data, "application/example", "r", {
      headers: preset,
      encoders: { brotli: brotliEncoder },
      logPrintf: () => {},
    });
    assert.equal(response.headers.get("Content-Security-Policy"), "sandbox; default-src 'none'");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(response.headers.get("Cache-Control"), "private, max-age=0");
    assert.equal(response.headers.get("Content-Type"), "application/example");
    assert.equal(response.headers.get("Content-Encoding"), accept === "br" ? "br" : null);
    assert.equal(response.headers.get("Content-Length"), null);
  }
  assert.equal(preset.get("Content-Type"), "text/html");
  assert.equal(preset.get("Content-Encoding"), "deflate");
  assert.equal(preset.get("Content-Length"), "999");
});

for (const encoding of ["br", "gzip"] as const) {
  test(`${encoding} encoder failure is Go's 500 shape without Content-Encoding`, async () => {
    const failure = new Error("stream failure");
    const failing: CompressionEncoder = async () => {
      throw failure;
    };
    const logs: string[] = [];
    const response = await serveCompressedAsset(
      request(encoding),
      new Uint8Array(),
      "x/test",
      "r",
      {
        headers: { "Content-Security-Policy": "sandbox; default-src 'none'" },
        encoders: encoding === "br" ? { brotli: failing } : { gzip: failing },
        logPrintf: (m) => logs.push(m),
      },
    );
    const name = encoding === "br" ? "Brotli" : "Gzip";
    assert.equal(response.status, 500);
    // Plaintext error body must not be labeled compressed (divergence
    // from Go, which leaves the preset Content-Encoding in place).
    assert.equal(response.headers.get("Content-Encoding"), null);
    assert.equal(response.headers.get("Content-Type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(response.headers.get("Content-Security-Policy"), "sandbox; default-src 'none'");
    assert.equal(await response.text(), `Error compressing with ${name}\n`);
    assert.equal(logs.length, 2);
    assert.match(logs[1], new RegExp(`^\\[RequestID: r\\] Error compressing with ${name}:`));
  });
}

test("a throwing logPrintf does not fail the response", async () => {
  const response = await serveCompressedAsset(
    request(null),
    new TextEncoder().encode("hello"),
    "x/test",
    "r",
    {
      logPrintf: () => {
        throw new Error("log sink down");
      },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "hello");
});

test("default log line carries the section 14 date/time prefix", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (message: string) => lines.push(message);
  try {
    await serveCompressedAsset(request(null), new Uint8Array(), "x/test", "r");
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} \[RequestID: r\] Serving asset with content type: x\/test$/,
  );
});
