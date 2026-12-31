// Streaming spike: multipart/mixed byte construction, boundary
// normalization, backpressure, and flush behavior in Node.
//
// Upstream Go (internal/services/expo_protocol_service.go) builds the
// manifest response with mime/multipart into a bytes.Buffer and writes it
// in one Write: no streaming, no flush. Asset bodies are likewise fully
// buffered ([]byte) before the handler writes them. The port must decide
// where that buffering is load-bearing (signature over exact bytes,
// Content-Length, compression) and where a stream is required (large
// assets on memory-capped edge runtimes). This spike proves the pieces:
//
//   1. A hand-rolled multipart builder reproduces Go's byte layout,
//      including its sorted part headers and the duplicated
//      Content-Type/content-type header lines the upstream header map
//      produces.
//   2. Boundary normalization makes two responses with different random
//      boundaries byte-identical (the judge comparison rule), and a
//      parser recovers part headers/body exactly.
//   3. A pull-based ReadableStream with highWaterMark=1 bounds in-flight
//      chunks against a slow consumer (backpressure), and cancel
//      propagates to the producer.
//   4. An 8 MiB asset streams through Response with bounded in-flight
//      bytes and an intact SHA-256 (no whole-body buffering).
//   5. Node http flush: the client receives the first multipart chunk
//      before the producer finishes (flushHeaders + write).
//
// Run: node scripts/porting/spike-streaming.mjs

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

// --- 1. Go-compatible multipart construction --------------------------------
// Go mime/multipart Writer: first part is "--<boundary>\r\n", later parts
// are preceded by "\r\n--<boundary>\r\n", Close appends
// "\r\n--<boundary>--\r\n". CreatePart sorts header keys bytewise and
// writes "Key: value\r\n" per value, then a blank line.
function buildMultipart(boundary, parts) {
  const chunks = [];
  parts.forEach((part, i) => {
    chunks.push(Buffer.from(`${i === 0 ? "" : "\r\n"}--${boundary}\r\n`));
    for (const key of Object.keys(part.headers).sort())
      for (const value of part.headers[key])
        chunks.push(Buffer.from(`${key}: ${value}\r\n`));
    chunks.push(Buffer.from("\r\n"), part.body);
  });
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

const manifest = Buffer.from('{"id":"spike","runtimeVersion":"1.0.0"}');
// Exactly the upstream header map, duplicated content-type included.
const partHeaders = {
  "Content-Disposition": ['form-data; name="manifest"'],
  "Content-Type": ["application/json"],
  "content-type": ["application/json; charset=utf-8"],
  "expo-signature": ['sig="abc123", keyid="main"'],
};
const bodyA = buildMultipart("a".repeat(60), [{ headers: partHeaders, body: manifest }]);
const expected =
  `--${"a".repeat(60)}\r\n` +
  'Content-Disposition: form-data; name="manifest"\r\n' +
  "Content-Type: application/json\r\n" +
  "content-type: application/json; charset=utf-8\r\n" +
  'expo-signature: sig="abc123", keyid="main"\r\n' +
  "\r\n" + manifest.toString() +
  `\r\n--${"a".repeat(60)}--\r\n`;
check("multipart bytes match Go layout incl. duplicated content-type",
  bodyA.toString() === expected, `${bodyA.length} bytes`);

// --- 2. Boundary normalization + part recovery --------------------------------
function normalizeBoundary(body, boundary) {
  return Buffer.from(body.toString("latin1").split(boundary).join("<BOUNDARY>"), "latin1");
}
const bodyB = buildMultipart("0123456789abcdef".repeat(4).slice(0, 60),
  [{ headers: partHeaders, body: manifest }]);
check("different boundaries normalize to identical bytes",
  normalizeBoundary(bodyA, "a".repeat(60))
    .equals(normalizeBoundary(bodyB, "0123456789abcdef".repeat(4).slice(0, 60))));

function parseMultipart(body, boundary) {
  const text = body.toString("latin1");
  const segments = text.split(`--${boundary}`);
  // segments: ["", "\r\n<headers>\r\n\r\n<body>\r\n", "--\r\n"]
  return segments.slice(1, -1).map((seg) => {
    const trimmed = seg.replace(/^\r\n/, "").replace(/\r\n$/, "");
    const splitAt = trimmed.indexOf("\r\n\r\n");
    const headers = trimmed.slice(0, splitAt).split("\r\n").map((line) => {
      const colon = line.indexOf(": ");
      return [line.slice(0, colon), line.slice(colon + 2)];
    });
    return { headers, body: Buffer.from(trimmed.slice(splitAt + 4), "latin1") };
  });
}
const [parsed] = parseMultipart(bodyA, "a".repeat(60));
check("parser recovers part body byte-exact", parsed.body.equals(manifest));
check("parser recovers all 4 header lines in order",
  parsed.headers.map(([k]) => k).join(",") ===
  "Content-Disposition,Content-Type,content-type,expo-signature");
check("boundary must not occur in content (builder precondition)",
  !manifest.includes("a".repeat(60)));

// --- 3. Backpressure + cancel --------------------------------------------------
{
  let produced = 0, consumed = 0, maxInFlight = 0, cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      produced++;
      maxInFlight = Math.max(maxInFlight, produced - consumed);
      controller.enqueue(new Uint8Array(64 * 1024).fill(produced & 0xff));
      if (produced >= 100) controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 1 });
  const reader = stream.getReader();
  for (let i = 0; i < 10; i++) {
    await reader.read();
    consumed++;
    await new Promise((r) => setTimeout(r, 5)); // slow consumer
  }
  check("backpressure bounds in-flight chunks (hwm=1)",
    maxInFlight <= 2, `max in-flight=${maxInFlight} after ${consumed} consumed`);
  await reader.cancel();
  check("consumer cancel propagates to producer", cancelled);
}

// --- 4. Large asset through Response without buffering -------------------------
{
  const CHUNK = 64 * 1024, TOTAL = 8 * 1024 * 1024;
  let sent = 0, received = 0, maxInFlightBytes = 0;
  const expectedHash = createHash("sha256");
  for (let off = 0; off < TOTAL; off += CHUNK)
    expectedHash.update(Buffer.alloc(CHUNK, (off / CHUNK) & 0xff));
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= TOTAL) return controller.close();
      controller.enqueue(Buffer.alloc(CHUNK, (sent / CHUNK) & 0xff));
      sent += CHUNK;
      maxInFlightBytes = Math.max(maxInFlightBytes, sent - received);
    },
  }, { highWaterMark: 1 });
  const response = new Response(stream, {
    headers: { "content-type": "application/octet-stream" },
  });
  const actualHash = createHash("sha256");
  for await (const chunk of response.body) {
    received += chunk.length;
    actualHash.update(chunk);
  }
  check("8 MiB asset streams intact through Response",
    received === TOTAL && actualHash.digest("hex") === expectedHash.digest("hex"));
  check("in-flight bytes stay bounded while streaming",
    maxInFlightBytes <= 4 * CHUNK, `max in-flight=${maxInFlightBytes} bytes`);
}

// --- 5. Node http flush ---------------------------------------------------------
{
  const boundary = "b".repeat(60);
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": `multipart/mixed; boundary=${boundary}` });
    res.flushHeaders();
    res.write(`--${boundary}\r\nContent-Type: application/json\r\n\r\n{"part":1}`);
    setTimeout(() => res.end(`\r\n--${boundary}--\r\n`), 150);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const t0 = performance.now();
  const resp = await fetch(`http://127.0.0.1:${server.address().port}/manifest`);
  const reader = resp.body.getReader();
  const first = await reader.read();
  const firstMs = performance.now() - t0;
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += Buffer.from(value).toString();
  }
  const totalMs = performance.now() - t0;
  server.close();
  check("client receives first chunk before producer finishes (flush)",
    Buffer.from(first.value).toString().includes('{"part":1}') &&
    firstMs < 100 && totalMs >= 140,
    `first chunk ${firstMs.toFixed(0)}ms, complete ${totalMs.toFixed(0)}ms`);
  check("flushed stream reassembles to a valid multipart tail",
    rest.endsWith(`--${boundary}--\r\n`));
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length
  ? `spike-streaming FAILED: ${failed.map((f) => f.name).join("; ")}`
  : `spike-streaming passed on ${typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`} (${results.length} checks)`);
process.exit(failed.length ? 1 : 0);
