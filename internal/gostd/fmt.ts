// fmt package subset: Sprintf/Errorf for the frozen verbs
// (%s %d %q %v %+v %#v %T %w %%), with flags, width, precision,
// explicit argument indexes and star width/precision, including
// Go's bad-verb / missing / extra / bad-index rendering, which is
// part of the observable contract when a format string reaches a
// log or error body (PORTING.md section 3). A Go verb outside the
// frozen subset throws (a missing gostd surface is a freeze
// amendment, stage4-freeze.md section 1); only a verb Go itself
// does not define renders Go's %!verb(BADTYPE) form, because that
// rendering is Go's observable behavior for a bad format string.
//
// Value shapes: null/undefined is nil, bigint is int64, an integer
// number is int, a non-integer number is float64, Uint8Array is
// []byte, an Array is a slice, a plain object is
// map[string]interface{} (keys sorted), a class instance is a
// struct (constructor name, own enumerable fields in order), an
// Error is an error value. Declared Go types are not recoverable
// from JS values, so %#v infers slice/map element types from the
// elements present (homogeneous elements give []int /
// map[string]int, otherwise []interface {} /
// map[string]interface {}).

import { PortError } from "../types/errors.ts";
import { formatFloat as strconvFormatFloat, quote } from "./strconv.ts";
import { stringFromUtf8 } from "./strings.ts";
import { isPrint } from "./unicode.ts";

// The Go type name fmt reports for a value in %T and in BADTYPE
// renderings, for the shapes the ported code passes.
export function typeName(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "string") return "string";
  if (typeof value === "bigint") return "int64";
  if (typeof value === "number") {
    return isIntegerValue(value) ? "int" : "float64";
  }
  if (typeof value === "boolean") return "bool";
  if (value instanceof Uint8Array) return "[]uint8";
  if (Array.isArray(value)) return "[]interface {}";
  if (value instanceof Error) return "*errors.errorString";
  if (isStruct(value)) return value.constructor.name;
  return "map[string]interface {}";
}

function isStruct(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value) || value instanceof Uint8Array) return false;
  if (value instanceof Error) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto !== Object.prototype && proto !== null;
}

interface FormatOpts {
  plus?: boolean;
  sharp?: boolean;
  minus?: boolean;
  zero?: boolean;
  space?: boolean;
  width?: number;
  prec?: number;
}

function runeLength(s: string): number {
  return [...s].length;
}

function truncateRunes(s: string, prec: number | undefined): string {
  if (prec === undefined) return s;
  const chars = [...s];
  return chars.length <= prec ? s : chars.slice(0, prec).join("");
}

// Pad a rendered scalar to width, counting runes. Zero padding goes
// after a leading sign (or the space flag's blank) when digits
// follow, and before everything else (strings, quotes, <nil>).
function pad(text: string, opts: FormatOpts): string {
  if (opts.width === undefined) return text;
  const missing = opts.width - runeLength(text);
  if (missing <= 0) return text;
  if (opts.minus) return text + " ".repeat(missing);
  if (opts.zero) {
    const sign =
      (text[0] === "-" || text[0] === "+" || text[0] === " ") &&
      text[1] >= "0" &&
      text[1] <= "9"
        ? 1
        : 0;
    return text.slice(0, sign) + "0".repeat(missing) + text.slice(sign);
  }
  return " ".repeat(missing) + text;
}

// Go %v for float64 is strconv.FormatFloat(f, 'g', -1, 64).
export function formatFloat(value: number): string {
  return strconvFormatFloat(value, "g", -1, 64);
}

function intDigits(value: bigint, prec: number | undefined): string {
  const digits = (value < 0n ? -value : value).toString();
  if (prec === undefined) return digits;
  if (value === 0n && prec === 0) return "";
  return digits.padStart(prec, "0");
}

// An integer number is a bounded int; beyond int64 range it can
// only be a float64 (1e21 prints as 1e+21 under %v, as Go does).
function isIntegerValue(value: unknown): value is bigint | number {
  return (
    typeof value === "bigint" ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= -(2 ** 63) &&
      value < 2 ** 63)
  );
}

function toBigInt(value: bigint | number): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

// Inferred %#v element type: the shared type name when every
// element has one and none is nil, else interface {}.
function elementType(values: unknown[]): string {
  if (values.length === 0) return "interface {}";
  const first = typeName(values[0]);
  if (first === "<nil>") return "interface {}";
  return values.every((v) => typeName(v) === first)
    ? first
    : "interface {}";
}

function sharpElement(value: unknown, opts: FormatOpts): string {
  return value === null || value === undefined
    ? "interface {}(nil)"
    : sharpValue(value, opts);
}

// %#v of an error: the concrete Go error types Errorf produces.
function sharpError(err: Error): string {
  const causes = err instanceof PortError ? err.causes : [];
  if (causes.length === 1) {
    return `&fmt.wrapError{msg:${quote(err.message)}, err:${sharpElement(causes[0], {})}}`;
  }
  if (causes.length > 1) {
    const parts = causes.map((c) => sharpElement(c, {}));
    return `&fmt.wrapErrors{msg:${quote(err.message)}, errs:[]error{${parts.join(", ")}}}`;
  }
  return `&errors.errorString{s:${quote(err.message)}}`;
}

function sharpValue(value: unknown, opts: FormatOpts): string {
  if (value === null || value === undefined) return pad("<nil>", opts);
  if (typeof value === "string") {
    return pad(quote(truncateRunes(value, opts.prec)), opts);
  }
  if (isIntegerValue(value)) {
    const v = toBigInt(value);
    const sign = v < 0n ? "-" : "";
    return pad(sign + intDigits(v, opts.prec), opts);
  }
  if (typeof value === "number") {
    return pad(strconvFormatFloat(value, "g", opts.prec ?? -1, 64), opts);
  }
  if (typeof value === "boolean") return pad(String(value), opts);
  if (value instanceof Uint8Array) {
    const parts = [...value].map((b) => "0x" + b.toString(16));
    return "[]byte{" + parts.join(", ") + "}";
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => sharpElement(v, opts));
    return `[]${elementType(value)}{${parts.join(", ")}}`;
  }
  if (value instanceof Error) return sharpError(value);
  if (isStruct(value)) {
    const parts = Object.entries(value).map(
      ([k, v]) => `${k}:${sharpElement(v, opts)}`,
    );
    return `${value.constructor.name}{${parts.join(", ")}}`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map(
    (k) => `${quote(k)}:${sharpElement(record[k], opts)}`,
  );
  const values = keys.map((k) => record[k]);
  return `map[string]${elementType(values)}{${parts.join(", ")}}`;
}

// %v-family rendering. Width, precision and the zero/minus/space
// flags propagate into composite elements, keys and values, as
// Go's fmt state does; the brackets themselves are not padded.
function formatValueOpts(value: unknown, opts: FormatOpts): string {
  if (opts.sharp) return sharpValue(value, opts);
  if (value === null || value === undefined) return pad("<nil>", opts);
  if (typeof value === "string") {
    return pad(truncateRunes(value, opts.prec), opts);
  }
  if (isIntegerValue(value)) {
    const v = toBigInt(value);
    const digits = intDigits(v, opts.prec);
    const sign = v < 0n ? "-" : opts.space && digits !== "" ? " " : "";
    const zero = opts.zero && opts.prec === undefined;
    return pad(sign + digits, { ...opts, zero });
  }
  if (typeof value === "number") {
    const text = strconvFormatFloat(value, "g", opts.prec ?? -1, 64);
    const sign =
      opts.space && !text.startsWith("-") && text !== "NaN" ? " " : "";
    return pad(sign + text, opts);
  }
  if (typeof value === "boolean") return pad(String(value), opts);
  if (value instanceof Uint8Array) {
    const parts = [...value].map((b) => formatValueOpts(BigInt(b), opts));
    return "[" + parts.join(" ") + "]";
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => formatValueOpts(v, opts));
    return "[" + parts.join(" ") + "]";
  }
  if (value instanceof Error) {
    return pad(truncateRunes(value.message, opts.prec), opts);
  }
  if (isStruct(value)) {
    const parts = Object.entries(value).map(([k, v]) =>
      opts.plus
        ? `${k}:${formatValueOpts(v, opts)}`
        : formatValueOpts(v, opts),
    );
    return "{" + parts.join(" ") + "}";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map(
    (k) =>
      `${formatValueOpts(k, opts)}:${formatValueOpts(record[k], opts)}`,
  );
  return "map[" + parts.join(" ") + "]";
}

// %v default format for the supported shapes.
export function formatValue(value: unknown): string {
  return formatValueOpts(value, {});
}

function badVerb(verb: string, arg: unknown, opts: FormatOpts): string {
  if (arg === null || arg === undefined) return `%!${verb}(<nil>)`;
  // Go renders an error operand of %w in Sprintf as &{message};
  // other bad verbs show the message. (Go recurses into the error
  // struct for e.g. %d of an error; the message form is the
  // recorded divergence for that shape.)
  const rendered =
    arg instanceof Error && verb === "w"
      ? `&{${arg.message}}`
      : formatValueOpts(arg, opts);
  return `%!${verb}(${typeName(arg)}=${rendered})`;
}

// Go verbs outside the frozen subset: using one throws instead of
// rendering BADTYPE. %w is implemented (Errorf); in Sprintf it
// renders BADTYPE as Go does.
const UNIMPLEMENTED_VERBS = new Set([..."bceEfFgGoOptUxX"]);

function unsupportedDirective(directive: string): PortError {
  return new PortError(
    `fmt: unsupported format directive ${directive} in gostd subset; ` +
      `a freeze amendment (stage4-freeze.md section 15) must land the ` +
      `surface before a caller uses it`,
  );
}

function quoteAscii(s: string): string {
  // quote() leaves printable non-ASCII literal; %+q escapes it.
  return [...quote(s)]
    .map((ch) => {
      const cp = ch.codePointAt(0) as number;
      if (cp < 0x80) return ch;
      return cp <= 0xffff
        ? "\\u" + cp.toString(16).padStart(4, "0")
        : "\\U" + cp.toString(16).padStart(8, "0");
    })
    .join("");
}

function canUseBackquote(s: string): boolean {
  for (const ch of s) {
    if (ch === "`" || ch === "\r") return false;
    if (ch !== "\t" && !isPrint(ch.codePointAt(0) as number)) return false;
  }
  return true;
}

function quoteString(s: string, opts: FormatOpts): string {
  const truncated = truncateRunes(s, opts.prec);
  if (opts.sharp && canUseBackquote(truncated)) {
    return "`" + truncated + "`";
  }
  return opts.plus ? quoteAscii(truncated) : quote(truncated);
}

// strconv.QuoteRune: single-quoted character literal.
function quoteRune(cp: number, plus: boolean): string {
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
  if (plus && cp >= 0x80) {
    const esc =
      cp <= 0xffff
        ? "\\u" + cp.toString(16).padStart(4, "0")
        : "\\U" + cp.toString(16).padStart(8, "0");
    return `'${esc}'`;
  }
  // Reuse Quote's printability/escape choice by quoting and swapping
  // the delimiters; Quote escapes '"' which QuoteRune leaves literal.
  const quoted = quote(ch).slice(1, -1).replace('\\"', '"');
  return `'${quoted}'`;
}

interface FormatResult {
  text: string;
  causes: unknown[];
}

function formatDirectives(
  format: string,
  args: unknown[],
  errorfMode: boolean,
): FormatResult {
  let out = "";
  const causes: unknown[] = [];
  let argNum = 0;
  let reordered = false;

  // Take one operand: explicit index (1-based) or the next implicit
  // one. The result flags which failure occurred when the operand
  // does not exist.
  const take = (
    index: number | undefined,
  ): { ok: boolean; value?: unknown; badIndex?: boolean } => {
    if (index !== undefined) {
      reordered = true;
      if (index < 1 || index > args.length) {
        return { ok: false, badIndex: true };
      }
      argNum = index;
      return { ok: true, value: args[index - 1] };
    }
    if (argNum >= args.length) return { ok: false };
    return { ok: true, value: args[argNum++] };
  };

  for (let i = 0; i < format.length; i++) {
    if (format[i] !== "%") {
      out += format[i];
      continue;
    }
    const start = i;
    let j = i + 1;
    const opts: FormatOpts = {};
    while (j < format.length && "#0+- ".includes(format[j])) {
      if (format[j] === "#") opts.sharp = true;
      else if (format[j] === "0") opts.zero = true;
      else if (format[j] === "+") opts.plus = true;
      else if (format[j] === "-") opts.minus = true;
      else opts.space = true;
      j++;
    }
    let badIndex = false;
    let badWidth = false;
    let badPrec = false;

    // Parse a [n] group at j; returns the index (or null when
    // malformed) and advances j past ']'.
    const parseBracket = (): number | null => {
      const close = format.indexOf("]", j);
      if (close < 0) {
        badIndex = true;
        reordered = true;
        j = format.length;
        return null;
      }
      const body = format.slice(j + 1, close);
      j = close + 1;
      reordered = true;
      if (!/^[0-9]+$/.test(body)) {
        badIndex = true;
        return null;
      }
      return parseInt(body, 10);
    };

    // Star operand for width/precision, optionally indexed.
    const takeStar = (kind: "width" | "prec"): void => {
      let index: number | undefined;
      if (format[j] === "[") {
        const parsed = parseBracket();
        if (parsed === null || format[j] !== "*") {
          badIndex = true;
          return;
        }
        index = parsed;
      }
      j++; // consume '*'
      const operand = take(index);
      if (!operand.ok) {
        if (operand.badIndex) badIndex = true;
        else if (kind === "width") badWidth = true;
        else badPrec = true;
        return;
      }
      if (!isIntegerValue(operand.value)) {
        if (kind === "width") badWidth = true;
        else badPrec = true;
        return;
      }
      const n = Number(toBigInt(operand.value));
      if (kind === "width") {
        if (n < 0) {
          opts.minus = true;
          opts.width = -n;
        } else {
          opts.width = n;
        }
      } else if (n < 0) {
        badPrec = true;
      } else {
        opts.prec = n;
      }
    };

    // Width: [n]*, *, or digits. A bracket group not followed by
    // '*' here is the verb index, handled after precision.
    if (format[j] === "*") {
      takeStar("width");
    } else if (format[j] === "[") {
      const close = format.indexOf("]", j);
      if (close >= 0 && format[close + 1] === "*") takeStar("width");
    }
    if (opts.width === undefined && !badWidth && !badIndex) {
      const digitsStart = j;
      while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
      if (j > digitsStart) {
        opts.width = parseInt(format.slice(digitsStart, j), 10);
      }
    }
    if (format[j] === ".") {
      j++;
      if (format[j] === "*" || format[j] === "[") {
        takeStar("prec");
      } else {
        const digitsStart = j;
        while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
        opts.prec =
          j > digitsStart ? parseInt(format.slice(digitsStart, j), 10) : 0;
      }
    }
    let verbIndex: number | undefined;
    if (format[j] === "[") {
      const parsed = parseBracket();
      if (parsed !== null) verbIndex = parsed;
      // An index followed by width digits (%[2]5d) is a bad index
      // for the eventual verb, as Go renders it.
      if (format[j] >= "0" && format[j] <= "9") {
        badIndex = true;
        while (
          j < format.length &&
          !"bcdeEfFgGoOqpstTUvVwWxX%".includes(format[j])
        ) {
          j++;
        }
      }
    }
    const verb = format[j];
    if (verb === undefined) {
      out += "%!(NOVERB)";
      i = j;
      break;
    }
    i = j;
    if (UNIMPLEMENTED_VERBS.has(verb)) {
      throw unsupportedDirective(format.slice(start, j + 1));
    }
    if (verb === "%") {
      if (verbIndex !== undefined) {
        reordered = true;
        argNum = verbIndex;
      }
      out += "%";
      continue;
    }
    if (badWidth) out += "%!(BADWIDTH)";
    if (badPrec) out += "%!(BADPREC)";
    if (badIndex) {
      out += `%!${verb}(BADINDEX)`;
      continue;
    }
    const operand = take(verbIndex);
    if (!operand.ok) {
      out += operand.badIndex
        ? `%!${verb}(BADINDEX)`
        : `%!${verb}(MISSING)`;
      continue;
    }
    const arg = operand.value;
    switch (verb) {
      case "s":
        if (typeof arg === "string") {
          out += pad(truncateRunes(arg, opts.prec), opts);
        } else if (arg instanceof Uint8Array) {
          out += pad(truncateRunes(stringFromUtf8(arg), opts.prec), opts);
        } else if (arg instanceof Error) {
          out += pad(truncateRunes(arg.message, opts.prec), opts);
        } else out += badVerb(verb, arg, opts);
        break;
      case "d":
        if (isIntegerValue(arg)) {
          const v = toBigInt(arg);
          const digits = intDigits(v, opts.prec);
          const sign =
            digits === ""
              ? ""
              : v < 0n
                ? "-"
                : opts.plus
                  ? "+"
                  : opts.space
                    ? " "
                    : "";
          const zero = opts.zero && opts.prec === undefined;
          out += pad(sign + digits, { ...opts, zero });
        } else out += badVerb(verb, arg, opts);
        break;
      case "q":
        if (typeof arg === "string") {
          out += pad(quoteString(arg, opts), opts);
        } else if (arg instanceof Uint8Array) {
          out += pad(quoteString(stringFromUtf8(arg), opts), opts);
        } else if (isIntegerValue(arg)) {
          out += pad(quoteRune(Number(toBigInt(arg)), !!opts.plus), opts);
        } else out += badVerb(verb, arg, opts);
        break;
      case "v":
        out += formatValueOpts(arg, opts);
        break;
      case "T":
        out += pad(truncateRunes(typeName(arg), opts.prec), opts);
        break;
      case "w":
        if (errorfMode && arg instanceof Error) {
          causes.push(arg);
          out += pad(truncateRunes(arg.message, opts.prec), opts);
        } else out += badVerb(verb, arg, opts);
        break;
      default:
        out += badVerb(verb, arg, opts);
    }
  }
  if (!reordered && argNum < args.length) {
    const extra = args
      .slice(argNum)
      .map((a) => `${typeName(a)}=${formatValueOpts(a, {})}`)
      .join(", ");
    out += `%!(EXTRA ${extra})`;
  }
  return { text: out, causes };
}

// fmt.Sprintf, frozen verb subset.
export function sprintf(format: string, ...args: unknown[]): string {
  return formatDirectives(format, args, false).text;
}

// fmt.Errorf: the formatted message plus one cause branch per %w
// verb whose operand is an error, in order (PORTING.md section 5).
export function errorf(format: string, ...args: unknown[]): PortError {
  const { text, causes } = formatDirectives(format, args, true);
  return new PortError(text, { causes });
}
