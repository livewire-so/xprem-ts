// Port of crypto.go. Declaration order follows the Go original;
// PEM/DER helpers the Go stdlib provided (encoding/pem, crypto/x509
// key parsing) are implemented here for exactly the shapes this
// package uses. Key parsing dispatches on DER structure, never on
// the PEM label (PORTING.md section 9): a PKCS#1 body under a
// "PRIVATE KEY" or garbage label parses, an EC key under a correct
// label is rejected. Async only at the WebCrypto boundary (D-22);
// hashing stays synchronous through the gostd hashers (D-9).

import { base64StdDecode, base64StdEncode } from "../gostd/encoding_base64.ts";
import { bytesToHex, md5 } from "../gostd/crypto_md5.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import { sha512 } from "../gostd/crypto_sha512.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";
import { createSelfSignedCertificate } from "./x509.ts";

export const prefixActive = "eoo_";
export const entropyBytes = 32;

// Injected RNG (PORTING.md section 8): the judge fixes randomness by
// fixture instead of normalizing it away. The default is the
// web-standard synchronous getRandomValues (D-22).
export type RandomBytes = (length: number) => Uint8Array;

function defaultRandomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function createHash(
  data: Uint8Array,
  hashingAlgorithm: string,
  encoding: string,
): string {
  let sum: Uint8Array;
  switch (hashingAlgorithm) {
    case "sha256":
      sum = sha256(data);
      break;
    case "sha512":
      sum = sha512(data);
      break;
    case "md5":
      sum = md5(data);
      break;
    default:
      throw new PortError(`unsupported hashing algorithm: ${hashingAlgorithm}`);
  }
  switch (encoding) {
    case "hex":
      return bytesToHex(sum);
    case "base64":
      return base64StdEncode(sum);
    default:
      throw new PortError(`unsupported encoding: ${encoding}`);
  }
}

// ConvertSHA256HashToUUID builds the update id from the first 16
// bytes of a hex SHA-256 digest. The version (8, RFC 9562) and
// variant bits are set so strict UUID validators accept the id;
// without them about 7 ids in 8 are rejected.
export function convertSHA256HashToUUID(value: string): string {
  // Go measures and slices bytes; a non-ASCII character counts by
  // its UTF-8 length and fails hex decoding like any non-hex byte.
  let bytes: Uint8Array;
  try {
    bytes = utf8Bytes(value);
  } catch {
    return "";
  }
  if (bytes.length < 32) {
    return "";
  }
  const id = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const high = hexValue(bytes[i * 2]);
    const low = hexValue(bytes[i * 2 + 1]);
    if (high < 0 || low < 0) return "";
    id[i] = (high << 4) | low;
  }
  id[6] = (id[6] & 0x0f) | 0x80;
  id[8] = (id[8] & 0x3f) | 0x80;
  const hex = bytesToHex(id);
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  return -1;
}

export function getBase64UrlEncoding(encodedString: string): string {
  let base64EncodedString = encodedString.split("+").join("-");
  base64EncodedString = base64EncodedString.split("/").join("_");
  while (base64EncodedString.endsWith("=")) {
    base64EncodedString = base64EncodedString.slice(0, -1);
  }
  return base64EncodedString;
}

// --- PEM (encoding/pem subset) ---

export interface PemBlock {
  type: string;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

const pemBegin = "-----BEGIN ";
const pemEnd = "-----END ";
const pemTail = "-----";

// Go pem.Decode: leading non-PEM text lines are skipped, the BEGIN
// line must start at column 0 (leading whitespace on that line means
// no block is found there), optional "Key: Value" headers follow,
// then base64 until the matching END line. Invalid base64 or a
// missing END yields null. Only the first block is returned and the
// label is never validated.
export function pemDecode(data: string): PemBlock | null {
  const lines = data.split("\n").map((line) =>
    line.endsWith("\r") ? line.slice(0, -1) : line,
  );
  for (let start = 0; start < lines.length; start++) {
    const line = lines[start];
    if (!line.startsWith(pemBegin) || !line.endsWith(pemTail)) continue;
    const type = line.slice(pemBegin.length, line.length - pemTail.length);
    if (type === "" || type.includes("-")) continue;
    const headers: Record<string, string> = {};
    let index = start + 1;
    // Headers: lines containing ": " until a blank line. Go only
    // treats the first line after BEGIN as a header candidate set;
    // a base64 line never contains ':' so this is unambiguous.
    while (index < lines.length) {
      const headerLine = lines[index];
      const colon = headerLine.indexOf(":");
      if (colon <= 0 || headerLine.startsWith(pemEnd)) break;
      const key = headerLine.slice(0, colon);
      if (!/^[A-Za-z0-9-]+$/.test(key)) break;
      headers[key] = headerLine.slice(colon + 1).trim();
      index++;
    }
    if (Object.keys(headers).length > 0) {
      if (index >= lines.length || lines[index] !== "") return null;
      index++;
    }
    const bodyLines: string[] = [];
    let foundEnd = false;
    for (; index < lines.length; index++) {
      const bodyLine = lines[index];
      if (bodyLine === `${pemEnd}${type}${pemTail}`) {
        foundEnd = true;
        break;
      }
      bodyLines.push(bodyLine);
    }
    if (!foundEnd) return null;
    let bytes: Uint8Array;
    try {
      bytes = base64StdDecode(bodyLines.join(""));
    } catch {
      return null;
    }
    return { type, headers, bytes };
  }
  return null;
}

// Go pem.EncodeToMemory: BEGIN line, headers in sorted key order
// followed by a blank line, base64 wrapped at 64 columns, END line,
// trailing newline.
export function pemEncode(block: PemBlock): string {
  let out = `${pemBegin}${block.type}${pemTail}\n`;
  const headerKeys = Object.keys(block.headers).sort();
  for (const key of headerKeys) {
    out += `${key}: ${block.headers[key]}\n`;
  }
  if (headerKeys.length > 0) out += "\n";
  const encoded = base64StdEncode(block.bytes);
  for (let i = 0; i < encoded.length; i += 64) {
    out += encoded.slice(i, i + 64) + "\n";
  }
  out += `${pemEnd}${block.type}${pemTail}\n`;
  return out;
}

// --- DER reading for RSA key structures ---

interface DerNode {
  tag: number;
  content: Uint8Array;
  raw: Uint8Array;
  children: DerNode[] | null;
}

class DerError extends Error {}

function readDerNode(bytes: Uint8Array, offset: number): { node: DerNode; next: number } {
  if (offset + 2 > bytes.length) throw new DerError("truncated element");
  const tag = bytes[offset];
  if ((tag & 0x1f) === 0x1f) throw new DerError("multi-byte tag");
  let cursor = offset + 1;
  const firstLength = bytes[cursor++];
  let length: number;
  if (firstLength < 0x80) {
    length = firstLength;
  } else {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0) throw new DerError("indefinite length");
    if (lengthBytes > 4) throw new DerError("length too large");
    if (cursor + lengthBytes > bytes.length) throw new DerError("truncated length");
    if (bytes[cursor] === 0) throw new DerError("non-minimal length");
    length = 0;
    for (let i = 0; i < lengthBytes; i++) length = length * 256 + bytes[cursor++];
    if (length < 0x80) throw new DerError("non-minimal length");
  }
  if (cursor + length > bytes.length) throw new DerError("truncated content");
  const content = bytes.subarray(cursor, cursor + length);
  const raw = bytes.subarray(offset, cursor + length);
  let children: DerNode[] | null = null;
  if ((tag & 0x20) !== 0) {
    children = [];
    let childOffset = 0;
    while (childOffset < content.length) {
      const child = readDerNode(content, childOffset);
      children.push(child.node);
      childOffset = child.next;
    }
  }
  return { node: { tag, content, raw, children }, next: cursor + length };
}

function parseDer(bytes: Uint8Array): DerNode {
  const { node, next } = readDerNode(bytes, 0);
  if (next !== bytes.length) throw new DerError("trailing data");
  return node;
}

function derSequenceChildren(node: DerNode): DerNode[] {
  if (node.tag !== 0x30 || node.children === null) {
    throw new DerError("expected SEQUENCE");
  }
  return node.children;
}

function derIntegerValue(node: DerNode): bigint {
  if (node.tag !== 0x02 || node.content.length === 0) {
    throw new DerError("expected INTEGER");
  }
  let value = 0n;
  for (const byte of node.content) value = (value << 8n) | BigInt(byte);
  if ((node.content[0] & 0x80) !== 0) {
    value -= 1n << BigInt(node.content.length * 8);
  }
  return value;
}

function derOidString(node: DerNode): string {
  if (node.tag !== 0x06 || node.content.length === 0) {
    throw new DerError("expected OID");
  }
  const arcs: number[] = [Math.floor(node.content[0] / 40), node.content[0] % 40];
  if (arcs[0] > 2) {
    arcs[1] += (arcs[0] - 2) * 40;
    arcs[0] = 2;
  }
  let value = 0;
  let inArc = false;
  for (let i = 1; i < node.content.length; i++) {
    value = value * 128 + (node.content[i] & 0x7f);
    inArc = true;
    if ((node.content[i] & 0x80) === 0) {
      arcs.push(value);
      value = 0;
      inArc = false;
    }
  }
  if (inArc) throw new DerError("truncated OID");
  return arcs.join(".");
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return new Uint8Array([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([tag]), derLength(content.length), content]);
}

// AlgorithmIdentifier for rsaEncryption with NULL parameters, as Go
// marshals it in PKCS#8/SPKI.
const rsaAlgorithmIdentifier = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);
const oidRsaEncryption = "1.2.840.113549.1.1.1";

interface RsaComponents {
  modulus: bigint;
  exponent: bigint;
}

// PKCS#1 RSAPrivateKey ::= SEQUENCE { version, n, e, d, p, q, ... }
function parsePkcs1PrivateKey(der: Uint8Array): RsaComponents {
  const fields = derSequenceChildren(parseDer(der));
  if (fields.length < 9) throw new DerError("PKCS#1 private key has too few fields");
  const version = derIntegerValue(fields[0]);
  if (version !== 0n) throw new DerError("multi-prime RSA keys are not supported");
  const modulus = derIntegerValue(fields[1]);
  const exponent = derIntegerValue(fields[2]);
  if (modulus <= 0n || exponent <= 0n) throw new DerError("invalid RSA modulus/exponent");
  return { modulus, exponent };
}

// PKCS#1 RSAPublicKey ::= SEQUENCE { n, e }
function parsePkcs1PublicKey(der: Uint8Array): RsaComponents {
  const fields = derSequenceChildren(parseDer(der));
  if (fields.length !== 2) throw new DerError("PKCS#1 public key must have two fields");
  const modulus = derIntegerValue(fields[0]);
  const exponent = derIntegerValue(fields[1]);
  if (modulus <= 0n || exponent <= 0n) throw new DerError("invalid RSA modulus/exponent");
  return { modulus, exponent };
}

function wrapPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  return derTlv(
    0x30,
    concatBytes([
      new Uint8Array([0x02, 0x01, 0x00]),
      rsaAlgorithmIdentifier,
      derTlv(0x04, pkcs1Der),
    ]),
  );
}

function wrapSpki(pkcs1PublicDer: Uint8Array): Uint8Array {
  return derTlv(
    0x30,
    concatBytes([
      rsaAlgorithmIdentifier,
      derTlv(0x03, concatBytes([new Uint8Array([0]), pkcs1PublicDer])),
    ]),
  );
}

// Extracts the inner PKCS#1 DER from a PKCS#8 structure; returns the
// algorithm OID when it is not rsaEncryption so the caller can
// produce Go's "key is not an RSA ..." error.
function unwrapPkcs8(der: Uint8Array): { oid: string; inner: Uint8Array } {
  const fields = derSequenceChildren(parseDer(der));
  if (fields.length < 3) throw new DerError("PKCS#8 has too few fields");
  if (derIntegerValue(fields[0]) !== 0n) throw new DerError("unsupported PKCS#8 version");
  const algorithm = derSequenceChildren(fields[1]);
  if (algorithm.length === 0) throw new DerError("missing algorithm OID");
  const oid = derOidString(algorithm[0]);
  if (fields[2].tag !== 0x04) throw new DerError("expected private key OCTET STRING");
  return { oid, inner: fields[2].content };
}

function unwrapSpki(der: Uint8Array): { oid: string; inner: Uint8Array } {
  const fields = derSequenceChildren(parseDer(der));
  if (fields.length !== 2) throw new DerError("SPKI must have two fields");
  const algorithm = derSequenceChildren(fields[0]);
  if (algorithm.length === 0) throw new DerError("missing algorithm OID");
  const oid = derOidString(algorithm[0]);
  if (fields[1].tag !== 0x03 || fields[1].content.length === 0) {
    throw new DerError("expected public key BIT STRING");
  }
  if (fields[1].content[0] !== 0) throw new DerError("public key BIT STRING has unused bits");
  return { oid, inner: fields[1].content.subarray(1) };
}

export class RsaPublicKey {
  readonly modulus: bigint;
  readonly exponent: bigint;
  readonly spkiDer: Uint8Array;
  readonly cryptoKey: CryptoKey;

  constructor(options: {
    modulus: bigint;
    exponent: bigint;
    spkiDer: Uint8Array;
    cryptoKey: CryptoKey;
  }) {
    this.modulus = options.modulus;
    this.exponent = options.exponent;
    this.spkiDer = options.spkiDer;
    this.cryptoKey = options.cryptoKey;
  }

  // Go rsa.PublicKey.Equal: same modulus and exponent.
  equal(other: RsaPublicKey): boolean {
    return this.modulus === other.modulus && this.exponent === other.exponent;
  }
}

export class RsaPrivateKey {
  readonly modulus: bigint;
  readonly exponent: bigint;
  readonly publicKey: RsaPublicKey;
  readonly pkcs8Der: Uint8Array;
  readonly cryptoKey: CryptoKey;

  constructor(options: {
    modulus: bigint;
    exponent: bigint;
    publicKey: RsaPublicKey;
    pkcs8Der: Uint8Array;
    cryptoKey: CryptoKey;
  }) {
    this.modulus = options.modulus;
    this.exponent = options.exponent;
    this.publicKey = options.publicKey;
    this.pkcs8Der = options.pkcs8Der;
    this.cryptoKey = options.cryptoKey;
  }
}

const rsaImportAlgorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

async function importRsaPublicKey(
  components: RsaComponents,
  spkiDer: Uint8Array,
): Promise<RsaPublicKey> {
  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    spkiDer as BufferSource,
    rsaImportAlgorithm,
    false,
    ["verify"],
  );
  return new RsaPublicKey({ ...components, spkiDer, cryptoKey });
}

export async function parseRSAPrivateKeyPEM(
  privateKeyPEM: string,
): Promise<RsaPrivateKey> {
  const block = pemDecode(privateKeyPEM);
  if (block === null) {
    throw new PortError("invalid private key PEM format");
  }
  let components: RsaComponents;
  let pkcs8Der: Uint8Array;
  try {
    components = parsePkcs1PrivateKey(block.bytes);
    pkcs8Der = wrapPkcs8(block.bytes);
  } catch {
    // Go falls back to PKCS#8 and surfaces that parse's error.
    let unwrapped: { oid: string; inner: Uint8Array };
    try {
      unwrapped = unwrapPkcs8(block.bytes);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(`failed to parse private key: ${detail}`, {
        causes: [err],
      });
    }
    if (unwrapped.oid !== oidRsaEncryption) {
      throw new PortError("key is not an RSA private key");
    }
    try {
      components = parsePkcs1PrivateKey(unwrapped.inner);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(`failed to parse private key: ${detail}`, {
        causes: [err],
      });
    }
    pkcs8Der = block.bytes;
  }
  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8Der as BufferSource,
      rsaImportAlgorithm,
      false,
      ["sign"],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to parse private key: ${detail}`, { causes: [err] });
  }
  // The public half: rebuild its PKCS#1 form from n/e for SPKI wrap.
  const publicKey = await importRsaPublicKey(
    components,
    wrapSpki(derPkcs1PublicKey(components)),
  );
  return new RsaPrivateKey({ ...components, publicKey, pkcs8Der, cryptoKey });
}

function derInteger(value: bigint): Uint8Array {
  const magnitude: number[] = [];
  let remaining = value;
  while (remaining > 0n) {
    magnitude.unshift(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  if (magnitude.length === 0) magnitude.push(0);
  if ((magnitude[0] & 0x80) !== 0) magnitude.unshift(0);
  return derTlv(0x02, new Uint8Array(magnitude));
}

function derPkcs1PublicKey(components: RsaComponents): Uint8Array {
  return derTlv(
    0x30,
    concatBytes([derInteger(components.modulus), derInteger(components.exponent)]),
  );
}

export async function parseRSAPublicKeyPEM(
  publicKeyPEM: string,
): Promise<RsaPublicKey> {
  const block = pemDecode(publicKeyPEM);
  if (block === null) {
    throw new PortError("invalid public key PEM format");
  }
  let components: RsaComponents;
  let spkiDer: Uint8Array;
  try {
    components = parsePkcs1PublicKey(block.bytes);
    spkiDer = wrapSpki(block.bytes);
  } catch {
    let unwrapped: { oid: string; inner: Uint8Array };
    try {
      unwrapped = unwrapSpki(block.bytes);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(`failed to parse public key: ${detail}`, {
        causes: [err],
      });
    }
    if (unwrapped.oid !== oidRsaEncryption) {
      throw new PortError("key is not an RSA public key");
    }
    try {
      components = parsePkcs1PublicKey(unwrapped.inner);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(`failed to parse public key: ${detail}`, {
        causes: [err],
      });
    }
    spkiDer = block.bytes;
  }
  try {
    return await importRsaPublicKey(components, spkiDer);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to parse public key: ${detail}`, { causes: [err] });
  }
}

// data is bytes, not string: Go's string carries arbitrary bytes
// and a JS string cannot (PORTING.md section 9). Callers with text
// UTF-8-encode explicitly (gostd utf8Bytes rejects lone surrogates).
export async function signRSASHA256(
  data: Uint8Array,
  privateKeyPEM: string,
): Promise<string> {
  const privateKey = await parseRSAPrivateKeyPEM(privateKeyPEM);
  let signature: ArrayBuffer;
  try {
    signature = await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey.cryptoKey,
      data as BufferSource,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to sign data: ${detail}`, { causes: [err] });
  }
  return base64StdEncode(new Uint8Array(signature));
}

// GenerateRSAKeyPair generates a new 2048-bit RSA key pair formatted
// as PEM strings: [publicKeyPEM, privateKeyPEM], Go's return order.
export async function generateRSAKeyPair(): Promise<[string, string]> {
  let keyPair: CryptoKeyPair;
  try {
    keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to generate rsa private key: ${detail}`, {
      causes: [err],
    });
  }
  let publicKeyPEM: string;
  let privateKeyPEM: string;
  try {
    const spkiDer = new Uint8Array(
      await crypto.subtle.exportKey("spki", keyPair.publicKey),
    );
    publicKeyPEM = pemEncode({ type: "PUBLIC KEY", headers: {}, bytes: spkiDer });
    const pkcs8Der = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", keyPair.privateKey),
    );
    // Go marshals the private half as PKCS#1; extract it from PKCS#8.
    const { inner: pkcs1Der } = unwrapPkcs8(pkcs8Der);
    privateKeyPEM = pemEncode({
      type: "RSA PRIVATE KEY",
      headers: {},
      bytes: pkcs1Der,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to marshal public key: ${detail}`, {
      causes: [err],
    });
  }
  return [publicKeyPEM, privateKeyPEM];
}

// SealAESGCM encrypts plaintext using a 32-byte master key and
// returns a base64 encoded string. aad is authenticated but not
// encrypted: it binds the ciphertext to the context it belongs to,
// so a blob sealed under one context cannot be opened under
// another. UnsealAESGCM must be given the exact same aad. Pass null
// for data that has no context to bind to.
export async function sealAESGCM(
  plaintext: Uint8Array,
  masterKey: Uint8Array,
  aad: Uint8Array | null,
  randomBytes: RandomBytes = defaultRandomBytes,
): Promise<string> {
  if (masterKey.length !== 32) {
    throw new PortError("master key must be exactly 32 bytes for AES-256");
  }
  const key = await importAesKey(masterKey);
  // Create a unique nonce for this encryption execution; the
  // ciphertext is appended directly to the nonce payload, matching
  // Go's Seal(nonce, nonce, plaintext, aad) layout byte-for-byte.
  const nonce = randomBytes(12);
  if (nonce.length !== 12) {
    throw new PortError("failed to generate nonce: random source returned wrong length");
  }
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce as BufferSource,
        additionalData: (aad ?? new Uint8Array(0)) as BufferSource,
      },
      key,
      plaintext as BufferSource,
    ),
  );
  return base64StdEncode(concatBytes([nonce, sealed]));
}

// UnsealAESGCM decrypts a base64 encoded ciphertext string using
// the 32-byte master key. aad must match the value passed to
// SealAESGCM, otherwise decryption fails.
export async function unsealAESGCM(
  base64Ciphertext: string,
  masterKey: Uint8Array,
  aad: Uint8Array | null,
): Promise<Uint8Array> {
  if (masterKey.length !== 32) {
    throw new PortError("master key must be exactly 32 bytes for AES-256");
  }
  let ciphertext: Uint8Array;
  try {
    ciphertext = base64StdDecode(base64Ciphertext);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to decode base64 ciphertext: ${detail}`, {
      causes: [err],
    });
  }
  const key = await importAesKey(masterKey);
  const nonceSize = 12;
  if (ciphertext.length < nonceSize) {
    throw new PortError("ciphertext too short");
  }
  // Extract the nonce from the front and the actual encrypted text
  // from the back.
  const nonce = ciphertext.subarray(0, nonceSize);
  const encryptedPayload = ciphertext.subarray(nonceSize);
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: nonce as BufferSource,
        additionalData: (aad ?? new Uint8Array(0)) as BufferSource,
      },
      key,
      encryptedPayload as BufferSource,
    );
    return new Uint8Array(plaintext);
  } catch (err) {
    throw new PortError(
      "failed to decrypt (key may be invalid, data was tampered with, or " +
        "the blob belongs to another context): cipher: message authentication failed",
      { causes: [err] },
    );
  }
}

async function importAesKey(masterKey: Uint8Array): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey(
      "raw",
      masterKey as BufferSource,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to create cipher block: ${detail}`, {
      causes: [err],
    });
  }
}

// ErrKeyPairMismatch means a public key is not the public half of
// the private key it was given with.
export const errKeyPairMismatch = new PortError(
  "the public key does not match the private key",
  { code: "ErrKeyPairMismatch" },
);

// GenerateSelfSignedCodeSigningCertificateFromPEM refuses a public
// key that does not match the private key: minting would sign it
// anyway, and the certificate could not verify anything the private
// key signs. notBeforeNs is bigint nanoseconds since the Unix
// epoch; notAfter is 10 calendar years later (Go AddDate(10, 0, 0)
// normalization, so 2024-02-29 + 10 years lands on 2034-03-01).
export async function generateSelfSignedCodeSigningCertificateFromPEM(
  publicKeyPEM: string,
  privateKeyPEM: string,
  commonName: string,
  serialNumber: bigint,
  notBeforeNs: bigint,
): Promise<string> {
  const privateKey = await parseRSAPrivateKeyPEM(privateKeyPEM);
  const publicKey = await parseRSAPublicKeyPEM(publicKeyPEM);
  if (!privateKey.publicKey.equal(publicKey)) {
    throw errKeyPairMismatch;
  }
  const notAfterNs = addYearsNs(notBeforeNs, 10);
  let derBytes: Uint8Array;
  try {
    derBytes = await createSelfSignedCertificate(
      {
        serialNumber,
        commonName,
        notBeforeNs,
        notAfterNs,
        publicKeySpkiDer: publicKey.spkiDer,
      },
      privateKey.cryptoKey,
    );
  } catch (err) {
    if (err instanceof TypeError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to sign and create x509 certificate: ${detail}`, {
      causes: [err],
    });
  }
  return pemEncode({ type: "CERTIFICATE", headers: {}, bytes: derBytes });
}

// Go time.AddDate(years, 0, 0) on a UTC instant: same month/day/
// time-of-day, with out-of-range days normalized forward (Feb 29 in
// a non-leap target year becomes Mar 1). Sub-second nanoseconds are
// preserved.
function addYearsNs(ns: bigint, years: number): bigint {
  const nsPerDay = 86_400_000_000_000n;
  let days = ns / nsPerDay;
  let remainder = ns % nsPerDay;
  if (remainder < 0n) {
    days -= 1n;
    remainder += nsPerDay;
  }
  const { year, month, day } = civilFromDays(Number(days));
  const targetDays = daysFromCivilNormalized(year + years, month, day);
  return BigInt(targetDays) * nsPerDay + remainder;
}

function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) /
      365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day };
}

// daysFromCivil with Go time.Date normalization: day may overflow
// the month (Feb 29 -> Mar 1 in a non-leap year).
function daysFromCivilNormalized(year: number, month: number, day: number): number {
  const firstOfMonth = daysFromCivil(year, month, 1);
  return firstOfMonth + (day - 1);
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

// GenerateAPIKey creates a secure, unique plaintext API token for
// the user. Synchronous: getRandomValues does not color async
// (D-22); randomness is injectable for the judge.
export function generateAPIKey(randomBytes: RandomBytes = defaultRandomBytes): string {
  const tokenBytes = randomBytes(entropyBytes);
  if (tokenBytes.length !== entropyBytes) {
    throw new PortError(
      "failed to source system entropy: random source returned wrong length",
    );
  }
  const secretBody = bytesToHex(tokenBytes);
  return `${prefixActive}${secretBody}`;
}

export function hashPlaintextAPIKey(plaintextKey: string): string {
  // utf8Bytes rejects lone surrogates with TypeError before hashing
  // (PORTING.md section 3); Go hashes the string's bytes as-is.
  return createHash(utf8Bytes(plaintextKey), "sha256", "hex");
}
