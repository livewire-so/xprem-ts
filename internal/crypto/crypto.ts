// Port of crypto.go. Mirrored declarations follow the Go original's
// order; PEM/DER helpers the Go stdlib provided (encoding/pem,
// crypto/x509 key parsing, crypto/rsa validation) are implemented
// after them for exactly the shapes this package uses. Key parsing
// dispatches on DER structure, never on the PEM label (PORTING.md
// section 9): a PKCS#1 body under a "PRIVATE KEY" or garbage label
// parses, an EC key under a correct label is rejected. RSA private
// keys are validated inside the port (exponent, modulus = p*q,
// d*e = 1 mod lcm(p-1, q-1), CRT consistency, primality) instead
// of trusting WebCrypto import, whose acceptance differs between
// Node and Bun; a validated key is re-encoded canonically for
// import, so Go-accepted encodings WebCrypto would reject (extra
// trailing fields, partial CRT, PKCS#8 version/attributes) sign
// identically. Async only at the WebCrypto boundary (D-22);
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

// data is bytes, not string: Go's string carries arbitrary bytes
// and a JS string cannot (PORTING.md section 9). Callers with text
// UTF-8-encode explicitly (gostd utf8Bytes rejects lone surrogates).
// Validated signing keys, bounded and keyed by the PEM fingerprint
// (never the PEM itself). Parsing re-runs the synchronous BigInt
// primality/CRT validation (~100 ms for a 2048-bit key), so a
// signature-cache miss must not repeat it per request: concurrent
// cold misses coalesce on one import, and a retired key falls out
// by FIFO eviction. Callers still resolve the currently authorized
// key before signing, so rotation/retirement stays effective; a
// failed parse is never cached.
const signingKeyCacheLimit = 8;
const signingKeyCache = new Map<string, Promise<RsaPrivateKey>>();

function validatedSigningKey(privateKeyPEM: string): Promise<RsaPrivateKey> {
  const fingerprint = bytesToHex(sha256(utf8Bytes(privateKeyPEM)));
  const cached = signingKeyCache.get(fingerprint);
  if (cached !== undefined) {
    return cached;
  }
  const pending = parseRSAPrivateKeyPEM(privateKeyPEM);
  signingKeyCache.set(fingerprint, pending);
  pending.catch(() => {
    if (signingKeyCache.get(fingerprint) === pending) {
      signingKeyCache.delete(fingerprint);
    }
  });
  while (signingKeyCache.size > signingKeyCacheLimit) {
    const oldest = signingKeyCache.keys().next().value;
    if (oldest === undefined) break;
    signingKeyCache.delete(oldest);
  }
  return pending;
}

export async function signRSASHA256(
  data: Uint8Array,
  privateKeyPEM: string,
): Promise<string> {
  const privateKey = await validatedSigningKey(privateKeyPEM);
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
    // Go marshals the private half as PKCS#1; extract it from PKCS#8
    // and re-encode canonically from the validated components.
    const { inner: pkcs1Der } = unwrapPkcs8(pkcs8Der);
    privateKeyPEM = pemEncode({
      type: "RSA PRIVATE KEY",
      headers: {},
      bytes: derPkcs1PrivateKey(parsePkcs1PrivateKey(pkcs1Der)),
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
  components: RsaPublicComponents,
): Promise<RsaPublicKey> {
  const spkiDer = wrapSpki(derPkcs1PublicKey(components));
  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    spkiDer as BufferSource,
    rsaImportAlgorithm,
    false,
    ["verify"],
  );
  return new RsaPublicKey({ ...components, spkiDer, cryptoKey });
}

// Go order: PKCS#1 first, PKCS#8 fallback, non-RSA rejected. One
// deliberate message divergence: when the DER is recognizably a
// PKCS#1 private key but the key itself is invalid (bad exponent,
// modulus, CRT), Go surfaces the PKCS#8 fallback's ASN.1 error;
// the port surfaces the validation error in Go's x509/crypto/rsa
// form instead. Acceptance is identical either way — no byte
// string is both a structurally valid PKCS#1 key and a valid
// PKCS#8 key, so the fallback can never rescue it.
export async function parseRSAPrivateKeyPEM(
  privateKeyPEM: string,
): Promise<RsaPrivateKey> {
  const block = pemDecode(privateKeyPEM);
  if (block === null) {
    throw new PortError("invalid private key PEM format");
  }
  let components: RsaPrivateComponents;
  try {
    components = parsePkcs1PrivateKey(block.bytes);
  } catch (err) {
    if (err instanceof DerError && err.validation) {
      throw new PortError(`failed to parse private key: ${err.message}`, {
        causes: [err],
      });
    }
    // Go falls back to PKCS#8 and surfaces that parse's error.
    let unwrapped: { oid: string; inner: Uint8Array };
    try {
      unwrapped = unwrapPkcs8(block.bytes);
    } catch (unwrapErr) {
      const detail =
        unwrapErr instanceof Error ? unwrapErr.message : String(unwrapErr);
      throw new PortError(`failed to parse private key: ${detail}`, {
        causes: [unwrapErr],
      });
    }
    if (unwrapped.oid !== oidRsaEncryption) {
      throw new PortError("key is not an RSA private key");
    }
    try {
      components = parsePkcs1PrivateKey(unwrapped.inner);
    } catch (innerErr) {
      const detail =
        innerErr instanceof Error ? innerErr.message : String(innerErr);
      throw new PortError(`failed to parse private key: ${detail}`, {
        causes: [innerErr],
      });
    }
  }
  // Go's rsa signing refuses keys below 1024 bits; WebCrypto
  // acceptance varies by runtime, so the floor is enforced here,
  // at parse-for-signing, covering every signing path that parses
  // through this function. Recorded divergence: Go parses an
  // undersized key and fails only when signing.
  if (components.modulus.toString(2).length < 1024) {
    throw new PortError(
      "failed to parse private key: crypto/rsa: modulus must be at least 1024 bits",
    );
  }
  const pkcs8Der = wrapPkcs8(derPkcs1PrivateKey(components));
  let cryptoKey: CryptoKey;
  let publicKey: RsaPublicKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8Der as BufferSource,
      rsaImportAlgorithm,
      false,
      ["sign"],
    );
    publicKey = await importRsaPublicKey(components);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to parse private key: ${detail}`, {
      causes: [err],
    });
  }
  return new RsaPrivateKey({
    modulus: components.modulus,
    exponent: components.exponent,
    publicKey,
    pkcs8Der,
    cryptoKey,
  });
}

export async function parseRSAPublicKeyPEM(
  publicKeyPEM: string,
): Promise<RsaPublicKey> {
  const block = pemDecode(publicKeyPEM);
  if (block === null) {
    throw new PortError("invalid public key PEM format");
  }
  let components: RsaPublicComponents;
  try {
    components = parsePkcs1PublicKey(block.bytes);
  } catch (err) {
    if (err instanceof DerError && err.validation) {
      throw new PortError(`failed to parse public key: ${err.message}`, {
        causes: [err],
      });
    }
    let unwrapped: { oid: string; inner: Uint8Array };
    try {
      unwrapped = unwrapSpki(block.bytes);
    } catch (unwrapErr) {
      if (unwrapErr instanceof DerError && unwrapErr.validation) {
        throw new PortError(
          `failed to parse public key: ${unwrapErr.message}`,
          { causes: [unwrapErr] },
        );
      }
      const detail =
        unwrapErr instanceof Error ? unwrapErr.message : String(unwrapErr);
      throw new PortError(`failed to parse public key: ${detail}`, {
        causes: [unwrapErr],
      });
    }
    if (unwrapped.oid !== oidRsaEncryption) {
      throw new PortError("key is not an RSA public key");
    }
    try {
      components = parsePkcs1PublicKey(unwrapped.inner);
    } catch (innerErr) {
      const detail =
        innerErr instanceof Error ? innerErr.message : String(innerErr);
      throw new PortError(`failed to parse public key: ${detail}`, {
        causes: [innerErr],
      });
    }
  }
  try {
    return await importRsaPublicKey(components);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to parse public key: ${detail}`, {
      causes: [err],
    });
  }
}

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
export function generateApiKey(randomBytes: RandomBytes = defaultRandomBytes): string {
  const tokenBytes = randomBytes(entropyBytes);
  if (tokenBytes.length !== entropyBytes) {
    throw new PortError(
      "failed to source system entropy: random source returned wrong length",
    );
  }
  const secretBody = bytesToHex(tokenBytes);
  return `${prefixActive}${secretBody}`;
}

export function hashPlaintextApiKey(plaintextKey: string): string {
  // utf8Bytes rejects lone surrogates with TypeError before hashing
  // (PORTING.md section 3); Go hashes the string's bytes as-is.
  return createHash(utf8Bytes(plaintextKey), "sha256", "hex");
}

// --- PEM (encoding/pem subset) ---

export interface PemBlock {
  type: string;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

const pemStart = "\n-----BEGIN ";
const pemEnd = "\n-----END ";
const pemEndOfLine = "-----";

// Go getLine: first \n-delimited line (a \r before the \n is
// dropped), trailing spaces/tabs trimmed, plus the remainder and
// the consumed byte count.
function pemGetLine(data: string): {
  line: string;
  rest: string;
  consumed: number;
} {
  let i = data.indexOf("\n");
  let j: number;
  if (i < 0) {
    i = data.length;
    j = i;
  } else {
    j = i + 1;
    if (i > 0 && data[i - 1] === "\r") i--;
  }
  return {
    line: data.slice(0, i).replace(/[ \t]+$/, ""),
    rest: data.slice(j),
    consumed: j,
  };
}

// Go bytes.TrimSpace: unicode.IsSpace on both ends.
const goSpacePattern =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

function trimGoSpace(value: string): string {
  return value.replace(goSpacePattern, "");
}

// Go pem.Decode, transliterated: find the first END line, then the
// last BEGIN line before it (repeated BEGIN lines without a
// matching END are skipped, so a broken first block does not hide
// a valid later one, and the block Go would pick is the block
// picked here — key selection must never diverge). The label is
// whatever sits between "BEGIN " and the trailing dashes: empty,
// spaces, and dashes are all accepted, and the END label must
// match it exactly. Header lines are any lines containing a colon
// (key/value TrimSpace'd, spaces and underscores in keys fine); no
// blank line is required after them. Body spaces/tabs are removed
// and the rest is standard base64 (newlines ignored by the
// decoder). A block that fails any check is skipped past its END
// line and the search continues; no block at all yields null.
export function pemDecode(data: string): PemBlock | null {
  let rest = data;
  let endTrailerIndex = 0;
  for (;;) {
    if (endTrailerIndex < 0 || endTrailerIndex > rest.length) {
      return null;
    }
    rest = rest.slice(endTrailerIndex);
    let endIndex = rest.indexOf(pemEnd);
    if (endIndex < 0) return null;
    endTrailerIndex = endIndex + pemEnd.length;
    const beginIndex = rest
      .slice(0, endIndex)
      .lastIndexOf(pemStart.slice(1));
    if (beginIndex < 0 || (beginIndex > 0 && rest[beginIndex - 1] !== "\n")) {
      continue;
    }
    rest = rest.slice(beginIndex + pemStart.length - 1);
    endIndex -= beginIndex + pemStart.length - 1;
    endTrailerIndex -= beginIndex + pemStart.length - 1;
    const typeResult = pemGetLine(rest);
    rest = typeResult.rest;
    endIndex -= typeResult.consumed;
    endTrailerIndex -= typeResult.consumed;
    if (!typeResult.line.endsWith(pemEndOfLine)) continue;
    const typeLine = typeResult.line.slice(
      0,
      typeResult.line.length - pemEndOfLine.length,
    );
    const headers: Record<string, string> = {};
    for (;;) {
      if (rest.length === 0) return null;
      const { line, rest: next, consumed } = pemGetLine(rest);
      const colon = line.indexOf(":");
      if (colon < 0) break;
      headers[trimGoSpace(line.slice(0, colon))] = trimGoSpace(
        line.slice(colon + 1),
      );
      rest = next;
      endIndex -= consumed;
      endTrailerIndex -= consumed;
    }
    // If there were headers, there must be a newline between the
    // headers and the END line, so endIndex should be >= 0.
    if (Object.keys(headers).length > 0 && endIndex < 0) continue;
    // After the "-----" of the ending line, there should be the
    // same type and then a final five dashes, and the line must
    // end with only whitespace (getLine trims spaces/tabs).
    let endTrailer = rest.slice(endTrailerIndex);
    const endTrailerLen = typeLine.length + pemEndOfLine.length;
    if (endTrailer.length < endTrailerLen) continue;
    const restOfEndLine = endTrailer.slice(endTrailerLen);
    endTrailer = endTrailer.slice(0, endTrailerLen);
    if (
      !endTrailer.startsWith(typeLine) ||
      !endTrailer.endsWith(pemEndOfLine)
    ) {
      continue;
    }
    if (pemGetLine(restOfEndLine).line.length !== 0) continue;
    let bytes: Uint8Array = new Uint8Array(0);
    if (endIndex > 0) {
      const base64Data = rest.slice(0, endIndex).replace(/[ \t]/g, "");
      try {
        bytes = base64StdDecode(base64Data);
      } catch {
        continue;
      }
    }
    return { type: typeLine, headers, bytes };
  }
}

// Go pem.EncodeToMemory: BEGIN line, Proc-Type header first then
// the rest in sorted key order, a blank line after headers, base64
// wrapped at 64 columns, END line, trailing newline. A header key
// containing a colon is an encode error in Go (EncodeToMemory
// returns nil); here it throws, since no caller may emit a block
// Go would refuse to write.
export function pemEncode(block: PemBlock): string {
  for (const key of Object.keys(block.headers)) {
    if (key.includes(":")) {
      throw new PortError(
        "pem: cannot encode a header key that contains a colon",
      );
    }
  }
  let out = `${pemStart.slice(1)}${block.type}${pemEndOfLine}\n`;
  const headerKeys = Object.keys(block.headers).sort();
  const procTypeIndex = headerKeys.indexOf("Proc-Type");
  if (procTypeIndex > 0) {
    headerKeys.splice(procTypeIndex, 1);
    headerKeys.unshift("Proc-Type");
  }
  for (const key of headerKeys) {
    out += `${key}: ${block.headers[key]}\n`;
  }
  if (headerKeys.length > 0) out += "\n";
  const encoded = base64StdEncode(block.bytes);
  for (let i = 0; i < encoded.length; i += 64) {
    out += encoded.slice(i, i + 64) + "\n";
  }
  out += `${pemEnd.slice(1)}${block.type}${pemEndOfLine}\n`;
  return out;
}

// --- DER reading for RSA key structures ---
//
// Children are parsed lazily, one level at a time, mirroring Go
// encoding/asn1 struct decoding: trailing elements of a SEQUENCE
// with no matching struct field are ignored without being parsed,
// so garbage (or deep nesting) in an ignored field cannot reject
// a key Go accepts, and recursion depth is capped where parsing
// actually descends. A depth or structure failure is a DerError
// in Go's asn1/x509 message form, never a RangeError.

const maxDerDepth = 32;

interface DerNode {
  tag: number;
  content: Uint8Array;
  raw: Uint8Array;
  depth: number;
}

class DerError extends Error {
  // True when the DER was recognizably the expected key structure
  // but the key material itself is invalid (Go x509/crypto/rsa
  // validation), as opposed to a structural mismatch that should
  // fall through to the next format attempt.
  readonly validation: boolean;

  constructor(message: string, validation = false) {
    super(message);
    this.validation = validation;
  }
}

function readDerNode(
  bytes: Uint8Array,
  offset: number,
  depth: number,
): { node: DerNode; next: number } {
  if (depth > maxDerDepth) {
    throw new DerError("asn1: syntax error: element nested too deeply");
  }
  if (offset + 2 > bytes.length) {
    throw new DerError("asn1: syntax error: truncated element");
  }
  let tag = bytes[offset];
  let cursor = offset + 1;
  if ((tag & 0x1f) === 0x1f) {
    // Multi-byte tag number: Go asn1 reads it and the element then
    // simply does not match any expected field tag (an ignored
    // trailing element may carry one). Mark it with a tag value no
    // expected tag equals, after consuming the base-128 number.
    let tagByte = 0x80;
    while ((tagByte & 0x80) !== 0) {
      if (cursor >= bytes.length) {
        throw new DerError("asn1: syntax error: truncated element");
      }
      tagByte = bytes[cursor++];
    }
    tag = 0x100 | (tag & 0xe0);
  }
  if (cursor >= bytes.length) {
    throw new DerError("asn1: syntax error: truncated element");
  }
  const firstLength = bytes[cursor++];
  let length: number;
  if (firstLength < 0x80) {
    length = firstLength;
  } else {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0) {
      throw new DerError("asn1: syntax error: indefinite length");
    }
    if (lengthBytes > 4) {
      throw new DerError("asn1: syntax error: length too large");
    }
    if (cursor + lengthBytes > bytes.length) {
      throw new DerError("asn1: syntax error: truncated length");
    }
    if (bytes[cursor] === 0) {
      throw new DerError("asn1: syntax error: non-minimal length");
    }
    length = 0;
    for (let i = 0; i < lengthBytes; i++) length = length * 256 + bytes[cursor++];
    if (length < 0x80) {
      throw new DerError("asn1: syntax error: non-minimal length");
    }
  }
  if (cursor + length > bytes.length) {
    throw new DerError("asn1: syntax error: truncated element");
  }
  const content = bytes.subarray(cursor, cursor + length);
  const raw = bytes.subarray(offset, cursor + length);
  return {
    node: { tag, content, raw, depth },
    next: cursor + length,
  };
}

function parseDer(bytes: Uint8Array): DerNode {
  const { node, next } = readDerNode(bytes, 0, 0);
  if (next !== bytes.length) {
    throw new DerError("asn1: syntax error: trailing data");
  }
  return node;
}

// Incremental SEQUENCE field reader, mirroring Go asn1 struct
// decoding: fields are read one at a time, optional fields peek
// without consuming on a tag mismatch, and whatever remains after
// the struct's fields is ignored without being parsed at all.
interface DerFieldReader {
  peek(): DerNode | null;
  next(): DerNode | null;
  require(): DerNode;
}

function derFieldReader(node: DerNode): DerFieldReader {
  if (node.tag !== 0x30) {
    throw new DerError(
      "asn1: structure error: tags don't match (16 vs " +
        `{class:0 tag:${node.tag & 0x1f} length:${node.content.length} isCompound:${(node.tag & 0x20) !== 0}})`,
    );
  }
  let offset = 0;
  let peeked: { node: DerNode; next: number } | null = null;
  const peek = (): DerNode | null => {
    if (peeked === null && offset < node.content.length) {
      peeked = readDerNode(node.content, offset, node.depth + 1);
    }
    return peeked?.node ?? null;
  };
  const next = (): DerNode | null => {
    const field = peek();
    if (field !== null && peeked !== null) {
      offset = peeked.next;
      peeked = null;
    }
    return field;
  };
  return {
    peek,
    next,
    require(): DerNode {
      const field = next();
      if (field === null) {
        throw new DerError("asn1: syntax error: sequence truncated");
      }
      return field;
    },
  };
}

function derIntegerValue(node: DerNode): bigint {
  if (node.tag !== 0x02) {
    throw new DerError(
      "asn1: structure error: tags don't match (2 vs " +
        `{class:0 tag:${node.tag & 0x1f} length:${node.content.length} isCompound:${(node.tag & 0x20) !== 0}})`,
    );
  }
  if (node.content.length === 0) {
    throw new DerError("asn1: syntax error: integer with zero length");
  }
  // Go asn1 checkInteger: DER integers are minimally encoded.
  if (node.content.length > 1) {
    const first = node.content[0];
    const second = node.content[1];
    if (
      (first === 0x00 && (second & 0x80) === 0) ||
      (first === 0xff && (second & 0x80) !== 0)
    ) {
      throw new DerError("asn1: syntax error: integer not minimally encoded");
    }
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
    throw new DerError("asn1: syntax error: invalid object identifier");
  }
  const arcs: number[] = [Math.floor(node.content[0] / 40), node.content[0] % 40];
  if (arcs[0] > 2) {
    arcs[1] += (arcs[0] - 2) * 40;
    arcs[0] = 2;
  }
  let value = 0;
  let inArc = false;
  for (let i = 1; i < node.content.length; i++) {
    if (!inArc && node.content[i] === 0x80) {
      // Base-128 arc with a leading zero group is not DER.
      throw new DerError("asn1: syntax error: invalid object identifier");
    }
    value = value * 128 + (node.content[i] & 0x7f);
    inArc = true;
    if ((node.content[i] & 0x80) === 0) {
      arcs.push(value);
      value = 0;
      inArc = false;
    }
  }
  if (inArc) {
    throw new DerError("asn1: syntax error: invalid object identifier");
  }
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

// AlgorithmIdentifier for rsaEncryption with NULL parameters, as Go
// marshals it in PKCS#8/SPKI.
const rsaAlgorithmIdentifier = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);
const oidRsaEncryption = "1.2.840.113549.1.1.1";

// --- RSA key validation (crypto/x509 + crypto/rsa Validate) ---

interface RsaPublicComponents {
  modulus: bigint;
  exponent: bigint;
}

interface RsaPrivateComponents extends RsaPublicComponents {
  privateExponent: bigint;
  primeP: bigint;
  primeQ: bigint;
  exponentP: bigint;
  exponentQ: bigint;
  coefficient: bigint;
}

function validationError(message: string): DerError {
  return new DerError(message, true);
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

function modInverse(value: bigint, modulus: bigint): bigint {
  let [oldR, r] = [value % modulus, modulus];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const quotient = oldR / r;
    [oldR, r] = [r, oldR - quotient * r];
    [oldS, s] = [s, oldS - quotient * s];
  }
  return ((oldS % modulus) + modulus) % modulus;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = base % modulus;
  let remaining = exponent;
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
    remaining >>= 1n;
  }
  return result;
}

// Miller-Rabin with the first twelve prime bases, after trial
// division by them: the same sanity-check strength as Go's
// ProbablyPrime call in rsa.Validate. A composite that passes
// twelve bases is not a realistic stored-key accident, and the
// modulus/exponent/CRT congruences below still have to hold.
const smallPrimes = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];

function isProbablePrime(candidate: bigint): boolean {
  if (candidate < 2n) return false;
  for (const prime of smallPrimes) {
    if (candidate === prime) return true;
    if (candidate % prime === 0n) return false;
  }
  let oddPart = candidate - 1n;
  let powersOfTwo = 0;
  while ((oddPart & 1n) === 0n) {
    oddPart >>= 1n;
    powersOfTwo++;
  }
  for (const base of smallPrimes) {
    let value = modPow(base, oddPart, candidate);
    if (value === 1n || value === candidate - 1n) continue;
    let composite = true;
    for (let i = 1; i < powersOfTwo; i++) {
      value = (value * value) % candidate;
      if (value === candidate - 1n) {
        composite = false;
        break;
      }
    }
    if (composite) return false;
  }
  return true;
}

// PKCS#1 RSAPrivateKey ::= SEQUENCE { version, n, e, d, p, q,
// dP?, dQ?, qInv?, otherPrimeInfos? }. Go asn1 semantics: the CRT
// fields are optional (a partial key without them parses and is
// completed by Precompute), an optional field whose tag does not
// match is skipped, and trailing elements past the struct are
// ignored unparsed. Version above 1 is rejected; version 1 with
// no additional primes is a two-prime key. Additional primes
// (true multi-prime) are the one Go-accepted shape the port
// rejects, because WebCrypto cannot import them on either
// runtime: a recorded divergence, in Go's error form.
function parsePkcs1PrivateKey(der: Uint8Array): RsaPrivateComponents {
  const fields = derFieldReader(parseDer(der));
  const version = derIntegerValue(fields.require());
  const modulus = derIntegerValue(fields.require());
  const exponent = derIntegerValue(fields.require());
  const privateExponent = derIntegerValue(fields.require());
  const primeP = derIntegerValue(fields.require());
  const primeQ = derIntegerValue(fields.require());
  // Optional CRT integers, consumed only while the tag matches.
  const crt: Array<bigint | null> = [null, null, null];
  for (let i = 0; i < 3; i++) {
    const field = fields.peek();
    if (field === null || field.tag !== 0x02) break;
    fields.next();
    crt[i] = derIntegerValue(field);
  }
  const hasAdditionalPrimes = fields.peek()?.tag === 0x30;
  if (version > 1n) {
    throw validationError("x509: unsupported private key version");
  }
  if (
    modulus <= 0n ||
    privateExponent <= 0n ||
    primeP <= 0n ||
    primeQ <= 0n ||
    crt.some((value) => value !== null && value <= 0n)
  ) {
    throw validationError(
      "x509: private key contains zero or negative value",
    );
  }
  if (hasAdditionalPrimes) {
    throw validationError(
      "x509: multi-prime RSA keys are not supported",
    );
  }
  // crypto/rsa checkPub, then Validate's congruences.
  if (exponent < 3n) {
    throw validationError("crypto/rsa: public exponent too small");
  }
  if (exponent > 2147483647n) {
    throw validationError("crypto/rsa: public exponent too large");
  }
  if (
    primeP <= 2n ||
    primeQ <= 2n ||
    primeP === primeQ ||
    !isProbablePrime(primeP) ||
    !isProbablePrime(primeQ)
  ) {
    throw validationError("crypto/rsa: prime factor is composite");
  }
  if (primeP * primeQ !== modulus) {
    throw validationError("crypto/rsa: invalid modulus");
  }
  const pMinus1 = primeP - 1n;
  const qMinus1 = primeQ - 1n;
  const lcm = (pMinus1 / gcd(pMinus1, qMinus1)) * qMinus1;
  if (
    (exponent & 1n) === 0n ||
    (privateExponent * exponent) % lcm !== 1n
  ) {
    throw validationError("crypto/rsa: invalid exponents");
  }
  // CRT values, when present, must be exactly the canonical ones;
  // a damaged CRT is rejected, never silently recomputed (Go's
  // post-1.24 default; the x509rsacrt GODEBUG escape is not
  // honored). Absent values are computed.
  const exponentP = privateExponent % pMinus1;
  const exponentQ = privateExponent % qMinus1;
  const coefficient = modInverse(primeQ, primeP);
  if (
    (crt[0] !== null && crt[0] !== exponentP) ||
    (crt[1] !== null && crt[1] !== exponentQ) ||
    (crt[2] !== null && crt[2] !== coefficient)
  ) {
    throw validationError("crypto/rsa: invalid CRT parameters");
  }
  return {
    modulus,
    exponent,
    // d reduced mod lcm signs identically and is the canonical
    // representative WebCrypto accepts.
    privateExponent: privateExponent % lcm,
    primeP,
    primeQ,
    exponentP,
    exponentQ,
    coefficient,
  };
}

// PKCS#1 RSAPublicKey ::= SEQUENCE { n, e, ...trailing ignored }.
// Go's parser accepts e = 1 and even e; the port rejects both as
// a recorded security divergence (an e = 1 public key makes every
// signature a bare padded hash, and even e has no private
// counterpart), in crypto/rsa's error form.
function parsePkcs1PublicKey(der: Uint8Array): RsaPublicComponents {
  const fields = derFieldReader(parseDer(der));
  const modulus = derIntegerValue(fields.require());
  const exponent = derIntegerValue(fields.require());
  if (modulus <= 0n || exponent <= 0n) {
    throw validationError(
      "x509: public key contains zero or negative value",
    );
  }
  if (exponent > 2147483647n) {
    throw validationError(
      "x509: public key contains large public exponent",
    );
  }
  if (exponent < 3n) {
    throw validationError("crypto/rsa: public exponent too small");
  }
  if ((exponent & 1n) === 0n) {
    throw validationError("crypto/rsa: invalid exponents");
  }
  return { modulus, exponent };
}

function derPkcs1PrivateKey(components: RsaPrivateComponents): Uint8Array {
  return derTlv(
    0x30,
    concatBytes([
      derInteger(0n),
      derInteger(components.modulus),
      derInteger(components.exponent),
      derInteger(components.privateExponent),
      derInteger(components.primeP),
      derInteger(components.primeQ),
      derInteger(components.exponentP),
      derInteger(components.exponentQ),
      derInteger(components.coefficient),
    ]),
  );
}

function derPkcs1PublicKey(components: RsaPublicComponents): Uint8Array {
  return derTlv(
    0x30,
    concatBytes([
      derInteger(components.modulus),
      derInteger(components.exponent),
    ]),
  );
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
// produce Go's "key is not an RSA ..." error. Go's pkcs8 struct
// has no version check and omits the optional attributes, so any
// version value and any trailing fields are accepted and ignored;
// algorithm parameters are likewise unchecked for RSA. The
// canonical re-encode at import is what WebCrypto sees.
function unwrapPkcs8(der: Uint8Array): { oid: string; inner: Uint8Array } {
  const fields = derFieldReader(parseDer(der));
  derIntegerValue(fields.require()); // version: present, value unchecked
  const algorithm = derFieldReader(fields.require());
  const oid = derOidString(algorithm.require());
  const privateKey = fields.require();
  if (privateKey.tag !== 0x04) {
    throw new DerError(
      "asn1: structure error: tags don't match (4 vs " +
        `{class:0 tag:${privateKey.tag & 0x1f} length:${privateKey.content.length} isCompound:${(privateKey.tag & 0x20) !== 0}})`,
    );
  }
  return { oid, inner: privateKey.content };
}

// SubjectPublicKeyInfo ::= SEQUENCE { algorithm, subjectPublicKey,
// ...trailing ignored }. For rsaEncryption the parameters must be
// absent or NULL (RFC 3279); anything else is rejected in Go's
// form instead of being handed to WebCrypto, whose parameter
// handling differs by runtime.
function unwrapSpki(der: Uint8Array): { oid: string; inner: Uint8Array } {
  const fields = derFieldReader(parseDer(der));
  const algorithm = derFieldReader(fields.require());
  const oid = derOidString(algorithm.require());
  if (oid === oidRsaEncryption) {
    const parameters = algorithm.peek();
    if (
      parameters !== null &&
      (parameters.tag !== 0x05 || parameters.content.length !== 0)
    ) {
      throw validationError(
        "x509: RSA public key parameters must be NULL",
      );
    }
  }
  const publicKey = fields.require();
  if (publicKey.tag !== 0x03 || publicKey.content.length === 0) {
    throw new DerError(
      "asn1: structure error: tags don't match (3 vs " +
        `{class:0 tag:${publicKey.tag & 0x1f} length:${publicKey.content.length} isCompound:${(publicKey.tag & 0x20) !== 0}})`,
    );
  }
  if (publicKey.content[0] !== 0) {
    throw new DerError(
      "asn1: syntax error: public key BIT STRING has unused bits",
    );
  }
  return { oid, inner: publicKey.content.subarray(1) };
}
