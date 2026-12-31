// encoding/json boundary helpers (PORTING.md section 4): string
// quoting with HTML escaping, RawMessage compaction, whole-input
// unmarshal bounds, and struct field lookup. Per-struct marshal/decode
// pairs live with their types; these are the shared primitives they
// build on.

import { GoStdError } from "./errors.ts";
import { goStringCompare, goStringFromUtf8 } from "./strings.ts";

// Go encoding/json string encoding with HTML escaping on (the
// json.Marshal default): <, >, & become \u003c etc., U+2028/U+2029
// are escaped, control characters use \n \r \t or \u00XX, and DEL
// (0x7f) passes through literally, as in Go. Invalid UTF-8 becomes
// U+FFFD in Go; a JS string cannot hold invalid UTF-8, so the only
// input reaching that path is a lone surrogate - and JSON marshal is
// the one place PORTING.md section 3 permits Go's own substitution
// instead of a TypeError.
export function goJsonQuote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const ch = s[i];
    switch (ch) {
      case '"': out += '\\"'; continue;
      case "\\": out += "\\\\"; continue;
      case "\n": out += "\\n"; continue;
      case "\r": out += "\\r"; continue;
      case "\t": out += "\\t"; continue;
      case "<": out += "\\u003c"; continue;
      case ">": out += "\\u003e"; continue;
      case "&": out += "\\u0026"; continue;
    }
    if (code < 0x20) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else if (code === 0x2028) {
      out += "\\u2028";
    } else if (code === 0x2029) {
      out += "\\u2029";
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += ch + s[i + 1];
        i++;
      } else {
        out += "\\ufffd";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\\ufffd";
    } else {
      out += ch;
    }
  }
  return out + '"';
}

// Compacts a json.RawMessage the way Go's marshal does: insignificant
// whitespace removed, HTML escaping applied to literal <, >, & and
// U+2028/U+2029 inside strings, while existing escape sequences,
// number literals (1.0, 1e2), and duplicate keys survive unchanged.
// An empty RawMessage and invalid JSON are marshal errors in Go, not
// null and not passthrough; a nil RawMessage is the caller's null.
export function goJsonCompactRaw(raw: Uint8Array): string {
  const text = goStringFromUtf8(raw);
  if (text.length === 0) {
    throw new GoStdError(
      "json: error calling MarshalJSON for type json.RawMessage: unexpected end of JSON input",
    );
  }
  try {
    JSON.parse(text);
  } catch {
    throw new GoStdError(
      "json: error calling MarshalJSON for type json.RawMessage: invalid character in JSON input",
    );
  }
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === '"') {
      // Copy the string token lexically: escape sequences pass through
      // byte-identical, literal HTML-escapable characters are escaped.
      out += ch;
      i++;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\") {
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (c === '"') {
          out += c;
          i++;
          break;
        }
        if (c === "<") out += "\\u003c";
        else if (c === ">") out += "\\u003e";
        else if (c === "&") out += "\\u0026";
        else if (c === "\u2028") out += "\\u2028";
        else if (c === "\u2029") out += "\\u2029";
        else out += c;
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Parses JSON with json.Unmarshal bounds: the whole input, no trailing
// data, empty input is "unexpected end of JSON input". Returns the
// platform-parsed value for interface{}-shaped targets (numbers as
// float64, as Go decodes into interface{}).
//
// TODO(port): struct decoding (D-21) - (duplicate-key merge, null no-op, slice
// backing reuse, int64 precision) is per-struct decoder work, not this
// boundary helper.
export function goJsonUnmarshal(bytes: Uint8Array): unknown {
  const text = goStringFromUtf8(bytes);
  if (text.trim() === "") {
    throw new GoStdError("unexpected end of JSON input");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new GoStdError("invalid character in JSON input");
  }
}

// Struct field lookup for a decoded object: an exact tag/name match
// wins; otherwise Go falls back to a case-insensitive match. Returns
// undefined when neither exists (the field keeps its zero value).
export function goJsonField(
  obj: Record<string, unknown>,
  tag: string,
): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, tag)) {
    return obj[tag];
  }
  const folded = tag.toLowerCase();
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === folded) {
      return obj[key];
    }
  }
  return undefined;
}

// Go map[string]... marshal: keys sorted bytewise, values already
// encoded by the caller. Integer-like keys would be reordered by a JS
// object, so the encoder takes entries explicitly (PORTING.md
// section 4).
export function goJsonEncodeStringMap(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const sorted = [...entries].sort((a, b) => goStringCompare(a[0], b[0]));
  const parts = sorted.map(([k, v]) => `${goJsonQuote(k)}:${v}`);
  return "{" + parts.join(",") + "}";
}
