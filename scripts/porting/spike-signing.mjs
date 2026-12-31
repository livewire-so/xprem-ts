// Signing spike: RSA PKCS#1 v1.5 + SHA-256 across WebCrypto and node:crypto.
//
// Upstream Go (internal/crypto/crypto.go) generates PKCS#1 private PEM
// ("RSA PRIVATE KEY") and SPKI public PEM ("PUBLIC KEY"), and accepts both
// PKCS#1 and PKCS#8 private keys / PKCS#1 and SPKI public keys when
// signing. WebCrypto only imports pkcs8 (private) and spki (public), so
// this spike proves:
//   1. node:crypto signs with the PKCS#1 PEM directly (Node/Bun path).
//   2. WebCrypto signs/verifies with pkcs8/spki (runtime-neutral path).
//   3. WebCrypto rejects raw PKCS#1 DER for both key halves.
//   4. A minimal DER wrap (PKCS#1 -> PKCS#8 / SPKI, no dependencies)
//      converts stored PKCS#1 keys for WebCrypto, and the resulting
//      signature is byte-identical to node:crypto's (PKCS#1 v1.5 is
//      deterministic, so any mismatch is a real defect).
//
// Run with both: node scripts/porting/spike-signing.mjs
//                bun  scripts/porting/spike-signing.mjs

import { createSign, createVerify, generateKeyPairSync } from "node:crypto";

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}
async function expectReject(name, fn) {
  try {
    await fn();
    check(name, false, "unexpectedly succeeded");
  } catch (e) {
    check(name, true, `rejected: ${e.name}: ${String(e.message).slice(0, 80)}`);
  }
}

// --- minimal DER encoding for the PKCS#1 -> PKCS#8 / SPKI wrap -------------
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}
// AlgorithmIdentifier for rsaEncryption (OID 1.2.840.113549.1.1.1 + NULL)
const RSA_ALG_ID = Buffer.from("300d06092a864886f70d0101010500", "hex");
function pkcs1PrivateToPkcs8(pkcs1Der) {
  // PrivateKeyInfo ::= SEQUENCE { version 0, algorithm, OCTET STRING }
  return tlv(0x30, Buffer.concat([tlv(0x02, Buffer.from([0])), RSA_ALG_ID, tlv(0x04, pkcs1Der)]));
}
function pkcs1PublicToSpki(pkcs1Der) {
  // SubjectPublicKeyInfo ::= SEQUENCE { algorithm, BIT STRING }
  return tlv(0x30, Buffer.concat([RSA_ALG_ID, tlv(0x03, Buffer.concat([Buffer.from([0]), pkcs1Der]))]));
}
function pemToDer(pem) {
  return Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
}

// --- key material in every form upstream produces/accepts -------------------
const message = Buffer.from('{"id":"spike","runtimeVersion":"1.0.0"}', "utf8");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1PrivPem = pair.privateKey.export({ type: "pkcs1", format: "pem" });
const pkcs8PrivPem = pair.privateKey.export({ type: "pkcs8", format: "pem" });
const spkiPubPem = pair.publicKey.export({ type: "spki", format: "pem" });
const pkcs1PubPem = pair.publicKey.export({ type: "pkcs1", format: "pem" });
check("generated PEM labels match upstream forms",
  pkcs1PrivPem.includes("BEGIN RSA PRIVATE KEY") &&
  pkcs8PrivPem.includes("BEGIN PRIVATE KEY") &&
  spkiPubPem.includes("BEGIN PUBLIC KEY") &&
  pkcs1PubPem.includes("BEGIN RSA PUBLIC KEY"));

// --- 1. node:crypto with PKCS#1 PEM (what Go accepts today) -----------------
const nodeSig = createSign("RSA-SHA256").update(message).sign(pkcs1PrivPem);
check("node:crypto sign with PKCS#1 PEM", nodeSig.length === 256, `${nodeSig.length} bytes`);
check("node:crypto verify with SPKI PEM",
  createVerify("RSA-SHA256").update(message).verify(spkiPubPem, nodeSig));
check("node:crypto verify with PKCS#1 public PEM",
  createVerify("RSA-SHA256").update(message).verify(pkcs1PubPem, nodeSig));

// --- 2. WebCrypto with pkcs8/spki -------------------------------------------
const subtle = globalThis.crypto.subtle;
const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const wcPriv = await subtle.importKey("pkcs8", pemToDer(pkcs8PrivPem), alg, false, ["sign"]);
const wcPub = await subtle.importKey("spki", pemToDer(spkiPubPem), alg, false, ["verify"]);
const wcSig = Buffer.from(await subtle.sign(alg.name, wcPriv, message));
check("WebCrypto pkcs8 sign == node:crypto sign (deterministic)",
  wcSig.equals(nodeSig));
check("WebCrypto spki verify of node:crypto signature",
  await subtle.verify(alg.name, wcPub, nodeSig, message));

// --- 3. WebCrypto rejects raw PKCS#1 ----------------------------------------
await expectReject("WebCrypto pkcs8 import of PKCS#1 private DER",
  () => subtle.importKey("pkcs8", pemToDer(pkcs1PrivPem), alg, false, ["sign"]));
await expectReject("WebCrypto spki import of PKCS#1 public DER",
  () => subtle.importKey("spki", pemToDer(pkcs1PubPem), alg, false, ["verify"]));

// --- 4. DER wrap converts stored PKCS#1 keys for WebCrypto ------------------
const wrappedPriv = await subtle.importKey(
  "pkcs8", pkcs1PrivateToPkcs8(pemToDer(pkcs1PrivPem)), alg, false, ["sign"]);
const wrappedSig = Buffer.from(await subtle.sign(alg.name, wrappedPriv, message));
check("DER-wrapped PKCS#1 private signs identically", wrappedSig.equals(nodeSig));
const wrappedPub = await subtle.importKey(
  "spki", pkcs1PublicToSpki(pemToDer(pkcs1PubPem)), alg, false, ["verify"]);
check("DER-wrapped PKCS#1 public verifies",
  await subtle.verify(alg.name, wrappedPub, nodeSig, message));

// --- informational timing (not a gate) ---------------------------------------
const N = 50;
let t0 = performance.now();
for (let i = 0; i < N; i++) createSign("RSA-SHA256").update(message).sign(pkcs1PrivPem);
const nodeMs = (performance.now() - t0) / N;
t0 = performance.now();
for (let i = 0; i < N; i++) await subtle.sign(alg.name, wcPriv, message);
const wcMs = (performance.now() - t0) / N;
t0 = performance.now();
for (let i = 0; i < N; i++)
  await subtle.importKey("pkcs8", pkcs1PrivateToPkcs8(pemToDer(pkcs1PrivPem)), alg, false, ["sign"]);
const importMs = (performance.now() - t0) / N;
console.log(`INFO ${runtime}: node:crypto sign ${nodeMs.toFixed(2)}ms/op, ` +
  `WebCrypto sign ${wcMs.toFixed(2)}ms/op, WebCrypto wrap+import ${importMs.toFixed(2)}ms/op (n=${N})`);

const failed = results.filter((r) => !r.ok);
console.log(failed.length
  ? `spike-signing FAILED on ${runtime}: ${failed.map((f) => f.name).join("; ")}`
  : `spike-signing passed on ${runtime} (${results.length} checks)`);
process.exit(failed.length ? 1 : 0);
