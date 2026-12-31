// fmt package subset: Sprintf with the verbs the pilot surface used
// (%s %d %q %v %T %%), including Go's bad-verb / missing / extra
// operand rendering, which is part of the observable contract when a
// format string reaches a log or error body (PORTING.md section 3).
// Width/precision and the remaining verbs are outside the frozen
// subset; an unsupported verb renders Go's %!verb(BADTYPE) form rather
// than guessing.

import { goQuote } from "./strconv.ts";
import { goStringFromUtf8 } from "./strings.ts";

// The Go type name fmt reports for a value in %T and in BADTYPE
// renderings, for the shapes the ported code passes.
export function goTypeName(value: unknown): string {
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
export function goFormatValue(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "string") return value;
  if (typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "number") return formatGoFloat(value);
  if (value instanceof Uint8Array) {
    return "[" + [...value].join(" ") + "]";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => goFormatValue(v)).join(" ") + "]";
  }
  if (value instanceof Error) return value.message;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts = keys.map((k) => `${k}:${goFormatValue(record[k])}`);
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
export function formatGoFloat(value: number): string {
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
  return `%!${verb}(${goTypeName(arg)}=${goFormatValue(arg)})`;
}

// fmt.Sprintf, pilot verb subset. %q on a string is strconv.Quote;
// %q on an integer is a single-quoted rune literal; %s on a byte slice
// decodes it as Go does; %d accepts bigint (int64) and integer number.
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
        if (typeof arg === "string") out += arg;
        else if (arg instanceof Uint8Array) out += goStringFromUtf8(arg);
        else if (arg instanceof Error) out += arg.message;
        else out += badVerb(verb, arg);
        break;
      case "d":
        if (typeof arg === "bigint") out += String(arg);
        else if (typeof arg === "number" && Number.isInteger(arg)) out += String(arg);
        else out += badVerb(verb, arg);
        break;
      case "q":
        if (typeof arg === "string") out += goQuote(arg);
        else if (arg instanceof Uint8Array) out += goQuote(goStringFromUtf8(arg));
        else if (typeof arg === "bigint") out += quoteRune(Number(arg));
        else out += badVerb(verb, arg);
        break;
      case "v":
        out += goFormatValue(arg);
        break;
      case "T":
        out += goTypeName(arg);
        break;
      default:
        out += badVerb(verb, arg);
    }
  }
  if (argIndex < args.length) {
    const extra = args
      .slice(argIndex)
      .map((a) => `${goTypeName(a)}=${goFormatValue(a)}`)
      .join(", ");
    out += `%!(EXTRA ${extra})`;
  }
  return out;
}

// strconv.QuoteRune: single-quoted character literal.
function quoteRune(cp: number): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) {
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
  const quoted = goQuote(ch).slice(1, -1).replace('\\"', '"');
  return `'${quoted}'`;
}
