// Stage-3 probe 1 (local part): signed-manifest assembly using ONLY
// WebCrypto + byte assembly -- no node:crypto -- mirroring the upstream
// shape (the upstream protocol service): the signature is
// RSA PKCS#1 v1.5 / SHA-256 over the exact manifest JSON bytes, carried
// in a response header; the body is a single-part multipart/mixed whose
// part body is those same bytes. This proves the runtime-neutral path
// an edge runtime would execute; it does not prove any hosted runtime
// or a real device (see docs/porting/pilot/probes.md).
//
// Run: node scripts/porting/pilot/probe-signed-multipart.mjs
//      bun  scripts/porting/pilot/probe-signed-multipart.mjs

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}
const enc = new TextEncoder();
const dec = new TextDecoder();

const manifest = enc.encode(JSON.stringify({
  id: "00000000-0000-4000-8000-000000000001",
  createdAt: "2026-12-31T00:00:00.000Z",
  runtimeVersion: "1.0.0",
  launchAsset: { key: "bundle", contentType: "application/javascript", url: "https://example.invalid/assets/bundle" },
  assets: [],
  metadata: {},
  extra: {},
}));

// Key generation + export/import round-trip through the only formats
// WebCrypto accepts (pkcs8 private / spki public). Stored PKCS#1 keys
// need the DER wrap proven in scripts/porting/spike-signing.mjs.
const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"],
);
const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
const priv = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
const pub = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
check("WebCrypto keygen + pkcs8/spki export/import round-trip", pkcs8.byteLength > 0 && spki.byteLength > 0,
  `pkcs8 ${pkcs8.byteLength}B spki ${spki.byteLength}B`);

const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", priv, manifest));
check("WebCrypto sign over manifest bytes", sig.length === 256, `${sig.length} bytes`);
const sigB64 = Buffer.from(sig).toString("base64");

// Single-part multipart/mixed assembly, Go mime/multipart byte layout:
// part headers sorted, blank line, body, closing boundary. The
// signature header value follows the upstream structured-field shape
// sig="...", keyid="..." (header name genericized in this probe).
const boundary = "----probeBoundary7MA4YWxkTrZu0gW";
function assemble(contentBytes, signatureB64) {
  const head = enc.encode(
    `--${boundary}\r\ncontent-type: application/json\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + contentBytes.length + tail.length);
  body.set(head, 0); body.set(contentBytes, head.length); body.set(tail, head.length + contentBytes.length);
  return {
    headers: {
      "content-type": `multipart/mixed; boundary=${boundary}`,
      "x-signature": `sig="${signatureB64}", keyid="main"`,
      "cache-control": "private, max-age=0",
    },
    body,
  };
}
const resp = assemble(manifest, sigB64);
check("multipart assembly",
  dec.decode(resp.body).startsWith(`--${boundary}\r\n`) &&
  dec.decode(resp.body).endsWith(`\r\n--${boundary}--\r\n`),
  `${resp.body.length} bytes for ${manifest.length} manifest bytes`);

// Parse back: extract the part body byte-exactly, verify the header
// signature against the extracted bytes (the device-side contract).
function extractPart(body) {
  const text = dec.decode(body);
  const start = text.indexOf("\r\n\r\n") + 4;
  const end = text.lastIndexOf(`\r\n--${boundary}--`);
  return enc.encode(text.slice(start, end));
}
const extracted = extractPart(resp.body);
check("part body round-trips byte-exact",
  extracted.length === manifest.length && extracted.every((b, i) => b === manifest[i]));
const headerSig = Buffer.from(/sig="([^"]+)"/.exec(resp.headers["x-signature"])[1], "base64");
check("header signature verifies over extracted part bytes",
  await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, headerSig, extracted));

const tampered = Uint8Array.from(extracted); tampered[10] ^= 1;
check("tampered part bytes fail verification",
  !(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, headerSig, tampered)));

// Determinism: PKCS#1 v1.5 re-sign of same bytes is byte-identical,
// so a signature cache keyed by content hash is sound on this path.
const sig2 = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", priv, manifest));
check("re-sign is byte-identical (deterministic)", sig2.every((b, i) => b === sig[i]));

// Timing: sign + assemble, the per-request CPU of the read path.
const N = 200;
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  const s = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", priv, manifest));
  assemble(manifest, Buffer.from(s).toString("base64"));
}
const perOp = (performance.now() - t0) / N;
console.log(`INFO ${runtime}: sign+assemble ${perOp.toFixed(3)}ms/op (n=${N}, manifest ${manifest.length}B)`);

const failed = results.filter((r) => !r.ok).length;
console.log(failed === 0
  ? `probe-signed-multipart passed on ${runtime} (${results.length} checks)`
  : `probe-signed-multipart FAILED on ${runtime} (${failed}/${results.length})`);
process.exit(failed === 0 ? 0 : 1);
