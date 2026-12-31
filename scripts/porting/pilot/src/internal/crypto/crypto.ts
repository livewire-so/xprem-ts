// Stage-3 pilot divergences: async WebCrypto with whole-input SHA and a local RNG
// default. MD5 (G-13), PEM/DER and the X.509 template (G-15) are implemented here.
// JS strings reject lone surrogates on signed/hashed paths. Date arithmetic uses UTC.
// WebCrypto combines cipher/GCM setup and may supply different low-level error text.

// Local pilot substitute for internal/types/errors.ts. Needed before the sentinel.
class PortError extends Error {
  readonly code: string;
  readonly causes: unknown[];

  constructor(message: string, code = "Error", causes: unknown[] = []) {
    super(message, { cause: causes[0] });
    this.name = "PortError";
    this.code = code;
    this.causes = causes;
  }
}

export const prefixActive = "eoo_";
export const entropyBytes = 32;

export async function createHash(
  data: Uint8Array, hashingAlgorithm: string, encoding: string,
): Promise<string> {
  let h: string;
  switch (hashingAlgorithm) {
    case "sha256":
      h = "SHA-256";
      break;
    case "sha512":
      h = "SHA-512";
      break;
    case "md5":
      h = "MD5";
      break;
    default:
      throw new PortError(`unsupported hashing algorithm: ${hashingAlgorithm}`);
  }
  let sum: Uint8Array;
  try {
    sum = h === "MD5" ? md5(data) : new Uint8Array(await crypto.subtle.digest(h, webBytes(data)));
  } catch (err) {
    throw wrap("unable to write data into hasher", err);
  }
  switch (encoding) {
    case "hex":
      return hex(sum);
    case "base64":
      return base64(sum);
    default:
      throw new PortError(`unsupported encoding: ${encoding}`);
  }
}

// Build the update id from the first 16 bytes of a hex SHA-256 digest.
// Set the version (8, RFC 9562) and variant bits for strict UUID validators.
export function convertSHA256HashToUUID(value: string): string {
  const prefix = new Uint8Array(32);
  if (new TextEncoder().encodeInto(value, prefix).written !== 32) {
    return "";
  }
  const id = new Uint8Array(16);
  for (let i = 0; i < id.length; i++) {
    const high = hexDigit(prefix[2 * i]!);
    const low = hexDigit(prefix[2 * i + 1]!);
    if (high < 0 || low < 0) return "";
    id[i] = (high << 4) | low;
  }
  id[6] = (id[6]! & 0x0f) | 0x80;
  id[8] = (id[8]! & 0x3f) | 0x80;
  const s = hex(id);
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export function getBase64URLEncoding(encodedString: string): string {
  const base64EncodedString = encodedString.replaceAll("+", "-").replaceAll("/", "_");
  return base64EncodedString.replace(/=+$/, "");
}

// Rework (judge binary-body): Go strings hold arbitrary bytes, so the signed
// input is bytes; a string is UTF-8 encoded explicitly.
export async function signRSASHA256(data: string | Uint8Array, privateKeyPEM: string): Promise<string> {
  const privateKey = await parseRSAPrivateKeyPEM(privateKeyPEM);
  try {
    // WebCrypto hashes the exact input bytes as part of signing.
    const signature = await crypto.subtle.sign(rsa.name, privateKey, typeof data === "string" ? utf8(data) : data);
    return base64(new Uint8Array(signature));
  } catch (err) {
    throw wrap("failed to sign data", err);
  }
}

// Generate a new 2048-bit RSA key pair formatted as PEM strings.
export async function generateRSAKeyPair(): Promise<[string, string]> {
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;
  let privPEM: string;
  try {
    ({ privateKey, publicKey } = await crypto.subtle.generateKey(
      { ...rsa, modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) },
      true, ["sign", "verify"],
    ));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
    const privBlock = readSequence(pkcs8);
    privBlock.read(0x02); // version
    privBlock.read(0x30); // AlgorithmIdentifier
    privPEM = encodePEM("RSA PRIVATE KEY", privBlock.read(0x04));
  } catch (err) {
    throw wrap("failed to generate rsa private key", err);
  }
  let pubASN1: ArrayBuffer;
  try {
    pubASN1 = await crypto.subtle.exportKey("spki", publicKey);
  } catch (err) {
    throw wrap("failed to marshal public key", err);
  }
  const pubPEM = encodePEM("PUBLIC KEY", new Uint8Array(pubASN1));
  return [pubPEM, privPEM];
}

// AAD is authenticated but unencrypted. Pass null for data with no context to bind to.
export async function sealAESGCM(
  plaintext: Uint8Array, masterKey: Uint8Array, aad: Uint8Array | null,
): Promise<string> {
  if (masterKey.length !== 32) {
    throw new PortError("master key must be exactly 32 bytes for AES-256");
  }
  const block = await aesBlock(masterKey, "encrypt");
  // Create a unique nonce for this encryption execution.
  let nonce: Uint8Array;
  try {
    nonce = randomBytes(12);
  } catch (err) {
    throw wrap("failed to generate nonce", err);
  }
  // WebCrypto appends the tag. Prefix the nonce as in Go's Seal(nonce, ...).
  try {
    const ciphertext = await crypto.subtle.encrypt(aesGCM(nonce, aad), block, webBytes(plaintext));
    return base64(concat(nonce, new Uint8Array(ciphertext)));
  } catch (err) {
    throw wrap("failed to create GCM", err);
  }
}

// AAD must match the value passed to sealAESGCM, otherwise decryption fails.
export async function unsealAESGCM(
  base64Ciphertext: string, masterKey: Uint8Array, aad: Uint8Array | null,
): Promise<Uint8Array> {
  if (masterKey.length !== 32) {
    throw new PortError("master key must be exactly 32 bytes for AES-256");
  }
  let ciphertext: Uint8Array;
  try {
    ciphertext = decodeBase64(base64Ciphertext);
  } catch (err) {
    throw wrap("failed to decode base64 ciphertext", err);
  }
  const block = await aesBlock(masterKey, "decrypt");
  const nonceSize = 12;
  if (ciphertext.length < nonceSize) {
    throw new PortError("ciphertext too short");
  }
  const nonce = ciphertext.subarray(0, nonceSize);
  const encryptedPayload = ciphertext.subarray(nonceSize);
  try {
    const plaintext = await crypto.subtle.decrypt(aesGCM(nonce, aad), block, webBytes(encryptedPayload));
    return new Uint8Array(plaintext);
  } catch (err) {
    throw wrap(
      "failed to decrypt (key may be invalid, data was tampered with, or the blob belongs to another context)",
      new PortError("cipher: message authentication failed", "Error", [err]),
    );
  }
}

// The public key is not the public half of the private key it was given with.
export const errKeyPairMismatch = new PortError(
  "the public key does not match the private key", "ErrKeyPairMismatch",
);

export async function parseRSAPrivateKeyPEM(privateKeyPEM: string): Promise<CryptoKey> {
  const privBlock = decodePEM(privateKeyPEM);
  if (!privBlock) {
    throw new PortError("invalid private key PEM format");
  }
  try {
    const privateKey = readSequence(privBlock);
    privateKey.read(0x02); // version
    let pkcs8: Uint8Array | null = privBlock;
    if (privateKey.nextTag === 0x02) {
      // PKCS#1 has the modulus immediately after the version.
      pkcs8 = sequence(integer(0n), rsaEncryption, der(0x04, privBlock));
    } else if (!isRSA(privateKey.read(0x30))) {
      pkcs8 = null;
    }
    if (pkcs8) {
      return await crypto.subtle.importKey("pkcs8", webBytes(pkcs8), rsa, true, ["sign"]);
    }
  } catch (err) {
    throw wrap("failed to parse private key", err);
  }
  throw new PortError("key is not an RSA private key");
}

export async function parseRSAPublicKeyPEM(publicKeyPEM: string): Promise<CryptoKey> {
  const pubBlock = decodePEM(publicKeyPEM);
  if (!pubBlock) {
    throw new PortError("invalid public key PEM format");
  }
  try {
    const publicKey = readSequence(pubBlock);
    let spki: Uint8Array | null = pubBlock;
    if (publicKey.nextTag === 0x02) {
      // PKCS#1 starts with the modulus. PKIX starts with AlgorithmIdentifier.
      spki = sequence(rsaEncryption, bitString(pubBlock));
    } else if (!isRSA(publicKey.read(0x30))) {
      spki = null;
    }
    if (spki) {
      return await crypto.subtle.importKey("spki", webBytes(spki), rsa, true, ["verify"]);
    }
  } catch (err) {
    throw wrap("failed to parse public key", err);
  }
  throw new PortError("key is not an RSA public key");
}

// Refuse a mismatched public key. Signing it would yield a certificate that
// could not verify anything the private key signs.
export async function generateSelfSignedCodeSigningCertificateFromPEM(
  publicKeyPEM: string, privateKeyPEM: string, commonName: string,
  serialNumber: bigint, notBefore: Date,
): Promise<string> {
  const privateKey = await parseRSAPrivateKeyPEM(privateKeyPEM);
  const publicKey = await parseRSAPublicKeyPEM(publicKeyPEM);
  const priv = await crypto.subtle.exportKey("jwk", privateKey);
  const pub = await crypto.subtle.exportKey("jwk", publicKey);
  if (priv.n !== pub.n || priv.e !== pub.e) {
    throw errKeyPairMismatch;
  }
  const notAfter = new Date(notBefore);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10);
  return generateSelfSignedCodeSigningCertificate(
    publicKey, privateKey, commonName, serialNumber, notBefore, notAfter,
  );
}

// Self-signed Expo OTA certificate with the two critical extensions defined
// in @expo/code-signing-certificates.
async function generateSelfSignedCodeSigningCertificate(
  publicKey: CryptoKey, privateKey: CryptoKey, commonName: string,
  serialNumber: bigint, notBefore: Date, notAfter: Date,
): Promise<string> {
  // 2.5.29.15 keyUsage: digitalSignature (one significant bit).
  const keyUsageBytes = bitString(Uint8Array.of(0x80), 7);
  // 2.5.29.37 extKeyUsage: 1.3.6.1.5.5.7.3.3 codeSigning.
  const extKeyUsageBytes = sequence(oid(0x2b, 6, 1, 5, 5, 7, 3, 3));
  try {
    if (serialNumber < 0n) throw new PortError("x509: serial number must be positive");
    const name = distinguishedName(commonName);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
    const template = sequence(
      der(0xa0, integer(2n)), // X.509 v3
      integer(serialNumber),
      sha256WithRSAEncryption,
      name, // issuer
      sequence(derTime(notBefore), derTime(notAfter)),
      name, // subject
      spki,
      der(0xa3, sequence(
        criticalExtension(oid(0x55, 0x1d, 15), keyUsageBytes),
        criticalExtension(oid(0x55, 0x1d, 37), extKeyUsageBytes),
      )),
    );
    const signature = await crypto.subtle.sign(rsa.name, privateKey, template);
    if (!await crypto.subtle.verify(rsa.name, publicKey, signature, template)) {
      throw new PortError("x509: signature returned by signer is invalid: crypto/rsa: verification error");
    }
    const derBytes = sequence(template, sha256WithRSAEncryption, bitString(new Uint8Array(signature)));
    return encodePEM("CERTIFICATE", derBytes);
  } catch (err) {
    throw wrap("failed to sign and create x509 certificate", err);
  }
}

// Create a secure, unique plaintext API token for the user.
export async function generateAPIKey(): Promise<string> {
  let tokenBytes: Uint8Array;
  try {
    tokenBytes = randomBytes(entropyBytes);
  } catch (err) {
    throw wrap("failed to source system entropy", err);
  }
  const secretBody = hex(tokenBytes);
  const plaintextKey = prefixActive + secretBody;
  return plaintextKey;
}

export async function hashPlaintextAPIKey(plaintextKey: string): Promise<string> {
  try {
    const hashedValue = await createHash(utf8(plaintextKey), "sha256", "hex");
    return hashedValue;
  } catch (err) {
    throw wrap("failed to compute token hash", err);
  }
}

// Pilot-local replacements for the shared error, byte and entropy helpers.
function wrap(prefix: string, err: unknown): PortError {
  const message = err instanceof Error ? err.message : String(err);
  return new PortError(`${prefix}: ${message}`, "Error", [err]);
}

function randomBytes(length: number, rng: Pick<Crypto, "getRandomValues"> = crypto) {
  return rng.getRandomValues(new Uint8Array(length));
}

// Preserve the view's byte boundaries. WebCrypto requires non-shared input.
function webBytes(bytes: Uint8Array) {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}

function utf8(value: string) {
  if (/[\ud800-\udfff]/u.test(value)) throw new PortError("invalid UTF-8 string");
  return new TextEncoder().encode(value);
}

function concat(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function hexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48;
  if (byte >= 65 && byte <= 70) return byte - 65 + 10;
  if (byte >= 97 && byte <= 102) return byte - 97 + 10;
  return -1;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x4000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
  }
  return btoa(binary);
}

// StdEncoding ignores CR/LF only and requires padding. Preserve byte offsets
// in CorruptInputError even when a newline falls inside a quantum.
function decodeBase64(value: string) {
  const src = new TextEncoder().encode(value);
  function corrupt(offset: number): never {
    throw new PortError(`illegal base64 data at input byte ${offset}`);
  }
  let count = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === 10 || c === 13) continue;
    if (c === 61) {
      if (count < 2) corrupt(i);
      if (count === 2) {
        i++;
        while (src[i] === 10 || src[i] === 13) i++;
        if (i === src.length) corrupt(i);
        if (src[i] !== 61) corrupt(i - 1);
      }
      i++;
      while (src[i] === 10 || src[i] === 13) i++;
      if (i < src.length) corrupt(i);
      count = 0;
      break;
    }
    if (!(c >= 65 && c <= 90 || c >= 97 && c <= 122 ||
          c >= 48 && c <= 57 || c === 43 || c === 47)) corrupt(i);
    count = (count + 1) % 4;
  }
  if (count !== 0) corrupt(src.length - count);
  return Uint8Array.from(atob(value), c => c.codePointAt(0)!);
}

async function aesBlock(masterKey: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("raw", webBytes(masterKey), "AES-GCM", false, [usage]);
  } catch (err) {
    throw wrap("failed to create cipher block", err);
  }
}

function aesGCM(nonce: Uint8Array, aad: Uint8Array | null): AesGcmParams {
  return {
    name: "AES-GCM", tagLength: 128, iv: webBytes(nonce),
    additionalData: aad === null ? new Uint8Array(0) : webBytes(aad),
  };
}

// Local encoding/pem subset. The label pairs BEGIN and END only.
function decodePEM(value: string): Uint8Array | null {
  const lines = value.split(/\r?\n/).map(line => line.replace(/[ \t]+$/, ""));
  let end = "";
  let body = "";
  let headers = false;
  for (const line of lines) {
    if (line.startsWith("-----BEGIN ") && line.endsWith("-----") && line.length >= 16) {
      end = "-----END " + line.slice(11);
      body = "";
      headers = true;
      continue;
    }
    if (!end) continue;
    if (line === end) {
      try {
        return decodeBase64(body);
      } catch {
        // pem.Decode skips malformed blocks and looks for another BEGIN.
        end = "";
      }
    } else if (!headers || !line.includes(":")) {
      headers = false;
      body += line.replace(/[ \t]/g, "");
    }
  }
  return null;
}

function encodePEM(label: string, bytes: Uint8Array): string {
  const body = base64(bytes).match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

// Local DER reader for PKCS#1, PKCS#8 and SubjectPublicKeyInfo.
class DerReader {
  private bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get nextTag(): number | undefined {
    return this.bytes[0];
  }

  read(tag: number): Uint8Array {
    const bytes = this.bytes;
    if (bytes.length === 0) throw new PortError("asn1: syntax error: sequence truncated");
    if (bytes.length === 1) throw new PortError("asn1: syntax error: truncated tag or length");
    let offset = 2;
    let length = bytes[1]!;
    if (length >= 128) {
      const count = length - 128;
      if (count === 0) throw new PortError("asn1: syntax error: indefinite length found (not DER)");
      if (count > bytes.length - offset) throw new PortError("asn1: syntax error: truncated length");
      if (count > 4) throw new PortError("asn1: structure error: length too large");
      if (bytes[offset] === 0) throw new PortError("asn1: structure error: superfluous leading zeros in length");
      length = 0;
      for (let i = 0; i < count; i++) length = 256 * length + bytes[offset++]!;
      if (length < 128) throw new PortError("asn1: structure error: non-minimal length");
    }
    if (bytes[0] !== tag) throw new PortError("asn1: structure error: tags don't match");
    if (length > bytes.length - offset) throw new PortError("asn1: syntax error: data truncated");
    this.bytes = bytes.subarray(offset + length);
    return bytes.subarray(offset, offset + length);
  }
}

function readSequence(bytes: Uint8Array): DerReader {
  const outer = new DerReader(bytes);
  const inner = outer.read(0x30);
  if (outer.nextTag !== undefined) throw new PortError("asn1: syntax error: trailing data");
  return new DerReader(inner);
}

const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const rsaEncryptionOID = Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 1);
const rsaEncryption = sequence(der(0x06, rsaEncryptionOID), der(0x05));
const sha256WithRSAEncryption = sequence(oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 11), der(0x05));

function isRSA(algorithm: Uint8Array): boolean {
  const id = new DerReader(algorithm).read(0x06);
  return id.length === rsaEncryptionOID.length && id.every((byte, i) => byte === rsaEncryptionOID[i]);
}

// Local DER writer for RSA wrappers and the single code signing template.
function der(tag: number, body: Uint8Array = new Uint8Array(0)) {
  if (body.length < 128) return concat(Uint8Array.of(tag, body.length), body);
  const length: number[] = [];
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) length.unshift(n & 0xff);
  return concat(Uint8Array.of(tag, 0x80 | length.length, ...length), body);
}

function sequence(...fields: Uint8Array[]) {
  return der(0x30, concat(...fields));
}

function oid(...encoded: number[]) {
  return der(0x06, Uint8Array.from(encoded));
}

function integer(value: bigint) {
  const bytes: number[] = [];
  do {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  } while (value > 0n);
  if (bytes[bytes.length - 1]! >= 128) bytes.push(0);
  return der(0x02, Uint8Array.from(bytes.reverse()));
}

function bitString(bytes: Uint8Array, unused = 0) {
  return der(0x03, concat(Uint8Array.of(unused), bytes));
}

function distinguishedName(commonName: string) {
  if (!commonName) return sequence();
  const printable = /^[a-zA-Z0-9 '()+,./:=?-]+$/.test(commonName);
  const value = der(printable ? 0x13 : 0x0c, utf8(commonName));
  return sequence(der(0x31, sequence(oid(0x55, 4, 3), value)));
}

function derTime(value: Date) {
  const year = value.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) {
    throw new PortError("asn1: structure error: cannot represent time as GeneralizedTime");
  }
  const digits = value.toISOString().slice(0, 19).replace(/[-T:]/g, "");
  const utc = year >= 1950 && year < 2050;
  return der(utc ? 0x17 : 0x18, utf8((utc ? digits.slice(2) : digits) + "Z"));
}

function criticalExtension(id: Uint8Array, value: Uint8Array) {
  return sequence(id, der(0x01, Uint8Array.of(0xff)), der(0x04, value));
}

// Local crypto/md5 replacement (RFC 1321). Only the final one or two blocks
// need copying. All additions and rotations operate on 32-bit words.
const md5Shifts = [
  7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21,
];
const md5Table = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

function md5(data: Uint8Array): Uint8Array {
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  function block(view: DataView, offset: number): void {
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const shift = md5Shifts[(i >>> 4) * 4 + i % 4]!;
      const word = (a + f + md5Table[i]! + view.getUint32(offset + 4 * g, true)) >>> 0;
      const rotated = (word << shift) | (word >>> (32 - shift));
      a = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const input = new DataView(data.buffer, data.byteOffset, data.length);
  const remaining = data.length % 64;
  const end = data.length - remaining;
  for (let i = 0; i < end; i += 64) block(input, i);

  const tail = new Uint8Array(remaining < 56 ? 64 : 128);
  tail.set(data.subarray(end));
  tail[remaining] = 0x80;
  const padded = new DataView(tail.buffer);
  padded.setBigUint64(tail.length - 8, BigInt(data.length) * 8n, true);
  for (let i = 0; i < tail.length; i += 64) block(padded, i);

  const sum = new DataView(new ArrayBuffer(16));
  sum.setUint32(0, a0, true);
  sum.setUint32(4, b0, true);
  sum.setUint32(8, c0, true);
  sum.setUint32(12, d0, true);
  return new Uint8Array(sum.buffer);
}
