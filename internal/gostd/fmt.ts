// fmt package subset: Sprintf with the verbs the pilot surface used
// (%s %d %q %v %T %%), including Go's bad-verb / missing / extra
// operand rendering, which is part of the observable contract when a
// format string reaches a log or error body (PORTING.md section 3).
// Width/precision/flags and the remaining Go verbs are outside the
// frozen subset: using one throws (a missing gostd surface is a
// freeze amendment, stage4-freeze.md section 1), it never renders a
// quiet BADTYPE that looks like Go output. Only a verb Go itself
// does not define renders Go's %!verb(BADTYPE) form, because that
// rendering is Go's observable behavior for a bad format string.

import { PortError } from "../types/errors.ts";
import { quote } from "./strconv.ts";
import { stringFromUtf8 } from "./strings.ts";

// The Go type name fmt reports for a value in %T and in BADTYPE
// renderings, for the shapes the ported code passes.
export function typeName(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "string") return "string";
  if (typeof value === "bigint") return "int64";
  if (typeof value === "number") return "float64";
  if (typeof value === "boolean") return "bool";
  if (value instanceof Uint8Array) return "[]uint8";
  if (Array.isArray(value)) return "[]interface {}";
  if (value instanceof Error) return "*errors.errorString";
  return "map[string]interface {}";
}

// %v default format for the supported shapes: scalars plainly, nil as
// <nil>, a byte slice as a bracketed decimal list, a slice as bracketed
// space-separated elements, a string-keyed map as map[k:v ...] with
// keys in sorted order (fmt sorts map keys), an error by its message.
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "string") return value;
  if (typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "number") return formatFloat(value);
  if (value instanceof Uint8Array) {
    return "[" + [...value].join(" ") + "]";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => formatValue(v)).join(" ") + "]";
  }
  if (value instanceof Error) return value.message;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts = keys.map((k) => `${k}:${formatValue(record[k])}`);
    return "map[" + parts.join(" ") + "]";
  }
  return String(value);
}

// Go %v for float64 is strconv.FormatFloat(f, 'g', -1, 64): shortest
// round-trip digits, exponent form when the decimal exponent is below
// -4 or at least 6 (so 100000 prints plainly but 1000000 prints as
// 1e+06, and 0.0001 plainly but 0.00001 as 1e-05). JS String() uses
// different switch points (1e-7 / 1e21), so the shortest digit string
// is taken from toExponential() and re-rendered with Go's rule.
export function formatFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  const sign = value < 0 ? "-" : "";
  const [mantissa, expText] = Math.abs(value).toExponential().split("e");
  const exp = parseInt(expText, 10);
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  if (exp < -4 || exp >= 6) {
    const rest = digits.length > 1 ? "." + digits.slice(1) : "";
    const expSign = exp < 0 ? "-" : "+";
    const expDigits = String(Math.abs(exp)).padStart(2, "0");
    return `${sign}${digits[0]}${rest}e${expSign}${expDigits}`;
  }
  const dp = exp + 1; // digits before the decimal point
  if (dp <= 0) return `${sign}0.${"0".repeat(-dp)}${digits}`;
  if (dp >= digits.length) {
    return sign + digits + "0".repeat(dp - digits.length);
  }
  return `${sign}${digits.slice(0, dp)}.${digits.slice(dp)}`;
}

function badVerb(verb: string, arg: unknown): string {
  return `%!${verb}(${typeName(arg)}=${formatValue(arg)})`;
}

// Verbs Go's fmt defines. One of these outside the implemented
// subset (%s %d %q %v %T %%) is an unimplemented surface and throws;
// a verb outside this set is a bad format string and renders Go's
// BADTYPE form.
const GO_VERBS = new Set([..."bcdeEfFgGoOqpstTUvVwWxX"]);

function unsupportedDirective(directive: string): PortError {
  return new PortError(
    `fmt: unsupported format directive ${directive} in gostd subset; ` +
      `a freeze amendment (stage4-freeze.md section 15) must land the ` +
      `surface before a caller uses it`,
  );
}

// fmt.Sprintf, pilot verb subset. %q on a string is strconv.Quote;
// %q on an integer is a single-quoted rune literal; %s on a byte
// slice decodes it as Go does; %d accepts bigint (int64) and
// integer number (bounded int). A non-integer number is a float64
// and renders Go's %!d(float64=...) BADTYPE, as Go does.
export function sprintf(format: string, ...args: unknown[]): string {
  let out = "";
  let argIndex = 0;
  for (let i = 0; i < format.length; i++) {
    if (format[i] !== "%") {
      out += format[i];
      continue;
    }
    // Scan the full directive so flags/width/precision/index/star
    // are detected and rejected, not misread as verbs.
    let j = i + 1;
    if (format[j] === "[") {
      const close = format.indexOf("]", j);
      throw unsupportedDirective(
        format.slice(i, close >= 0 ? close + 2 : j + 1),
      );
    }
    while (j < format.length && "#0+- ".includes(format[j])) j++;
    if (format[j] === "*") throw unsupportedDirective(format.slice(i, j + 2));
    while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
    if (format[j] === ".") {
      j++;
      if (format[j] === "*") {
        throw unsupportedDirective(format.slice(i, j + 2));
      }
      while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
    }
    const verb = format[j];
    if (verb === undefined) {
      out += "%!(NOVERB)";
      break;
    }
    if (j > i + 1) throw unsupportedDirective(format.slice(i, j + 1));
    i = j;
    if (verb === "%") {
      out += "%";
      continue;
    }
    if (GO_VERBS.has(verb) && !"sdqvT".includes(verb)) {
      throw unsupportedDirective("%" + verb);
    }
    if (argIndex >= args.length) {
      out += `%!${verb}(MISSING)`;
      continue;
    }
    const arg = args[argIndex++];
    switch (verb) {
      case "s":
        if (typeof arg === "string") out += arg;
        else if (arg instanceof Uint8Array) out += stringFromUtf8(arg);
        else if (arg instanceof Error) out += arg.message;
        else out += badVerb(verb, arg);
        break;
      case "d":
        if (typeof arg === "bigint") out += String(arg);
        // Integer-valued number is a bounded int; render through
        // BigInt so 1e21 prints as digits, not JS "1e+21".
        else if (typeof arg === "number" && Number.isInteger(arg)) {
          out += BigInt(arg).toString();
        } else out += badVerb(verb, arg);
        break;
      case "q":
        if (typeof arg === "string") out += quote(arg);
        else if (arg instanceof Uint8Array) out += quote(stringFromUtf8(arg));
        else if (typeof arg === "bigint") out += quoteRune(Number(arg));
        else if (typeof arg === "number" && Number.isInteger(arg)) {
          out += quoteRune(arg);
        } else out += badVerb(verb, arg);
        break;
      case "v":
        out += formatValue(arg);
        break;
      case "T":
        out += typeName(arg);
        break;
      default:
        out += badVerb(verb, arg);
    }
  }
  if (argIndex < args.length) {
    const extra = args
      .slice(argIndex)
      .map((a) => `${typeName(a)}=${formatValue(a)}`)
      .join(", ");
    out += `%!(EXTRA ${extra})`;
  }
  return out;
}

// strconv.QuoteRune: single-quoted character literal.
function quoteRune(cp: number): string {
  // utf8.ValidRune excludes surrogates; QuoteRune substitutes
  // U+FFFD for an invalid rune instead of throwing.
  if (
    !Number.isInteger(cp) ||
    cp < 0 ||
    cp > 0x10ffff ||
    (cp >= 0xd800 && cp <= 0xdfff)
  ) {
    return "'�'";
  }
  const ch = String.fromCodePoint(cp);
  switch (ch) {
    case "'": return "'\\''";
    case "\\": return "'\\\\'";
    case "\x07": return "'\\a'";
    case "\b": return "'\\b'";
    case "\f": return "'\\f'";
    case "\n": return "'\\n'";
    case "\r": return "'\\r'";
    case "\t": return "'\\t'";
    case "\v": return "'\\v'";
  }
  // Reuse Quote's printability/escape choice by quoting and swapping
  // the delimiters; Quote escapes '"' which QuoteRune leaves literal.
  const quoted = quote(ch).slice(1, -1).replace('\\"', '"');
  return `'${quoted}'`;
}
