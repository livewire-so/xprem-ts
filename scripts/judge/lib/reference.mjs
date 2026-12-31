// Reference implementations whose behaviour the golden fixtures pin down.
//
// These mirror the Go originals (MIT tree) as closely as the JS runtime
// allows. They are judge fixtures, not production ports: when the real
// TypeScript port lands, the golden checks must be re-pointed at the ported
// modules and this file becomes the cross-check, not the subject.
//
// Go sources mirrored:
//   internal/rollout/bucketing.go  Bucket / InBucket / UpdateSalt
//   internal/crypto/crypto.go      SignRSASHA256 / GenerateRSAKeyPair
//   encoding/json                  Marshal semantics (see goJsonEncode)

import { createHash, createSign, createVerify } from "node:crypto";

// ---------------------------------------------------------------------------
// Rollout bucketing
//
// Go (internal/rollout/bucketing.go):
//
//   func Bucket(clientID string, salt string) float64 {
//       if clientID == "" {
//           return 1.0
//       }
//       sum := sha256.Sum256([]byte(clientID + ":" + salt))
//       return float64(binary.BigEndian.Uint64(sum[:8])) / float64(math.MaxUint64)
//   }
//
//   func InBucket(clientID string, salt string, percentage int) bool {
//       return Bucket(clientID, salt) < float64(percentage)/100
//   }
//
// Conversion order matters and is reproduced exactly:
//   1. SHA-256 over the UTF-8 bytes of clientID + ":" + salt.
//   2. First 8 digest bytes as a big-endian uint64 (BigInt here, never a
//      JS number, so no precision is lost before the conversion Go does).
//   3. uint64 -> float64 conversion (round-to-nearest-even; Number(BigInt)
//      does the same), then division by float64(math.MaxUint64), which is
//      exactly 2^64 because MaxUint64 itself rounds up when converted.
//
// Consequences pinned by the golden vectors:
//   - Empty clientID is exactly 1.0, so it is out at every percentage
//     <= 100 (and, because Go does not clamp, *in* at 101).
//   - A hash whose top bytes round up to 2^64 also yields exactly 1.0 for a
//     non-empty clientID, despite the Go doc comment claiming [0, 1).
//   - percentage is not clamped: 0 admits nobody, 100 admits every bucket
//     strictly below 1.0, negative admits nobody, >100 admits everybody.

export const MAX_UINT64 = (1n << 64n) - 1n;

export function bucketFromUint64(value) {
  // float64(value) / float64(math.MaxUint64)
  return Number(value) / Number(MAX_UINT64);
}

export function bucket(clientID, salt) {
  if (clientID === "") {
    return 1.0;
  }
  const sum = createHash("sha256")
    .update(clientID + ":" + salt, "utf8")
    .digest();
  return bucketFromUint64(sum.readBigUInt64BE(0));
}

export function inBucketValue(bucketValue, percentage) {
  return bucketValue < percentage / 100;
}

export function inBucket(clientID, salt, percentage) {
  return inBucketValue(bucket(clientID, salt), percentage);
}

// Go: "update:" + appId + ":" + branchName + ":" + runtimeVersion + ":" + updateId
// Channel rollouts instead use the rollout row's UUID as the salt directly.
export function updateSalt(appId, branchName, runtimeVersion, updateId) {
  return "update:" + appId + ":" + branchName + ":" + runtimeVersion + ":" + updateId;
}

// ---------------------------------------------------------------------------
// RSA signing
//
// Go (internal/crypto/crypto.go, SignRSASHA256):
//   - private key PEM parsed as PKCS#1 first, then PKCS#8;
//   - SHA-256 over the raw bytes of the data string;
//   - rsa.SignPKCS1v15 (deterministic: same key + same bytes = same
//     signature, which is what makes a golden signature value possible);
//   - signature returned base64 StdEncoding (padded, +/ alphabet).
// GenerateRSAKeyPair emits 2048-bit keys: PKCS#1 "RSA PRIVATE KEY" private
// PEM and SPKI "PUBLIC KEY" public PEM.
//
// In the manifest path (internal/services/expo_protocol_service.go,
// signContentBytes / putRawResponse) the signed bytes are exactly the
// json.Marshal output served in the multipart part, and the part header is
//   expo-signature: sig="<base64>", keyid="<key id>"

export function signRSASHA256Node(data, privateKeyPem) {
  const signer = createSign("RSA-SHA256");
  signer.update(data);
  signer.end();
  // node:crypto defaults RSA padding to PKCS#1 v1.5 for RSA-SHA256.
  return signer.sign(privateKeyPem).toString("base64");
}

// Canonical base64 only (Go base64.StdEncoding spelling): Node's decoder
// tolerates extraneous characters, so "???" + a valid signature would
// otherwise verify. Re-encoding must reproduce the input exactly.
export function isCanonicalBase64(value) {
  return typeof value === "string" && value.length > 0 && value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}

export function verifyRSASHA256Node(data, signatureBase64, publicKeyPem) {
  if (!isCanonicalBase64(signatureBase64)) return false;
  const verifier = createVerify("RSA-SHA256");
  verifier.update(data);
  verifier.end();
  return verifier.verify(publicKeyPem, Buffer.from(signatureBase64, "base64"));
}

function pemToDer(pem) {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  return Buffer.from(body, "base64");
}

// WebCrypto only imports PKCS#8 private keys and SPKI public keys, so the
// fixture carries both PEM encodings of the same key. RSASSA-PKCS1-v1_5 with
// SHA-256 is the WebCrypto name for what Go calls SignPKCS1v15+SHA256.
export async function signRSASHA256WebCrypto(data, privateKeyPkcs8Pem) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(privateKeyPkcs8Pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data);
  return Buffer.from(signature).toString("base64");
}

export async function verifyRSASHA256WebCrypto(data, signatureBase64, publicKeySpkiPem) {
  if (!isCanonicalBase64(signatureBase64)) return false;
  const key = await crypto.subtle.importKey(
    "spki",
    pemToDer(publicKeySpkiPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    Buffer.from(signatureBase64, "base64"),
    data,
  );
}

// ---------------------------------------------------------------------------
// Go encoding/json Marshal semantics
//
// Value model: plain JS values cover string / boolean / null / number /
// Array. Go-specific shapes use the tagged wrappers below so fixtures can
// express things JS cannot distinguish (nil slice vs empty slice, []byte,
// struct field order + omitempty, map key sorting, int64 beyond 2^53,
// float32, json.RawMessage).
//
// Semantics reproduced (encoding/json, default HTML escaping on, as used by
// every json.Marshal call in internal/services and internal/handlers; no
// SetEscapeHTML(false) exists in the MIT tree):
//   - struct fields in declaration order, embedded fields promoted in place
//     (fixtures list the promoted order explicitly);
//   - omitempty drops false, 0, "", nil pointer/interface, and empty
//     (len 0) slice/map/array/string. A non-nil pointer to a zero value is
//     NOT empty and is emitted. A struct value is never empty;
//   - nil slice / nil map -> null; empty non-nil slice/map -> [] / {};
//   - []byte -> base64 StdEncoding string; nil []byte -> null;
//   - map keys sorted as their rendered strings in byte order: integer
//     keys are stringified first, so -1, 10, 2 (not -1, 2, 10);
//   - strings: <, >, & escape to \u003c etc. (HTML escaping), U+2028 and
//     U+2029 escape, \n \r \t \b \f use short escapes (verified
//     against Go 1.26 in CI), other control characters use \u00XX,
//     DEL (0x7f) is emitted raw, and each invalid UTF-8 byte becomes the
//     six ASCII bytes "\\ufffd" (not a raw U+FFFD);
//   - numbers: integers as plain digits (int64/uint64 via BigInt, exact
//     beyond 2^53); float64 uses 'f' format for 1e-6 <= |x| < 1e21 and 'e'
//     format outside that range with a cleaned exponent (e-9, not e-09);
//     -0 keeps its sign; NaN/Inf are errors, as in Go;
//   - json.RawMessage is compacted and HTML-escaped in place; a nil
//     RawMessage -> null, but an empty non-nil RawMessage is a Marshal
//     error ("unexpected end of JSON input");
//   - time.Duration marshals as its int64 nanosecond count (plain integer);
//   - Marshal has no trailing newline; Encoder.Encode appends one
//     (options.newline).

export const NIL_SLICE = Object.freeze({ $go: "nilSlice" });
export const NIL_MAP = Object.freeze({ $go: "nilMap" });
export const NIL_BYTES = Object.freeze({ $go: "nilBytes" });

export function goStruct(fields) {
  // fields: [{ name, value, omitempty? }] in declaration order.
  return { $go: "struct", fields };
}
export function goMap(entries) {
  // entries: [[key, value], ...] in arbitrary (insertion) order.
  return { $go: "map", entries };
}
export function goBytes(bytes) {
  return { $go: "bytes", bytes: Uint8Array.from(bytes) };
}
export function goPtr(value) {
  // Non-nil pointer. A nil pointer is plain null.
  return { $go: "ptr", value };
}
export function goRaw(jsonText) {
  // json.RawMessage; null models a nil RawMessage.
  return { $go: "raw", json: jsonText };
}
export function goFloat32(value) {
  return { $go: "float32", value };
}

function isEmptyValue(value) {
  // encoding/json isEmptyValue, over the wrapper model.
  if (value === null || value === undefined) return true;
  if (value === false) return true;
  if (typeof value === "number") return value === 0;
  if (typeof value === "bigint") return value === 0n;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") {
    switch (value.$go) {
      case "nilSlice":
      case "nilMap":
      case "nilBytes":
        return true;
      case "map":
        return value.entries.length === 0;
      case "bytes":
        return value.bytes.length === 0;
      case "raw":
        return value.json === null || value.json.length === 0;
      case "stringBytes":
        return value.bytes.length === 0;
      case "float32":
        return value.value === 0;
      default:
        // struct and ptr are never empty (ptr here is non-nil by model).
        return false;
    }
  }
  return false;
}

const HTML_ESCAPES = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" };

function escapeCodePoint(ch, code, escapeHTML) {
  if (ch === '"') return '\\"';
  if (ch === "\\") return "\\\\";
  if (ch === "\n") return "\\n";
  if (ch === "\r") return "\\r";
  if (ch === "\t") return "\\t";
  if (ch === "\b") return "\\b";
  if (ch === "\f") return "\\f";
  if (escapeHTML && HTML_ESCAPES[ch]) return HTML_ESCAPES[ch];
  if (code === 0x2028) return "\\u2028";
  if (code === 0x2029) return "\\u2029";
  if (code < 0x20) return "\\u" + code.toString(16).padStart(4, "0");
  return ch;
}

export function goJsonEncodeString(str, { escapeHTML = true } = {}) {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const unit = str.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += escapeCodePoint(str.slice(i, i + 2), str.codePointAt(i), escapeHTML);
        i++;
      } else {
        // A lone surrogate has no UTF-8 encoding; Go's scanner would emit
        // the replacement escape for the invalid sequence.
        out += "\\ufffd";
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      out += "\\ufffd";
    } else {
      out += escapeCodePoint(str[i], unit, escapeHTML);
    }
  }
  return out + '"';
}

// A Go string is a byte sequence and may hold invalid UTF-8, which a JS
// string cannot represent. Fixtures therefore pass such strings as bytes;
// keep them tagged so the encoder can apply Go's byte scanner instead of a
// lossy TextDecoder (which collapses malformed sequences into one U+FFFD
// and strips a leading BOM -- Go does neither).
export function goStringFromBytes(bytes) {
  return { $go: "stringBytes", bytes: Uint8Array.from(bytes) };
}

// Decode one UTF-8 sequence the way Go's utf8.DecodeRuneInString does:
// returns [codePoint, size], or [null, 1] for an invalid encoding (overlong
// forms, surrogate halves, values above U+10FFFF, truncated sequences, and
// stray continuation bytes are all invalid, one byte at a time).
function decodeGoRune(bytes, offset) {
  const b0 = bytes[offset];
  if (b0 < 0x80) return [b0, 1];
  const cont = (i) => i < bytes.length && bytes[i] >= 0x80 && bytes[i] <= 0xbf;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (!cont(offset + 1)) return [null, 1];
    return [((b0 & 0x1f) << 6) | (bytes[offset + 1] & 0x3f), 2];
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (!cont(offset + 1) || !cont(offset + 2)) return [null, 1];
    const b1 = bytes[offset + 1];
    // E0: second byte A0-BF (no overlong); ED: 80-9F (no surrogates).
    if (b0 === 0xe0 && b1 < 0xa0) return [null, 1];
    if (b0 === 0xed && b1 > 0x9f) return [null, 1];
    return [((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (bytes[offset + 2] & 0x3f), 3];
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (!cont(offset + 1) || !cont(offset + 2) || !cont(offset + 3)) return [null, 1];
    const b1 = bytes[offset + 1];
    // F0: second byte 90-BF (no overlong); F4: 80-8F (<= U+10FFFF).
    if (b0 === 0xf0 && b1 < 0x90) return [null, 1];
    if (b0 === 0xf4 && b1 > 0x8f) return [null, 1];
    return [
      ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) |
        ((bytes[offset + 2] & 0x3f) << 6) | (bytes[offset + 3] & 0x3f),
      4,
    ];
  }
  return [null, 1];
}

export function goJsonEncodeStringBytes(bytes, { escapeHTML = true } = {}) {
  let out = '"';
  let i = 0;
  while (i < bytes.length) {
    const [code, size] = decodeGoRune(bytes, i);
    if (code === null) {
      // encoding/json writes the escape "\ufffd" per invalid byte and
      // advances exactly one byte, so a truncated 3-byte sequence yields
      // two escapes before the following ASCII byte.
      out += "\\ufffd";
      i += 1;
    } else {
      // Valid sequences are copied raw (a BOM stays a BOM, a genuine
      // U+FFFD stays raw), subject only to the usual escapes.
      out += escapeCodePoint(String.fromCodePoint(code), code, escapeHTML);
      i += size;
    }
  }
  return out + '"';
}

export function goJsonEncodeFloat(value, bitSize = 64) {
  if (Number.isNaN(value) || !Number.isFinite(value)) {
    throw new Error("json: unsupported value: " + String(value));
  }
  if (Object.is(value, -0)) return "-0";
  if (value === 0) return "0";
  let num = value;
  if (bitSize === 32) {
    num = Math.fround(value);
    if (Object.is(num, -0)) return "-0";
    // Shortest decimal that round-trips through float32, as Go's
    // strconv.AppendFloat(..., 32) produces.
    for (let precision = 1; precision <= 17; precision++) {
      const candidate = Number(num.toPrecision(precision));
      if (Math.fround(candidate) === num) {
        num = candidate;
        break;
      }
    }
  }
  const abs = Math.abs(num);
  // Go: fmt 'f' when 1e-6 <= |x| < 1e21, else 'e' with exponent cleanup.
  if (abs >= 1e-6 && abs < 1e21) {
    return expandToFixed(num);
  }
  return expandToExponential(num);
}

function shortestDigits(num) {
  // Decompose JS shortest round-trip form into sign, digits, decimal exponent
  // such that value = 0.digits * 10^exp10, digits without trailing zeros.
  const text = String(Math.abs(num));
  let mantissa = text;
  let exp = 0;
  const eIndex = text.indexOf("e");
  if (eIndex >= 0) {
    mantissa = text.slice(0, eIndex);
    exp = Number(text.slice(eIndex + 1));
  }
  const dot = mantissa.indexOf(".");
  let digits;
  if (dot >= 0) {
    digits = mantissa.slice(0, dot) + mantissa.slice(dot + 1);
    exp += dot;
  } else {
    digits = mantissa;
    exp += mantissa.length;
  }
  // Strip leading zeros (adjusting exponent) and trailing zeros.
  let leading = 0;
  while (leading < digits.length && digits[leading] === "0") leading++;
  digits = digits.slice(leading).replace(/0+$/, "");
  exp -= leading;
  return { sign: num < 0 ? "-" : "", digits, exp };
}

function expandToFixed(num) {
  const { sign, digits, exp } = shortestDigits(num);
  if (exp <= 0) return sign + "0." + "0".repeat(-exp) + digits;
  if (exp >= digits.length) return sign + digits + "0".repeat(exp - digits.length);
  return sign + digits.slice(0, exp) + "." + digits.slice(exp);
}

function expandToExponential(num) {
  const { sign, digits, exp } = shortestDigits(num);
  const mantissa = digits.length === 1 ? digits : digits[0] + "." + digits.slice(1);
  const exponent = exp - 1;
  // Go cleans e-09 to e-9 but keeps the sign: 1e+21, 1e-7.
  const expText = (exponent < 0 ? "e-" : "e+") + Math.abs(exponent);
  return sign + mantissa + expText;
}

function compactRawMessage(jsonText, options) {
  // json.RawMessage marshaling compacts whitespace and applies HTML
  // escaping inside strings (appendCompact with escapeHTML=true). Number
  // literals and existing escape sequences are copied verbatim, so this is
  // a scanner, not a parse/re-encode round trip.
  JSON.parse(jsonText); // validity check; Go errors on invalid RawMessage
  let out = "";
  let inString = false;
  for (let i = 0; i < jsonText.length; i++) {
    const ch = jsonText[i];
    if (inString) {
      if (ch === "\\") {
        out += ch + (jsonText[i + 1] ?? "");
        i++;
      } else if (ch === '"') {
        inString = false;
        out += ch;
      } else if (options.escapeHTML && HTML_ESCAPES[ch]) {
        out += HTML_ESCAPES[ch];
      } else if (ch === "\u2028") {
        out += "\\u2028";
      } else if (ch === "\u2029") {
        out += "\\u2029";
      } else {
        out += ch;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      continue;
    } else {
      out += ch;
    }
  }
  return out;
}

function encodeValue(value, options, fromRaw = false) {
  if (value === null || value === undefined) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return goJsonEncodeString(value, options);
    case "bigint":
      return value.toString(10);
    case "number":
      if (Number.isInteger(value) && Math.abs(value) < 1e21) {
        // Go integer types and whole float64s both render without a
        // decimal point; float formatting below covers the rest.
        return goJsonEncodeFloat(value);
      }
      return goJsonEncodeFloat(value);
    case "object":
      break;
    default:
      throw new Error("json: unsupported type: " + typeof value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => encodeValue(item, options, fromRaw)).join(",") + "]";
  }
  switch (value.$go) {
    case "nilSlice":
    case "nilMap":
    case "nilBytes":
      return "null";
    case "bytes":
      return goJsonEncodeString(Buffer.from(value.bytes).toString("base64"), options);
    case "ptr":
      return encodeValue(value.value, options, fromRaw);
    case "float32":
      return goJsonEncodeFloat(value.value, 32);
    case "stringBytes":
      return goJsonEncodeStringBytes(value.bytes, options);
    case "raw":
      if (value.json === null) return "null";
      if (value.json.length === 0) {
        throw new Error("json: error calling MarshalJSON: unexpected end of JSON input");
      }
      return compactRawMessage(value.json, options);
    case "struct": {
      const parts = [];
      for (const field of value.fields) {
        if (field.omitempty && isEmptyValue(field.value)) continue;
        parts.push(
          goJsonEncodeString(field.name, options) +
            ":" +
            encodeValue(field.value, options, fromRaw),
        );
      }
      return "{" + parts.join(",") + "}";
    }
    case "map": {
      const entries = [...value.entries];
      // Go sorts map keys by their rendered string form in byte order.
      // Integer keys are stringified first (-1, 10, 2), and string keys
      // compare by UTF-8 bytes, which for astral characters differs from
      // JS UTF-16 code-unit order (U+E000 sorts before U+10000).
      const keyBytes = (key) =>
        key && typeof key === "object" && key.$go === "stringBytes"
          ? Buffer.from(key.bytes)
          : Buffer.from(String(key), "utf8");
      const encodeKey = (key) =>
        key && typeof key === "object" && key.$go === "stringBytes"
          ? goJsonEncodeStringBytes(key.bytes, options)
          : goJsonEncodeString(String(key), options);
      entries.sort(([a], [b]) => Buffer.compare(keyBytes(a), keyBytes(b)));
      const parts = entries.map(
        ([key, entryValue]) => encodeKey(key) + ":" + encodeValue(entryValue, options, fromRaw),
      );
      return "{" + parts.join(",") + "}";
    }
    default:
      if (fromRaw) {
        // Plain object re-encoded from a RawMessage: JSON.parse preserves
        // insertion order for string keys, matching Go compaction order.
        const parts = Object.entries(value).map(
          ([key, entryValue]) =>
            goJsonEncodeString(key, options) + ":" + encodeValue(entryValue, options, true),
        );
        return "{" + parts.join(",") + "}";
      }
      throw new Error("json: unsupported value shape: " + JSON.stringify(value).slice(0, 80));
  }
}

export function goJsonEncode(value, options = {}) {
  const { escapeHTML = true, newline = false } = options;
  const text = encodeValue(value, { escapeHTML });
  return newline ? text + "\n" : text;
}
