import { test } from "node:test";
import assert from "node:assert/strict";
import { serveCompressedAsset } from "./compression.ts";

const cases = [
  { name: "brotli preferred", accept: "gzip, br", encoding: "br", data: new TextEncoder().encode("hello") },
  { name: "gzip only", accept: "gzip", encoding: "gzip", data: new Uint8Array() },
  { name: "gzip q zero", accept: "gzip;q=0", encoding: "gzip", data: new TextEncoder().encode("repeat".repeat(20000)) },
  { name: "brotli substring", accept: "xbrx", encoding: "br", data: new TextEncoder().encode("repeat".repeat(20000)) },
  { name: "no header", accept: null, encoding: null, data: new TextEncoder().encode("identity") },
];

for (const entry of cases) {
  test(entry.name, async () => {
    const headers = new Headers();
    if (entry.accept !== null) headers.set("Accept-Encoding", entry.accept);
    const logs: string[] = [];
    const response = await serveCompressedAsset(new Request("https://example.com/", { headers }), entry.data, "application/example", "req-1", message => logs.push(message));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/example");
    assert.equal(response.headers.get("Content-Encoding"), entry.encoding);
    assert.equal(response.headers.get("Vary"), null);
    assert.deepEqual(logs, ["[RequestID: req-1] Serving asset with content type: application/example"]);
    const stream = entry.encoding === null ? response.body : response.body!.pipeThrough(new DecompressionStream((entry.encoding === "br" ? "brotli" : "gzip") as CompressionFormat));
    assert.deepEqual(new Uint8Array(await new Response(stream).arrayBuffer()), entry.data);
  });
}

for (const encoding of ["br", "gzip"] as const) {
  test(`${encoding} compression failure`, async () => {
    const original = globalThis.CompressionStream;
    const failure = new Error("stream failure");
    globalThis.CompressionStream = class extends original {
      constructor(format: CompressionFormat) {
        super(format);
        throw failure;
      }
    };
    try {
      const logs: string[] = [];
      const response = await serveCompressedAsset(new Request("https://example.com/", { headers: { "Accept-Encoding": encoding } }), new Uint8Array(), "x/test", "r", message => logs.push(message));
      const name = encoding === "br" ? "Brotli" : "Gzip";
      assert.equal(response.status, 500);
      assert.equal(response.headers.get("Content-Encoding"), encoding);
      assert.equal(response.headers.get("Content-Type"), "text/plain; charset=utf-8");
      assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(await response.text(), `Error compressing with ${name}\n`);
      assert.equal(logs.length, 2);
      assert.match(logs[1], new RegExp(`^\\[RequestID: r\\] Error compressing with ${name}:`));
    } finally {
      globalThis.CompressionStream = original;
    }
  });
}
