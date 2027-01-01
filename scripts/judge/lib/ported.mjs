// Ported-subject adapter: the golden fixtures executed against the
// real TypeScript port modules, imported directly. This is the
// subject the judge exists to judge; lib/reference.mjs is only the
// cross-check oracle (and the fuzz oracle), never the subject.
//
// The adapter is deliberately thin. Bucketing and signing call the
// ported functions as-is. The Go-JSON fixture model (struct fields,
// omitempty, nil collections, RawMessage, ...) is composed from the
// ported encoding_json primitives exactly the way the generated
// marshal<Name> functions compose them (PORTING.md section 4): field
// order and omitempty are composition, every leaf encoding (string
// quoting, float formatting, map key sorting, []byte base64,
// RawMessage compaction, integer ranges) is port code.
//
// Two fixture shapes have no port counterpart and are reported as
// excluded checks with reasons, never as passes:
//   - the uint64 boundary vectors: the port exports no
//     bucketFromUint64; the conversion lives inside bucket() and is
//     pinned device-for-device by the named/bulk vectors plus the
//     fuzz differential against the reference formula.
//   - go-json "escape-html-off" (no port call site disables HTML
//     escaping, so the port has no such option) and
//     "map-invalid-utf8-key" (a Go map[string] key holding invalid
//     UTF-8 cannot be a JS string key; PORTING.md section 3).

import { bucket, inBucket, updateSalt } from "../../../internal/rollout/bucketing.ts";
import { parseRSAPublicKeyPEM, signRSASHA256 } from "../../../internal/crypto/crypto.ts";
import {
  jsonEncodeBool,
  jsonEncodeBytes,
  jsonEncodeFloat,
  jsonEncodeInt64,
  jsonEncodeIntKeyMap,
  jsonEncodeRaw,
  jsonEncodeStringMap,
  jsonEncodeUint64,
  jsonQuote,
} from "../../../internal/gostd/encoding_json.ts";
import { base64StdEncode, base64StdStrictDecode } from "../../../internal/gostd/encoding_base64.ts";
import { utf8Bytes } from "../../../internal/gostd/strings.ts";

// A Go string is a byte sequence and may hold invalid UTF-8. The
// port's JSON boundary represents that state as a lone surrogate:
// jsonQuote emits the \ufffd escape for it, exactly as Go emits one
// escape per invalid byte, while a genuine U+FFFD stays raw. The
// fixture translation therefore maps each invalid byte to one lone
// surrogate and each valid rune to itself; the quoting itself is
// port code. The byte scan follows utf8.DecodeRune: overlong forms,
// surrogate halves, values above U+10FFFF, truncated sequences and
// stray continuation bytes are invalid, one byte at a time.
function goStringBytesToJs(bytes) {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    let size = 0;
    let codePoint = 0;
    let min = 0;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      size = 2; codePoint = b0 & 0x1f; min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      size = 3; codePoint = b0 & 0x0f; min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      size = 4; codePoint = b0 & 0x07; min = 0x10000;
    }
    let valid = size !== 0 && i + size <= bytes.length;
    if (valid) {
      for (let j = 1; j < size; j++) {
        const b = bytes[i + j];
        if (b < 0x80 || b > 0xbf) {
          valid = false;
          break;
        }
        codePoint = (codePoint << 6) | (b & 0x3f);
      }
    }
    if (
      !valid || codePoint < min || codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      out += "\ud800";
      i += 1;
      continue;
    }
    out += String.fromCodePoint(codePoint);
    i += size;
  }
  return out;
}

// encoding/json isEmptyValue over the fixture model: the omitempty
// composition rule generated marshal functions apply per field.
function isEmptyValue(value) {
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
        // struct and non-nil ptr are never empty.
        return false;
    }
  }
  return false;
}

function encodeValue(value) {
  if (value === null || value === undefined) return "null";
  switch (typeof value) {
    case "boolean":
      return jsonEncodeBool(value);
    case "string":
      return jsonQuote(value);
    case "bigint":
      // The fixture model does not distinguish int64 from uint64
      // after decoding; route by range so both port encoders and
      // their boundary checks are exercised.
      return value < 0n || value <= 9223372036854775807n
        ? jsonEncodeInt64(value)
        : jsonEncodeUint64(value);
    case "number":
      return jsonEncodeFloat(value, 64);
    case "object":
      break;
    default:
      throw new Error("json: unsupported type: " + typeof value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(encodeValue).join(",") + "]";
  }
  switch (value.$go) {
    case "nilSlice":
    case "nilMap":
      return "null";
    case "nilBytes":
      return jsonEncodeBytes(null);
    case "bytes":
      return jsonEncodeBytes(value.bytes);
    case "ptr":
      return encodeValue(value.value);
    case "float32":
      return jsonEncodeFloat(value.value, 32);
    case "stringBytes":
      return jsonQuote(goStringBytesToJs(value.bytes));
    case "raw":
      return jsonEncodeRaw(value.json === null ? null : utf8Bytes(value.json));
    case "struct": {
      const parts = [];
      for (const field of value.fields) {
        if (field.omitempty && isEmptyValue(field.value)) continue;
        parts.push(jsonQuote(field.name) + ":" + encodeValue(field.value));
      }
      return "{" + parts.join(",") + "}";
    }
    case "map": {
      const entries = value.entries;
      const intKeyed = entries.length > 0 && entries.every(
        ([key]) => typeof key === "number" || typeof key === "bigint",
      );
      if (intKeyed) {
        return jsonEncodeIntKeyMap(
          entries.map(([key, entryValue]) => [key, encodeValue(entryValue)]),
        );
      }
      // String keys only: an invalid-UTF-8 key is excluded by the
      // golden runner before it reaches here (see header). Anything
      // else reaching this branch is an adapter bug, not a pass.
      for (const [key] of entries) {
        if (typeof key !== "string") {
          throw new Error("ported adapter: non-string map key reached string map encoder");
        }
      }
      return jsonEncodeStringMap(
        entries.map(([key, entryValue]) => [key, encodeValue(entryValue)]),
      );
    }
    default:
      throw new Error("ported adapter: unsupported fixture shape " + String(value.$go));
  }
}

export function portedGoJsonEncode(value, options = {}) {
  if (options.escapeHTML === false) {
    // No port surface: the golden runner excludes this case for the
    // ported subject. Throwing keeps a direct call honest.
    throw new Error("ported adapter: escapeHTML=false has no port counterpart");
  }
  const text = encodeValue(value);
  return options.newline ? text + "\n" : text;
}

// Verify through the port: public-key PEM parsing is port code, the
// signature bytes must be canonical base64 StdEncoding (strict
// decode plus re-encode equality, both port gostd), and the
// verification itself is the same WebCrypto RSASSA-PKCS1-v1_5 the
// port signs with. Parsed keys are cached by PEM; the parse path
// still runs once per distinct key.
const publicKeyCache = new Map();
export async function portedVerify(data, signatureBase64, publicKeyPem) {
  let signature;
  try {
    signature = base64StdStrictDecode(signatureBase64);
  } catch {
    return false;
  }
  if (base64StdEncode(signature) !== signatureBase64) return false;
  let key = publicKeyCache.get(publicKeyPem);
  if (!key) {
    key = await parseRSAPublicKeyPEM(publicKeyPem);
    publicKeyCache.set(publicKeyPem, key);
  }
  return crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    key.cryptoKey,
    signature,
    data,
  );
}

export function portedImpl() {
  return {
    subject: "port",
    bucket,
    inBucket,
    // No exported port counterpart; see header.
    bucketFromUint64: null,
    inBucketValue: null,
    updateSalt,
    sign: (data, privateKeyPem) => signRSASHA256(new Uint8Array(data), privateKeyPem),
    signAlt: null,
    verify: portedVerify,
    verifyAlt: null,
    goJsonEncode: portedGoJsonEncode,
    exclusions: {
      bucketBoundary:
        "port exports no bucketFromUint64; conversion pinned via named/bulk bucket values and fuzz differential",
      goJsonCases: new Map([
        ["escape-html-off", "no port call site disables HTML escaping; port has no such option"],
        ["map-invalid-utf8-key", "invalid-UTF-8 Go map key cannot be a JS string key (PORTING.md section 3)"],
      ]),
    },
  };
}
