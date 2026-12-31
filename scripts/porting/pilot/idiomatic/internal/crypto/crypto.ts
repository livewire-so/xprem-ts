// Idiomatic edition (pilot double translation) of internal/crypto/crypto.go.
// Web-standard APIs only. MD5 and the x.509 DER encoder are implemented here
// because WebCrypto provides neither (gap G-13/G-15).
export const prefixActive = "eoo_";
export const entropyBytes = 32;

const enc = new TextEncoder();
const b64encode = (b: Uint8Array): string => {
  let s = "";
  for (const byte of b) s += String.fromCharCode(byte);
  return btoa(s);
};
const b64decode = (s: string): Uint8Array => {
  const bin = atob(s.replace(/\s/g, ""));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const hexEncode = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// --- MD5 (RFC 1321), pure TS: WebCrypto has no MD5 ---
const MD5_S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
function md5(data: Uint8Array): Uint8Array {
  const bitLen = BigInt(data.length) * 8n;
  const padded = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  padded.set(data);
  padded[data.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setBigUint64(padded.length - 8, bitLen, true);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  const rot = (x: number, c: number) => ((x << c) | (x >>> (32 - c))) | 0;
  for (let off = 0; off < padded.length; off += 64) {
    const m = Array.from({ length: 16 }, (_, i) => dv.getInt32(off + i * 4, true));
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const tmp = d; d = c; c = b;
      b = (b + rot((a + f + MD5_K[i] + m[g]) | 0, MD5_S[i])) | 0;
      a = tmp;
    }
    a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => odv.setInt32(i * 4, v, true));
  return out;
}

export async function createHash(data: Uint8Array, hashingAlgorithm: string, encoding: string): Promise<string> {
  let sum: Uint8Array;
  if (hashingAlgorithm === "sha256") sum = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
  else if (hashingAlgorithm === "sha512") sum = new Uint8Array(await crypto.subtle.digest("SHA-512", data as BufferSource));
  else if (hashingAlgorithm === "md5") sum = md5(data);
  else throw new Error(`unsupported hashing algorithm: ${hashingAlgorithm}`);
  if (encoding === "hex") return hexEncode(sum);
  if (encoding === "base64") return b64encode(sum);
  throw new Error(`unsupported encoding: ${encoding}`);
}

export function convertSHA256HashToUUID(value: string): string {
  if (value.length < 32) return "";
  const head = value.slice(0, 32);
  if (!/^[0-9a-fA-F]{32}$/.test(head)) return "";
  const id = Uint8Array.from({ length: 16 }, (_, i) => parseInt(head.slice(i * 2, i * 2 + 2), 16));
  id[6] = (id[6] & 0x0f) | 0x80;
  id[8] = (id[8] & 0x3f) | 0x80;
  const h = hexEncode(id);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const getBase64URLEncoding = (s: string): string =>
  s.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

// --- minimal DER reader/writer (dispatch on structure, never PEM label) ---
type DerNode = { tag: number; content: Uint8Array; children: DerNode[]; raw: Uint8Array };
function readDer(buf: Uint8Array, offset = 0): DerNode {
  const tag = buf[offset];
  let p = offset + 1;
  let len = buf[p++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
  }
  const content = buf.slice(p, p + len);
  const children: DerNode[] = [];
  if (tag === 0x30 || tag === 0x31) {
    let q = 0;
    while (q < content.length) {
      const child = readDer(content, q);
      children.push(child);
      q += child.raw.length;
    }
  }
  return { tag, content, children, raw: buf.slice(offset, p + len) };
}
const derLen = (n: number): number[] =>
  n < 128 ? [n] : n < 256 ? [0x81, n] : n < 65536 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
const tlv = (tag: number, content: Uint8Array): Uint8Array =>
  Uint8Array.from([tag, ...derLen(content.length), ...content]);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const derSeq = (...parts: Uint8Array[]) => tlv(0x30, concat(...parts));
const derSet = (...parts: Uint8Array[]) => tlv(0x31, concat(...parts));
const derInt = (v: bigint): Uint8Array => {
  if (v === 0n) return tlv(0x02, Uint8Array.of(0));
  const bytes: number[] = [];
  for (let x = v; x > 0n; x >>= 8n) bytes.unshift(Number(x & 0xffn));
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(0x02, Uint8Array.from(bytes));
};
const derOid = (arcs: number[]): Uint8Array => {
  const body = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const stack = [arc & 0x7f];
    for (let x = arc >> 7; x > 0; x >>= 7) stack.unshift((x & 0x7f) | 0x80);
    body.push(...stack);
  }
  return tlv(0x06, Uint8Array.from(body));
};
const RSA_OID = [1, 2, 840, 113549, 1, 1, 1];
const SHA256_RSA_OID = [1, 2, 840, 113549, 1, 1, 11];
const algId = (oid: number[]) => derSeq(derOid(oid), tlv(0x05, new Uint8Array(0)));
const oidEquals = (node: DerNode, arcs: number[]): boolean =>
  node.tag === 0x06 && hexEncode(node.raw) === hexEncode(derOid(arcs));

function pemDecode(pem: string): Uint8Array | null {
  const m = pem.match(/-----BEGIN [^-]+-----([A-Za-z0-9+/=\s]+?)-----END [^-]+-----/);
  if (!m) return null;
  try { return b64decode(m[1]); } catch { return null; }
}
function pemEncode(label: string, der: Uint8Array): string {
  const body = b64encode(der).replace(/(.{64})/g, "$1\n").replace(/\n$/, "");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

const RSA_PARAMS = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export async function parseRSAPrivateKeyPEM(privateKeyPEM: string): Promise<CryptoKey> {
  const der = pemDecode(privateKeyPEM);
  if (!der) throw new Error("invalid private key PEM format");
  let pkcs8 = der;
  try {
    const root = readDer(der);
    const second = root.children[1];
    if (second?.tag === 0x30) {
      // PKCS#8: SEQ{version, SEQ{OID,...}, OCTET STRING}
      if (!second.children[0] || !oidEquals(second.children[0], RSA_OID)) {
        throw new Error("key is not an RSA private key");
      }
    } else if (second?.tag === 0x02) {
      // PKCS#1: SEQ{version, modulus, ...} -> wrap as PKCS#8
      pkcs8 = derSeq(derInt(0n), algId(RSA_OID), tlv(0x04, der));
    } else {
      throw new Error("failed to parse private key: asn1: structure error");
    }
  } catch (e) {
    if (e instanceof Error && e.message === "key is not an RSA private key") throw e;
    throw new Error(`failed to parse private key: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return await crypto.subtle.importKey("pkcs8", pkcs8 as BufferSource, RSA_PARAMS, true, ["sign"]);
  } catch (e) {
    throw new Error(`failed to parse private key: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function parseRSAPublicKeyPEM(publicKeyPEM: string): Promise<CryptoKey> {
  const der = pemDecode(publicKeyPEM);
  if (!der) throw new Error("invalid public key PEM format");
  let spki = der;
  try {
    const root = readDer(der);
    const first = root.children[0];
    if (first?.tag === 0x30) {
      if (!first.children[0] || !oidEquals(first.children[0], RSA_OID)) {
        throw new Error("key is not an RSA public key");
      }
    } else if (first?.tag === 0x02) {
      spki = derSeq(algId(RSA_OID), tlv(0x03, concat(Uint8Array.of(0), der)));
    } else {
      throw new Error("failed to parse public key: asn1: structure error");
    }
  } catch (e) {
    if (e instanceof Error && e.message === "key is not an RSA public key") throw e;
    throw new Error(`failed to parse public key: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return await crypto.subtle.importKey("spki", spki as BufferSource, RSA_PARAMS, true, ["verify"]);
  } catch (e) {
    throw new Error(`failed to parse public key: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function signRSASHA256(data: string | Uint8Array, privateKeyPEM: string): Promise<string> {
  // Go's string can hold arbitrary bytes (binary-body fixture); TS needs bytes.
  const key = await parseRSAPrivateKeyPEM(privateKeyPEM).catch((e: Error) => {
    // Go's SignRSASHA256 has its own messages, distinct from the parse helpers.
    if (e.message === "invalid private key PEM format" || e.message === "key is not an RSA private key") throw e;
    throw e;
  });
  try {
    const sig = await crypto.subtle.sign(RSA_PARAMS, key, (typeof data === "string" ? enc.encode(data) : data) as BufferSource);
    return b64encode(new Uint8Array(sig));
  } catch (e) {
    throw new Error(`failed to sign data: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function generateRSAKeyPair(): Promise<[string, string]> {
  const pair = await crypto.subtle.generateKey(
    { ...RSA_PARAMS, modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) },
    true, ["sign", "verify"],
  );
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  // Go emits PKCS#1 ("RSA PRIVATE KEY"): unwrap the PKCS#8 octet string.
  const pkcs1 = readDer(pkcs8).children[2].content;
  return [pemEncode("PUBLIC KEY", spki), pemEncode("RSA PRIVATE KEY", pkcs1)];
}

async function aesKey(masterKey: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  if (masterKey.length !== 32) throw new Error("master key must be exactly 32 bytes for AES-256");
  return crypto.subtle.importKey("raw", masterKey as BufferSource, { name: "AES-GCM" }, false, [usage]);
}

export async function sealAESGCM(plaintext: Uint8Array, masterKey: Uint8Array, aad: Uint8Array | null): Promise<string> {
  const key = await aesKey(masterKey, "encrypt");
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, ...(aad ? { additionalData: aad as BufferSource } : {}) },
    key, plaintext as BufferSource,
  ));
  return b64encode(concat(nonce, ct));
}

export async function unsealAESGCM(base64Ciphertext: string, masterKey: Uint8Array, aad: Uint8Array | null): Promise<Uint8Array> {
  const key = await aesKey(masterKey, "decrypt");
  let ciphertext: Uint8Array;
  try { ciphertext = b64decode(base64Ciphertext); }
  catch (e) { throw new Error(`failed to decode base64 ciphertext: ${e instanceof Error ? e.message : String(e)}`); }
  if (ciphertext.length < 12) throw new Error("ciphertext too short");
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ciphertext.slice(0, 12) as BufferSource, ...(aad ? { additionalData: aad as BufferSource } : {}) },
      key, ciphertext.slice(12) as BufferSource,
    );
    return new Uint8Array(pt);
  } catch (e) {
    throw new Error(`failed to decrypt (key may be invalid, data was tampered with, or the blob belongs to another context): ${e instanceof Error ? e.message : String(e)}`);
  }
}

export const errKeyPairMismatch = new Error("the public key does not match the private key");

function derTime(d: Date): Uint8Array {
  const p = (n: number) => String(n).padStart(2, "0");
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const year = d.getUTCFullYear();
  return year >= 1950 && year < 2050
    ? tlv(0x17, enc.encode(`${p(year % 100)}${rest}`))
    : tlv(0x18, enc.encode(`${year}${rest}`));
}
const derName = (cn: string) => derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), tlv(0x0c, enc.encode(cn)))));

export async function generateSelfSignedCodeSigningCertificateFromPEM(
  publicKeyPEM: string, privateKeyPEM: string, commonName: string, serialNumber: bigint, notBefore: Date,
): Promise<string> {
  const privateKey = await parseRSAPrivateKeyPEM(privateKeyPEM);
  const publicKey = await parseRSAPublicKeyPEM(publicKeyPEM);
  const [privJwk, pubJwk] = await Promise.all([
    crypto.subtle.exportKey("jwk", privateKey),
    crypto.subtle.exportKey("jwk", publicKey),
  ]);
  if (privJwk.n !== pubJwk.n || privJwk.e !== pubJwk.e) throw errKeyPairMismatch;
  const notAfter = new Date(notBefore);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
  const extensions = derSeq(
    derSeq(derOid([2, 5, 29, 15]), tlv(0x01, Uint8Array.of(0xff)), tlv(0x04, tlv(0x03, Uint8Array.of(7, 0x80)))),
    derSeq(derOid([2, 5, 29, 37]), tlv(0x01, Uint8Array.of(0xff)), tlv(0x04, derSeq(derOid([1, 3, 6, 1, 5, 5, 7, 3, 3])))),
  );
  const tbs = derSeq(
    tlv(0xa0, derInt(2n)),
    derInt(serialNumber),
    algId(SHA256_RSA_OID),
    derName(commonName),
    derSeq(derTime(notBefore), derTime(notAfter)),
    derName(commonName),
    spki,
    tlv(0xa3, extensions),
  );
  let signature: Uint8Array;
  try {
    signature = new Uint8Array(await crypto.subtle.sign(RSA_PARAMS, privateKey, tbs as BufferSource));
  } catch (e) {
    throw new Error(`failed to sign and create x509 certificate: ${e instanceof Error ? e.message : String(e)}`);
  }
  return pemEncode("CERTIFICATE", derSeq(tbs, algId(SHA256_RSA_OID), tlv(0x03, concat(Uint8Array.of(0), signature))));
}

export async function generateAPIKey(): Promise<string> {
  return prefixActive + hexEncode(crypto.getRandomValues(new Uint8Array(entropyBytes)));
}

export async function hashPlaintextAPIKey(plaintextKey: string): Promise<string> {
  try {
    return await createHash(enc.encode(plaintextKey), "sha256", "hex");
  } catch (e) {
    throw new Error(`failed to compute token hash: ${e instanceof Error ? e.message : String(e)}`);
  }
}
