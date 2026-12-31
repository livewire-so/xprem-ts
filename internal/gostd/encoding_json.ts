// encoding/json boundary helpers (PORTING.md section 4): string
// quoting with HTML escaping, RawMessage compaction, whole-input
// unmarshal bounds, and struct field lookup. Per-struct marshal/decode
// pairs live with their types; these are the shared primitives they
// build on.

import { PortError } from "../types/errors.ts";
import { equalFold, stringCompare, stringFromUtf8 } from "./strings.ts";

// Go encoding/json string encoding with HTML escaping on (the
// json.Marshal default): <, >, & become \u003c etc., U+2028/U+2029
// are escaped, control characters use \n \r \t or \u00XX, and DEL
// (0x7f) passes through literally, as in Go. Invalid UTF-8 becomes
// U+FFFD in Go; a JS string cannot hold invalid UTF-8, so the only
// input reaching that path is a lone surrogate - and JSON marshal is
// the one place PORTING.md section 3 permits Go's own substitution
// instead of a TypeError.
export function jsonQuote(s: string): string {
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
// Recorded divergence: the invalid-JSON message is reduced to
// "invalid character in JSON input" where Go names the offending
// character and offset (SyntaxError). Full scanner messages arrive
// with the D-21 raw-token scan (stage4-freeze.md section 16); no
// caller may branch on this message text meanwhile.
export function jsonCompactRaw(raw: Uint8Array): string {
  const text = stringFromUtf8(raw);
  if (text.length === 0) {
    throw new PortError(
      "json: error calling MarshalJSON for type json.RawMessage: unexpected end of JSON input",
    );
  }
  try {
    JSON.parse(text);
  } catch {
    throw new PortError(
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

// Parses JSON with json.Unmarshal bounds: the whole input, no
// trailing data, empty input is "unexpected end of JSON input".
// Returns the platform-parsed value for interface{}-shaped targets
// (numbers as float64, as Go decodes into interface{}).
//
// Go bounds the platform parser does not enforce, enforced here:
// - Only space/tab/CR/LF are JSON whitespace; a NBSP (or any other
//   Unicode space) is Go's "invalid character" error, not padding.
// - A number literal outside float64 range (1e999) is Go's
//   UnmarshalTypeError, not Infinity.
// Recorded divergence: other syntax errors keep the reduced
// "invalid character in JSON input" message (see jsonCompactRaw);
// Go's scanner names the character and offset. The D-21 raw-token
// scan gate (stage4-freeze.md sections 2 and 16) owns full
// message parity and the struct-decoder semantics (duplicate-key
// merge, null no-op, slice-backing reuse, int64 precision); this
// boundary helper is not that decoder.
export function jsonUnmarshal(bytes: Uint8Array): unknown {
  const text = stringFromUtf8(bytes);
  const first = text.search(/[^ \t\r\n]/);
  if (first < 0) {
    throw new PortError("unexpected end of JSON input");
  }
  const firstChar = text[first];
  if (!'{["-0123456789tfn'.includes(firstChar)) {
    throw new PortError(
      `invalid character ${jsonQuoteChar(firstChar)} looking for beginning of value`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PortError("invalid character in JSON input");
  }
  assertNumbersInRange(text);
  return value;
}

// Go encoding/json quoteChar for error messages.
function jsonQuoteChar(ch: string): string {
  if (ch === "'") return `"'"`;
  if (ch === '"') return `'\\"'`;
  const cp = ch.codePointAt(0) as number;
  if (cp >= 0x20 && cp !== 0x7f && !/^\p{Z}$/u.test(ch)) return `'${ch}'`;
  return `'\\u${cp.toString(16).padStart(4, "0")}'`;
}

// Scan number literals outside strings; one that overflows float64
// is the error Go's literalStore returns for interface{} targets.
function assertNumbersInRange(text: string): void {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const match = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(
        text.slice(i),
      );
      if (match !== null) {
        if (!Number.isFinite(Number(match[0]))) {
          throw new PortError(
            `json: cannot unmarshal number ${match[0]} into Go value of type float64`,
          );
        }
        i += match[0].length;
        continue;
      }
    }
    i++;
  }
}

// Struct field lookup for a decoded object: an exact tag/name match
// wins; otherwise Go falls back to an EqualFold match. Returns
// undefined when neither exists (the field keeps its zero value).
export function jsonField(
  obj: Record<string, unknown>,
  tag: string,
): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, tag)) {
    return obj[tag];
  }
  // Go's fallback is strings.EqualFold (simple case folding), not
  // lowercasing: a Kelvin-sign key matches a "k" tag.
  for (const key of Object.keys(obj)) {
    if (equalFold(key, tag)) {
      return obj[key];
    }
  }
  return undefined;
}

// Go map[string]... marshal: keys sorted bytewise, values already
// encoded by the caller. Integer-like keys would be reordered by a JS
// object, so the encoder takes entries explicitly (PORTING.md
// section 4).
export function jsonEncodeStringMap(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const sorted = [...entries].sort((a, b) => stringCompare(a[0], b[0]));
  const parts = sorted.map(([k, v]) => `${jsonQuote(k)}:${v}`);
  return "{" + parts.join(",") + "}";
}
