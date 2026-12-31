// Pilot stub: the Go standard-library semantics the D1 sample touches,
// reduced to the used subset. Throwaway. PORTING.md requires ported
// formatters/parsers/encoders (sections 3, 4, 8) but names no home or API
// for them; this file is the pilot's provisional answer and its cost is
// recorded separately in docs/porting/pilot/ledger-d1.tsv.
//
// Known reductions (each is a pilot finding, not silent drift):
// - url.Parse covers the scheme/opaque/authority/path/query/fragment
//   grammar and the validation the sample observes; host validation is
//   partial (no zone/IPv6 literal grammar beyond bracket balance).
// - JSON decoding helpers cover the struct shapes in the sample, not
//   Go's full decoder (duplicate-key merge, slice backing reuse).

import { PortError } from "../internal/types/errors.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

// ---------------------------------------------------------------- strings

export function goByteLength(s: string): number {
  return textEncoder.encode(s).length;
}

export function goUtf8Bytes(s: string): Uint8Array {
  return textEncoder.encode(s);
}

export function goStringFromUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

// unicode.IsControl: all control characters are < 0x100 in Go's table
// (0x00-0x1f and 0x7f-0x9f); Cf format characters are not control.
export function goIsControl(codePoint: number): boolean {
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
}

// unicode.IsSpace set (Go strings.TrimSpace predicate).
const GO_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
  0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

export function goTrimSpace(s: string): string {
  const chars = [...s];
  let start = 0;
  let end = chars.length;
  while (start < end && GO_SPACE.has(chars[start].codePointAt(0) as number)) {
    start++;
  }
  while (end > start && GO_SPACE.has(chars[end - 1].codePointAt(0) as number)) {
    end--;
  }
  return chars.slice(start, end).join("");
}

export function goTrimSuffix(s: string, suffix: string): string {
  return suffix !== "" && s.endsWith(suffix) ? s.slice(0, -suffix.length) : s;
}

export function goTrimRight(s: string, cutset: string): string {
  const cut = new Set([...cutset]);
  const chars = [...s];
  let end = chars.length;
  while (end > 0 && cut.has(chars[end - 1])) {
    end--;
  }
  return chars.slice(0, end).join("");
}

// ------------------------------------------------------------- fmt subset

// goQuote is fmt %q for a string: Go-syntax double-quoted literal.
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    switch (ch) {
      case '"': out += '\\"'; break;
      case "\\": out += "\\\\"; break;
      case "\n": out += "\\n"; break;
      case "\r": out += "\\r"; break;
      case "\t": out += "\\t"; break;
      case "\x07": out += "\\a"; break;
      case "\b": out += "\\b"; break;
      case "\f": out += "\\f"; break;
      case "\v": out += "\\v"; break;
      default:
        if (cp < 0x20 || cp === 0x7f) {
          out += "\\x" + cp.toString(16).padStart(2, "0");
        } else {
          out += ch;
        }
    }
  }
  return out + '"';
}

function goTypeName(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "string") return "string";
  if (typeof value === "bigint") return "int64";
  if (typeof value === "number") return "float64";
  if (typeof value === "boolean") return "bool";
  if (value instanceof Uint8Array) return "[]uint8";
  if (Array.isArray(value)) return "[]interface {}";
  return "struct {}";
}

// goSprintf covers the verbs the D1 sample uses: %s %d %q %v %T %%.
export function goSprintf(format: string, ...args: unknown[]): string {
  let out = "";
  let argIndex = 0;
  for (let i = 0; i < format.length; i++) {
    if (format[i] !== "%") {
      out += format[i];
      continue;
    }
    const verb = format[i + 1];
    if (verb === undefined) {
      out += "%!(NOVERB)";
      break;
    }
    i++;
    if (verb === "%") {
      out += "%";
      continue;
    }
    if (argIndex >= args.length) {
      out += `%!${verb}(MISSING)`;
      continue;
    }
    const arg = args[argIndex++];
    switch (verb) {
      case "s":
        out += typeof arg === "string" ? arg : goSprintf("%!s(" + goTypeName(arg) + "=)"); // simplified BADTYPE
        break;
      case "d":
        out += typeof arg === "bigint" || typeof arg === "number" ? String(arg) : `%!d(${goTypeName(arg)})`;
        break;
      case "q":
        out += typeof arg === "string" ? goQuote(arg) : `%!q(${goTypeName(arg)})`;
        break;
      case "v":
        out += arg instanceof Error ? arg.message : String(arg);
        break;
      case "T":
        out += goTypeName(arg);
        break;
      default:
        out += `%!${verb}(${goTypeName(arg)})`;
    }
  }
  if (argIndex < args.length) {
    const extra = args.slice(argIndex).map((a) => `${goTypeName(a)}=${String(a)}`).join(", ");
    out += `%!(EXTRA ${extra})`;
  }
  return out;
}

// --------------------------------------------------------------- strconv

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

// strconv.ParseInt(s, 10, 64): optional sign, digits only (underscores are
// base-0 only), range-checked. Throws PortError with Go's message shape.
export function goParseInt64(s: string): bigint {
  if (!/^[+-]?[0-9]+$/.test(s)) {
    throw new PortError(`strconv.ParseInt: parsing ${goQuote(s)}: invalid syntax`);
  }
  const value = BigInt(s);
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new PortError(`strconv.ParseInt: parsing ${goQuote(s)}: value out of range`);
  }
  return value;
}

// strconv.Atoi on a 64-bit platform is ParseInt(s, 10, 0) with int = int64.
export function goAtoi(s: string): bigint {
  try {
    return goParseInt64(s);
  } catch (err) {
    if (err instanceof PortError) {
      throw new PortError(err.message.replace("strconv.ParseInt", "strconv.Atoi"));
    }
    throw err;
  }
}

// ----------------------------------------------------------------- base64

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_VALUES = new Map([...B64_ALPHABET].map((c, i) => [c, i]));

// encoding/base64 RawURLEncoding.EncodeToString: URL alphabet, no padding.
export function base64RawUrlEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

// RawURLEncoding.DecodeString: padding is rejected, \r and \n are ignored,
// error message carries the input byte offset like Go's CorruptInputError.
export function base64RawUrlDecode(s: string): Uint8Array {
  const bytes: number[] = [];
  let acc = 0;
  let accBits = 0;
  let quantum = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\r" || ch === "\n") continue;
    const value = B64_VALUES.get(ch);
    if (value === undefined) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    acc = (acc << 6) | value;
    accBits += 6;
    quantum++;
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  if (quantum % 4 === 1) {
    throw new PortError(`illegal base64 data at input byte ${s.length - 1}`);
  }
  return new Uint8Array(bytes);
}

// -------------------------------------------------------------------- JSON

// Go encoding/json string encoding with HTML escaping on (the json.Marshal
// default): <, >, & become \u003c etc., U+2028/U+2029 are escaped, control
// characters use \n \r \t or \u00XX, invalid UTF-8 becomes U+FFFD (a JS
// string cannot hold it, so only lone surrogates reach that path).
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

// Compacts a json.RawMessage the way Go's marshal does: whitespace removed,
// HTML escaping applied inside strings, number literals and duplicate keys
// preserved. Throws on empty or invalid input (Go marshal errors).
export function goJsonCompactRaw(raw: Uint8Array): string {
  const text = goStringFromUtf8(raw);
  if (text.length === 0) {
    throw new PortError("json: error calling MarshalJSON for type json.RawMessage: unexpected end of JSON input");
  }
  // Validate with the platform parser first; compaction below is lexical.
  try {
    JSON.parse(text);
  } catch {
    throw new PortError("json: error calling MarshalJSON for type json.RawMessage: invalid character in JSON input");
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
      // Re-encode the string token through goJsonQuote so HTML escaping and
      // Go's escape choices apply to the decoded value.
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === '"') { j++; break; }
        j++;
      }
      out += goJsonQuote(JSON.parse(text.slice(i, j)) as string);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Parses JSON the way json.Unmarshal bounds it: whole input, no trailing
// data. Returns the platform-parsed value; struct field matching (exact tag
// wins, then case-insensitive) is goJsonField's job. Duplicate keys keep
// the platform parser's last-wins, which diverges from Go's merge for
// struct/map targets (PORTING.md section 4) - recorded pilot reduction.
export function goJsonUnmarshal(bytes: Uint8Array): unknown {
  const text = goStringFromUtf8(bytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new PortError("invalid character in JSON input");
  }
}

export function goJsonField(obj: Record<string, unknown>, tag: string): unknown {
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

// -------------------------------------------------------------------- time

// GoTime carries nanoseconds since the Unix epoch as bigint so sub-ms
// precision and the year-1 zero time survive (PORTING.md section 8).
export interface GoTime {
  readonly unixNanos: bigint;
}

export const zeroGoTime: GoTime = { unixNanos: -62135596800000000000n };

export function goTimeFromUnixMilli(ms: bigint): GoTime {
  return { unixNanos: ms * 1000000n };
}

export function goTimeIsZero(t: GoTime): boolean {
  return t.unixNanos === zeroGoTime.unixNanos;
}

export function goTimeEqual(a: GoTime, b: GoTime): boolean {
  return a.unixNanos === b.unixNanos;
}

const DURATION_MAX = INT64_MAX;
const DURATION_MIN = INT64_MIN;

// time.Time.Sub saturates at the duration bounds.
export function goTimeSub(a: GoTime, b: GoTime): bigint {
  const diff = a.unixNanos - b.unixNanos;
  if (diff > DURATION_MAX) return DURATION_MAX;
  if (diff < DURATION_MIN) return DURATION_MIN;
  return diff;
}

function civilFromDays(z: bigint): [bigint, bigint, bigint] {
  // Howard Hinnant's civil_from_days, shifted so day 0 is 1970-01-01.
  const shifted = z + 719468n;
  const era = (shifted >= 0n ? shifted : shifted - 146096n) / 146097n;
  const doe = shifted - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const y = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const d = doy - (153n * mp + 2n) / 5n + 1n;
  const m = mp + (mp < 10n ? 3n : -9n);
  return [m <= 2n ? y + 1n : y, m, d];
}

function daysFromCivil(y: bigint, m: bigint, d: bigint): bigint {
  const yy = m <= 2n ? y - 1n : y;
  const era = (yy >= 0n ? yy : yy - 399n) / 400n;
  const yoe = yy - era * 400n;
  const mp = m > 2n ? m - 3n : m + 9n;
  const doy = (153n * mp + 2n) / 5n + d - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
}

// time.Time marshals as RFC3339Nano: trailing fraction zeros trimmed, no
// fraction when zero, years outside [0, 9999] are a marshal error in Go.
export function formatGoTimeRFC3339Nano(t: GoTime): string {
  const nanosPerSecond = 1000000000n;
  let seconds = t.unixNanos / nanosPerSecond;
  let nanos = t.unixNanos % nanosPerSecond;
  if (nanos < 0n) {
    nanos += nanosPerSecond;
    seconds -= 1n;
  }
  const days = seconds / 86400n - (seconds % 86400n < 0n ? 1n : 0n);
  const secsOfDay = seconds - days * 86400n;
  const [year, month, day] = civilFromDays(days);
  if (year < 0n || year > 9999n) {
    throw new PortError(`Time.MarshalJSON: year outside of range [0,9999]`);
  }
  const hh = secsOfDay / 3600n;
  const mm = (secsOfDay % 3600n) / 60n;
  const ss = secsOfDay % 60n;
  const pad = (v: bigint, w: number) => String(v).padStart(w, "0");
  let out = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)}`;
  if (nanos !== 0n) {
    out += "." + pad(nanos, 9).replace(/0+$/, "");
  }
  return out + "Z";
}

// Parses the RFC3339Nano form Go's time.Time JSON unmarshal accepts.
// Reduced: offset forms are accepted and normalized to UTC; Go keeps the
// parsed location, which is observable only through formatting in that
// zone - the sample formats/compares in UTC.
export function parseGoTimeRFC3339Nano(s: string): GoTime {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (match === null) {
    throw new PortError(
      `parsing time ${goQuote(s)} as "2006-01-02T15:04:05.999999999Z07:00": cannot parse`,
    );
  }
  const [, y, mo, d, h, mi, sec, frac, zone] = match;
  const month = BigInt(mo);
  const day = BigInt(d);
  if (month < 1n || month > 12n || day < 1n || day > 31n || BigInt(h) > 23n || BigInt(mi) > 59n || BigInt(sec) > 59n) {
    throw new PortError(`parsing time ${goQuote(s)}: value out of range`);
  }
  let offsetSeconds = 0n;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1n : 1n;
    offsetSeconds = sign * (BigInt(zone.slice(1, 3)) * 3600n + BigInt(zone.slice(4, 6)) * 60n);
  }
  const days = daysFromCivil(BigInt(y), month, day);
  const seconds = days * 86400n + BigInt(h) * 3600n + BigInt(mi) * 60n + BigInt(sec) - offsetSeconds;
  const nanos = frac === undefined ? 0n : BigInt(frac.padEnd(9, "0"));
  return { unixNanos: seconds * 1000000000n + nanos };
}

// --------------------------------------------------------------------- url

export interface GoUrl {
  scheme: string;
  opaque: string;
  user: string | null; // raw userinfo, null when absent (Go *Userinfo nil)
  host: string;
  path: string; // decoded
  rawPath: string;
  rawQuery: string;
  forceQuery: boolean;
  fragment: string; // decoded
}

function unescapePath(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%") {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        throw new PortError(`invalid URL escape ${goQuote(s.slice(i, i + 3))}`);
      }
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      for (const b of textEncoder.encode(s[i])) bytes.push(b);
    }
  }
  return textDecoder.decode(new Uint8Array(bytes));
}

function escapePath(s: string): string {
  // encodePath mode: only '?' among reserved chars is escaped, plus the
  // always-escaped set. Non-ASCII bytes are percent-encoded.
  let out = "";
  for (const b of textEncoder.encode(s)) {
    const ch = String.fromCharCode(b);
    if (
      (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) ||
      "-_.~!$&'()*+,;=:@/".includes(ch)
    ) {
      out += ch;
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

// net/url.Parse, reduced subset (see header). Scheme is lowercased; a
// rootless path after a scheme is opaque; control characters and invalid
// escapes/host characters are errors, like Go.
export function parseGoUrl(raw: string): GoUrl {
  for (const ch of raw) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x20 || cp === 0x7f) {
      throw new PortError(`parse ${goQuote(raw)}: net/url: invalid control character in URL`);
    }
  }
  let rest = raw;
  let fragment = "";
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    fragment = unescapePath(rest.slice(hashIndex + 1));
    rest = rest.slice(0, hashIndex);
  }
  let scheme = "";
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(rest);
  if (rest.startsWith(":")) {
    throw new PortError(`parse ${goQuote(raw)}: missing protocol scheme`);
  }
  if (schemeMatch !== null) {
    scheme = schemeMatch[1].toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  let forceQuery = false;
  let rawQuery = "";
  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    rawQuery = rest.slice(queryIndex + 1);
    forceQuery = rawQuery === "";
    rest = rest.slice(0, queryIndex);
  }
  const url: GoUrl = {
    scheme, opaque: "", user: null, host: "", path: "", rawPath: "",
    rawQuery, forceQuery, fragment,
  };
  if (!rest.startsWith("/")) {
    if (scheme !== "") {
      url.opaque = rest;
      return url;
    }
    // Relative path; a colon in the first segment would have been a scheme.
    url.path = unescapePath(rest);
    return url;
  }
  if (rest.startsWith("//")) {
    const authorityEnd = rest.indexOf("/", 2);
    const authority = authorityEnd >= 0 ? rest.slice(2, authorityEnd) : rest.slice(2);
    rest = authorityEnd >= 0 ? rest.slice(authorityEnd) : "";
    const atIndex = authority.lastIndexOf("@");
    let host = authority;
    if (atIndex >= 0) {
      url.user = authority.slice(0, atIndex);
      host = authority.slice(atIndex + 1);
      // Go validates userinfo escapes.
      unescapePath(url.user);
    }
    if (/[\s<>"^`{|}]/.test(host)) {
      throw new PortError(`parse ${goQuote(raw)}: invalid character in host name`);
    }
    // validOptionalPort: a trailing :port must be all digits (or empty).
    const portColon = host.startsWith("[")
      ? (host.indexOf("]") >= 0 && host[host.indexOf("]") + 1] === ":" ? host.indexOf("]") + 1 : -1)
      : host.lastIndexOf(":");
    if (portColon >= 0 && !/^[0-9]*$/.test(host.slice(portColon + 1))) {
      throw new PortError(`parse ${goQuote(raw)}: invalid port ${goQuote(host.slice(portColon))} after host`);
    }
    // Validate percent escapes in host (zone identifiers).
    unescapePath(host);
    url.host = host;
  }
  url.path = unescapePath(rest);
  const escaped = escapePath(url.path);
  url.rawPath = escaped !== rest ? rest : "";
  return url;
}

// URL.String re-encoding for the reduced subset.
export function goUrlString(url: GoUrl): string {
  let out = "";
  if (url.scheme !== "") out += url.scheme + ":";
  if (url.opaque !== "") {
    out += url.opaque;
  } else {
    if (url.scheme !== "" || url.host !== "" || url.user !== null) {
      if (url.host !== "" || url.path !== "" || url.user !== null) out += "//";
      if (url.user !== null) out += url.user + "@";
      out += url.host;
    }
    const path = url.rawPath !== "" && unescapePath(url.rawPath) === url.path
      ? url.rawPath
      : escapePath(url.path);
    if (path !== "" && !path.startsWith("/") && url.host !== "") out += "/";
    out += path;
  }
  if (url.forceQuery || url.rawQuery !== "") out += "?" + url.rawQuery;
  if (url.fragment !== "") out += "#" + escapePath(url.fragment);
  return out;
}
