// fmt package subset: Sprintf/Errorf for the frozen verbs
// (%s %d %q %v %+v %#v %T %w %%), with flags, width, precision,
// explicit argument indexes and star width/precision, including
// Go's bad-verb / missing / extra / bad-index rendering, which is
// part of the observable contract when a format string reaches a
// log or error body (PORTING.md section 3). A Go verb outside the
// frozen subset throws (a missing gostd surface is a freeze
// amendment, interface-decisions.md section 1); only a verb Go itself
// does not define renders Go's %!verb(BADTYPE) form, because that
// rendering is Go's observable behavior for a bad format string.
//
// Value shapes: null/undefined is nil, bigint is int64, an integer
// number is int, a non-integer number is float64, Uint8Array is
// []byte, an Array is a slice, a plain object is
// map[string]interface{} (keys sorted bytewise), a class instance
// is a struct (constructor name, own enumerable fields in order),
// an Error is an error value. Declared Go types are not
// recoverable from JS values, so %T and %#v infer slice/map
// element types from the elements present (homogeneous elements
// give []int / map[string]int, otherwise []interface {} /
// map[string]interface {}), consistently with each other. A
// PortError subclass is a typed Go error struct: %T is
// *ClassName and %#v is &ClassName{fields}, with the PortError
// plumbing fields (name/code/causes) hidden.
//
// Recorded divergences (unrepresentable in JS values):
// - %s of a []byte holding invalid UTF-8: Go emits the raw bytes;
//   a JS string cannot hold them, so each invalid byte renders as
//   U+FFFD. %q of the same bytes is exact (\xNN escapes).
// - Go pointer-address renderings (%#v of a wrapError's err field,
//   %d of an error pointer inside a composite) have no address to
//   print; the wrapped error is expanded in place instead.
// - Package qualifiers in type names (main.Point) are not
//   recoverable; the bare constructor name is used, except for the
//   stdlib error types Errorf/errors.New produce.

import { PortError } from "../types/errors.ts";
import { formatFloat as strconvFormatFloat, quote } from "./strconv.ts";
import { stringCompare, stringFromUtf8 } from "./strings.ts";
import { isPrint } from "./unicode.ts";

// Marks an Errorf result whose %w count decides its Go type
// (*fmt.wrapError for one %w, *fmt.wrapErrors for more) even when
// no %w operand was an error and causes is therefore empty.
const wrapKind = Symbol("fmt.wrapKind");
type WrapKind = "wrapError" | "wrapErrors";

function errorWrapKind(err: Error): WrapKind | undefined {
  const marked = (err as { [wrapKind]?: WrapKind })[wrapKind];
  if (marked) return marked;
  const causes = err instanceof PortError ? err.causes : [];
  if (causes.length === 1) return "wrapError";
  if (causes.length > 1) return "wrapErrors";
  return undefined;
}

// A typed error struct: an Error subclass other than PortError
// itself (and the plain Error base).
function isTypedError(value: unknown): boolean {
  return (
    value instanceof Error &&
    value.constructor !== Error &&
    value.constructor !== PortError
  );
}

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
  if (Array.isArray(value)) return `[]${elementType(value)}`;
  if (value instanceof Error) {
    if (isTypedError(value)) return `*${value.constructor.name}`;
    const kind = errorWrapKind(value);
    if (kind) return `*fmt.${kind}`;
    return "*errors.errorString";
  }
  if (isStruct(value)) return value.constructor.name;
  const record = value as Record<string, unknown>;
  return `map[string]${elementType(Object.values(record))}`;
}

function isStruct(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value) || value instanceof Uint8Array) return false;
  if (value instanceof Error) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto !== Object.prototype && proto !== null;
}

function isComposite(value: unknown): boolean {
  return (
    Array.isArray(value) ||
    value instanceof Uint8Array ||
    isStruct(value) ||
    (typeof value === "object" && value !== null && !(value instanceof Error))
  );
}

// Own enumerable fields of a struct value, or of a typed error
// with the PortError plumbing hidden.
function structFields(value: object): [string, unknown][] {
  const entries = Object.entries(value) as [string, unknown][];
  if (value instanceof Error) {
    return entries.filter(
      ([k]) => k !== "name" && k !== "code" && k !== "causes" && k !== "cause",
    );
  }
  return entries;
}

// The fields Go's error structs carry, for &{...} renderings and
// bad-verb recursion into an error operand.
function errorFields(err: Error): [string, unknown][] {
  if (isTypedError(err)) return structFields(err);
  const kind = errorWrapKind(err);
  const causes = err instanceof PortError ? err.causes : [];
  if (kind === "wrapError") {
    return [
      ["msg", err.message],
      ["err", causes[0] ?? null],
    ];
  }
  if (kind === "wrapErrors") {
    return [
      ["msg", err.message],
      ["errs", causes],
    ];
  }
  return [["s", err.message]];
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

// Inferred element type: the shared type name when every element
// has one and none is nil, else interface {}.
function elementType(values: unknown[]): string {
  if (values.length === 0) return "interface {}";
  const first = typeName(values[0]);
  if (first === "<nil>") return "interface {}";
  return values.every((v) => typeName(v) === first)
    ? first
    : "interface {}";
}

// Integer rendering. The plus sign applies to %d and to bad-verb
// renderings, but not to %v/%#v (where + means field names); the
// space sign applies in all of them. A precision clears the zero
// flag, as in Go.
function formatInt(value: bigint, opts: FormatOpts, plusSign: boolean): string {
  const digits = intDigits(value, opts.prec);
  const sign =
    digits === ""
      ? ""
      : value < 0n
        ? "-"
        : plusSign && opts.plus
          ? "+"
          : opts.space
            ? " "
            : "";
  const zero = opts.zero && opts.prec === undefined;
  return pad(sign + digits, { ...opts, zero });
}

function formatFloatOpts(
  value: number,
  opts: FormatOpts,
  plusSign: boolean,
): string {
  const text = strconvFormatFloat(value, "g", opts.prec ?? -1, 64);
  const sign =
    !text.startsWith("-") && text !== "NaN"
      ? plusSign && opts.plus
        ? "+"
        : opts.space
          ? " "
          : ""
      : "";
  return pad(sign + text, opts);
}

function sharpElement(value: unknown, opts: FormatOpts): string {
  return value === null || value === undefined
    ? "interface {}(nil)"
    : sharpValue(value, opts, false);
}

// %#v of an error: the concrete Go error types Errorf produces,
// or &ClassName{fields} for a typed error. A wrapError's msg is
// not width/precision adjusted (Go's Format method prints it
// verbatim); an errorString's s field is.
function sharpError(err: Error, opts: FormatOpts): string {
  if (isTypedError(err)) {
    const parts = structFields(err).map(
      ([k, v]) => `${k}:${sharpElement(v, opts)}`,
    );
    return `&${err.constructor.name}{${parts.join(", ")}}`;
  }
  const kind = errorWrapKind(err);
  const causes = err instanceof PortError ? err.causes : [];
  if (kind === "wrapError") {
    const inner =
      causes.length > 0 ? sharpElement(causes[0], {}) : "error(nil)";
    return `&fmt.wrapError{msg:${quote(err.message)}, err:${inner}}`;
  }
  if (kind === "wrapErrors") {
    const inner =
      causes.length > 0
        ? `[]error{${causes.map((c) => sharpElement(c, {})).join(", ")}}`
        : "[]error(nil)";
    return `&fmt.wrapErrors{msg:${quote(err.message)}, errs:${inner}}`;
  }
  return `&errors.errorString{s:${sharpElement(err.message, opts)}}`;
}

// One []byte element under %#v: 0x-prefixed hex, precision is the
// minimum digit count, the zero flag pads the digits to the width
// (Go: %#08v of []byte{1} is []byte{0x00000001}), otherwise width
// pads the whole 0x form.
function sharpByte(b: number, opts: FormatOpts): string {
  if (opts.prec === 0 && b === 0) return pad("", { ...opts, zero: false });
  const hex = b.toString(16).padStart(opts.prec ?? 1, "0");
  if (opts.zero && opts.prec === undefined && !opts.minus) {
    return "0x" + hex.padStart(opts.width ?? hex.length, "0");
  }
  return pad("0x" + hex, { ...opts, zero: false });
}

function sortedKeys(record: Record<string, unknown>): string[] {
  // Go sorts map keys bytewise over UTF-8, not by UTF-16 units.
  return Object.keys(record).sort(stringCompare);
}

function sharpValue(value: unknown, opts: FormatOpts, top: boolean): string {
  if (value === null || value === undefined) return pad("<nil>", opts);
  if (typeof value === "string") {
    return pad(quote(truncateRunes(value, opts.prec)), opts);
  }
  if (isIntegerValue(value)) return formatInt(toBigInt(value), opts, false);
  if (typeof value === "number") return formatFloatOpts(value, opts, false);
  if (typeof value === "boolean") return pad(String(value), opts);
  if (value instanceof Uint8Array) {
    // Go prints the []byte alias only for a direct operand; a
    // nested []byte is []uint8{...}.
    const parts = [...value].map((b) => sharpByte(b, opts));
    return `${top ? "[]byte" : "[]uint8"}{${parts.join(", ")}}`;
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => sharpElement(v, opts));
    return `[]${elementType(value)}{${parts.join(", ")}}`;
  }
  if (value instanceof Error) return sharpError(value, opts);
  if (isStruct(value)) {
    const parts = structFields(value).map(
      ([k, v]) => `${k}:${sharpElement(v, opts)}`,
    );
    return `${value.constructor.name}{${parts.join(", ")}}`;
  }
  const record = value as Record<string, unknown>;
  const keys = sortedKeys(record);
  const parts = keys.map(
    (k) => `${sharpElement(k, opts)}:${sharpElement(record[k], opts)}`,
  );
  const values = keys.map((k) => record[k]);
  return `map[string]${elementType(values)}{${parts.join(", ")}}`;
}

// %v-family rendering. Width, precision and the zero/minus/space
// flags propagate into composite elements, keys and values, as
// Go's fmt state does; the brackets themselves are not padded, and
// a nested nil is never padded.
function formatValueOpts(
  value: unknown,
  opts: FormatOpts,
  nested: boolean,
): string {
  if (opts.sharp) return sharpValue(value, opts, !nested);
  if (value === null || value === undefined) {
    return nested ? "<nil>" : pad("<nil>", opts);
  }
  if (typeof value === "string") {
    return pad(truncateRunes(value, opts.prec), opts);
  }
  if (isIntegerValue(value)) return formatInt(toBigInt(value), opts, false);
  if (typeof value === "number") return formatFloatOpts(value, opts, false);
  if (typeof value === "boolean") return pad(String(value), opts);
  if (value instanceof Uint8Array) {
    const parts = [...value].map((b) => formatInt(BigInt(b), opts, false));
    return "[" + parts.join(" ") + "]";
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => formatValueOpts(v, opts, true));
    return "[" + parts.join(" ") + "]";
  }
  if (value instanceof Error) {
    return pad(truncateRunes(value.message, opts.prec), opts);
  }
  if (isStruct(value)) {
    const parts = structFields(value).map(([k, v]) =>
      opts.plus
        ? `${k}:${formatValueOpts(v, opts, true)}`
        : formatValueOpts(v, opts, true),
    );
    return "{" + parts.join(" ") + "}";
  }
  const record = value as Record<string, unknown>;
  const keys = sortedKeys(record);
  const parts = keys.map(
    (k) =>
      `${formatValueOpts(k, opts, true)}:${formatValueOpts(record[k], opts, true)}`,
  );
  return "map[" + parts.join(" ") + "]";
}

// %v default format for the supported shapes.
export function formatValue(value: unknown): string {
  return formatValueOpts(value, {}, false);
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

// One UTF-8 unit of a []byte for %q: a valid sequence with its
// code point, or a single invalid byte (utf8.DecodeRune size 1).
function decodeUnit(
  bytes: Uint8Array,
  i: number,
): { size: number; cp: number | null } {
  const b0 = bytes[i];
  if (b0 < 0x80) return { size: 1, cp: b0 };
  let size = 0;
  let cp = 0;
  let min = 0;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    size = 2; cp = b0 & 0x1f; min = 0x80;
  } else if (b0 >= 0xe0 && b0 <= 0xef) {
    size = 3; cp = b0 & 0x0f; min = 0x800;
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    size = 4; cp = b0 & 0x07; min = 0x10000;
  }
  if (size === 0 || i + size > bytes.length) return { size: 1, cp: null };
  for (let j = 1; j < size; j++) {
    const b = bytes[i + j];
    if (b < 0x80 || b > 0xbf) return { size: 1, cp: null };
    cp = (cp << 6) | (b & 0x3f);
  }
  if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return { size: 1, cp: null };
  }
  return { size, cp };
}

// %q of a []byte: precision truncates by rune units (an invalid
// byte is one unit), invalid bytes escape as \xNN, and %#q uses a
// backquote only when the truncated bytes are a printable string.
function quoteBytes(bytes: Uint8Array, opts: FormatOpts): string {
  const units: { byte: number; cp: number | null }[] = [];
  for (let i = 0; i < bytes.length;) {
    const unit = decodeUnit(bytes, i);
    units.push({ byte: bytes[i], cp: unit.cp });
    i += unit.size;
  }
  const kept =
    opts.prec === undefined ? units : units.slice(0, opts.prec);
  if (opts.sharp && kept.every((u) => u.cp !== null)) {
    const s = kept.map((u) => String.fromCodePoint(u.cp as number)).join("");
    if (canUseBackquote(s)) return "`" + s + "`";
  }
  let out = '"';
  for (const unit of kept) {
    if (unit.cp === null) {
      out += "\\x" + unit.byte.toString(16).padStart(2, "0");
      continue;
    }
    const ch = String.fromCodePoint(unit.cp);
    switch (ch) {
      case '"': out += '\\"'; continue;
      case "\\": out += "\\\\"; continue;
      case "\x07": out += "\\a"; continue;
      case "\b": out += "\\b"; continue;
      case "\f": out += "\\f"; continue;
      case "\n": out += "\\n"; continue;
      case "\r": out += "\\r"; continue;
      case "\t": out += "\\t"; continue;
      case "\v": out += "\\v"; continue;
    }
    if (opts.plus && unit.cp >= 0x80) {
      out +=
        unit.cp <= 0xffff
          ? "\\u" + unit.cp.toString(16).padStart(4, "0")
          : "\\U" + unit.cp.toString(16).padStart(8, "0");
    } else if (isPrint(unit.cp)) {
      out += ch;
    } else if (unit.cp < 0x80) {
      out += "\\x" + unit.cp.toString(16).padStart(2, "0");
    } else if (unit.cp <= 0xffff) {
      out += "\\u" + unit.cp.toString(16).padStart(4, "0");
    } else {
      out += "\\U" + unit.cp.toString(16).padStart(8, "0");
    }
  }
  return out + '"';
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

// The &{...} form of an error operand: plain, %+v field names, or
// %#v. Width/precision propagate into the fields.
function errorStructForm(err: Error, opts: FormatOpts): string {
  if (opts.sharp) return sharpError(err, opts);
  const parts = errorFields(err).map(([k, v]) => {
    const rendered =
      v instanceof Error
        ? errorStructForm(v, { ...opts, plus: false })
        : formatValueOpts(v, { ...opts, plus: false }, true);
    return opts.plus ? `${k}:${rendered}` : rendered;
  });
  return "&{" + parts.join(" ") + "}";
}

// BADTYPE rendering of a scalar (or a nested error) operand. The
// sharp/plusV flags are already cleared by the caller for non-%w
// verbs; width, precision, zero, space and the plus sign remain.
function badVerb(verb: string, arg: unknown, opts: FormatOpts): string {
  if (arg === null || arg === undefined) return `%!${verb}(<nil>)`;
  let rendered: string;
  if (arg instanceof Error) {
    rendered = errorStructForm(arg, opts);
  } else if (typeof arg === "string") {
    rendered = pad(truncateRunes(arg, opts.prec), opts);
  } else if (isIntegerValue(arg)) {
    rendered = formatInt(toBigInt(arg), opts, true);
  } else if (typeof arg === "number") {
    rendered = formatFloatOpts(arg, opts, true);
  } else if (typeof arg === "boolean") {
    rendered = pad(String(arg), opts);
  } else {
    rendered = formatValueOpts(arg, opts, false);
  }
  return `%!${verb}(${typeName(arg)}=${rendered})`;
}

// Recurse a verb into composite elements, map keys and values,
// and struct fields, as Go's printValue does for every verb.
function recurseComposite(
  verb: string,
  value: unknown,
  opts: FormatOpts,
): string {
  if (value instanceof Uint8Array) {
    const parts = [...value].map((b) =>
      verb === "d"
        ? formatInt(BigInt(b), opts, true)
        : `%!${verb}(uint8=${formatInt(BigInt(b), opts, true)})`,
    );
    return "[" + parts.join(" ") + "]";
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => formatVerb(verb, v, opts, false));
    return "[" + parts.join(" ") + "]";
  }
  if (isStruct(value)) {
    const parts = structFields(value).map(([, v]) =>
      formatVerb(verb, v, opts, false),
    );
    return "{" + parts.join(" ") + "}";
  }
  const record = value as Record<string, unknown>;
  const keys = sortedKeys(record);
  const parts = keys.map(
    (k) =>
      `${formatVerb(verb, k, opts, false)}:${formatVerb(verb, record[k], opts, false)}`,
  );
  return "map[" + parts.join(" ") + "]";
}

// A bad verb (or %d) on a top-level error recurses into the error
// struct: &{%!d(string=boom)}. Nested, the same operand is a
// BADTYPE whose rendering is the &{...} form.
function errorBadVerb(verb: string, err: Error, opts: FormatOpts): string {
  const parts = errorFields(err).map(([, v]) =>
    formatVerb(verb, v, opts, false),
  );
  return "&{" + parts.join(" ") + "}";
}

function formatVerb(
  verb: string,
  value: unknown,
  opts: FormatOpts,
  top: boolean,
): string {
  if (value === null || value === undefined) {
    if (!top) return "<nil>";
    return verb === "v" ? pad("<nil>", opts) : `%!${verb}(<nil>)`;
  }
  if (verb === "v") return formatValueOpts(value, opts, !top);
  // For every other verb Go clears sharpV/plusV before recursing;
  // the plus/space/zero signs and width/precision remain. %q keeps
  // sharp (backquote) and plus (ASCII-only) for its own operand.
  const inner: FormatOpts =
    verb === "q" ? opts : { ...opts, sharp: false, plus: opts.plus };
  switch (verb) {
    case "s":
      if (typeof value === "string") {
        return pad(truncateRunes(value, opts.prec), opts);
      }
      if (value instanceof Uint8Array) {
        return pad(
          truncateRunes(stringFromUtf8(value), opts.prec),
          opts,
        );
      }
      if (value instanceof Error) {
        return pad(truncateRunes(value.message, opts.prec), opts);
      }
      if (isComposite(value)) return recurseComposite(verb, value, inner);
      return badVerb(verb, value, inner);
    case "d":
      if (isIntegerValue(value)) return formatInt(toBigInt(value), opts, true);
      if (value instanceof Error) {
        return top
          ? errorBadVerb(verb, value, inner)
          : badVerb(verb, value, { ...inner, plus: false });
      }
      if (isComposite(value)) return recurseComposite(verb, value, inner);
      return badVerb(verb, value, inner);
    case "q":
      if (typeof value === "string") {
        return pad(quoteString(value, opts), opts);
      }
      if (value instanceof Uint8Array) {
        return pad(quoteBytes(value, opts), opts);
      }
      if (value instanceof Error) {
        return pad(quoteString(value.message, opts), opts);
      }
      if (isIntegerValue(value)) {
        return pad(quoteRune(Number(toBigInt(value)), !!opts.plus), opts);
      }
      if (isComposite(value)) return recurseComposite(verb, value, inner);
      return badVerb(verb, value, { ...inner, sharp: false });
    default:
      if (value instanceof Error) {
        return top
          ? errorBadVerb(verb, value, inner)
          : badVerb(verb, value, { ...inner, plus: false });
      }
      if (isComposite(value)) return recurseComposite(verb, value, inner);
      return badVerb(verb, value, inner);
  }
}

// Go verbs outside the frozen subset: using one throws instead of
// rendering BADTYPE. %w is implemented (Errorf); in Sprintf it
// renders BADTYPE as Go does.
const UNIMPLEMENTED_VERBS = new Set([..."bceEfFgGoOptUxX"]);

function unsupportedDirective(directive: string): PortError {
  return new PortError(
    `fmt: unsupported format directive ${directive} in gostd subset; ` +
      `a freeze amendment (interface-decisions.md section 15) must land the ` +
      `surface before a caller uses it`,
  );
}

interface FormatResult {
  text: string;
  causes: unknown[];
  wrapCount: number;
}

function formatDirectives(
  format: string,
  args: unknown[],
  errorfMode: boolean,
): FormatResult {
  let out = "";
  const causes: unknown[] = [];
  let wrapCount = 0;
  let argNum = 0;
  let reordered = false;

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
      else if (format[j] === "0") {
        if (!opts.minus) opts.zero = true;
      } else if (format[j] === "+") opts.plus = true;
      else if (format[j] === "-") {
        opts.minus = true;
        opts.zero = false;
      } else opts.space = true;
      j++;
    }
    let badIndex = false;
    let badWidth = false;
    let badPrec = false;
    // An explicit [n] awaiting its role: width/precision star
    // operand when a '*' follows, otherwise the verb operand.
    let pendingIndex: number | undefined;
    let pendingMalformed = false;

    // Parse a [n] group at j. Returns the index, or null for a
    // malformed group ([] / [x] / unterminated); advances j.
    const parseBracket = (): number | null => {
      const close = format.indexOf("]", j);
      reordered = true;
      if (close < 0) {
        j = format.length;
        return null;
      }
      const body = format.slice(j + 1, close);
      j = close + 1;
      if (!/^[0-9]+$/.test(body)) return null;
      return parseInt(body, 10);
    };

    const inRange = (n: number): boolean => n >= 1 && n <= args.length;

    // Star operand for width/precision. An indexed star takes
    // args[n-1] and leaves argNum after it; an out-of-range or
    // malformed index still consumes the next implicit operand
    // (evaluated as the width/precision) and marks BADINDEX.
    const takeStar = (kind: "width" | "prec"): void => {
      let operand: unknown;
      let present = true;
      if (pendingIndex !== undefined || pendingMalformed) {
        if (pendingIndex !== undefined && inRange(pendingIndex)) {
          operand = args[pendingIndex - 1];
          argNum = pendingIndex;
        } else {
          badIndex = true;
          if (argNum < args.length) operand = args[argNum++];
          else present = false;
        }
        pendingIndex = undefined;
        pendingMalformed = false;
      } else if (argNum < args.length) {
        operand = args[argNum++];
      } else {
        present = false;
      }
      if (!present || !isIntegerValue(operand)) {
        if (kind === "width") badWidth = true;
        else badPrec = true;
        return;
      }
      const n = Number(toBigInt(operand));
      if (kind === "width") {
        if (n < 0) {
          opts.minus = true;
          opts.zero = false;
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

    // A leading [n] before width/precision: only a following '*'
    // makes it a star index; before the verb it is the verb index;
    // before width digits or '.' it is a BADINDEX that still
    // repositions argNum to n-1 (when in range) for the stars and
    // implicit operands that follow.
    if (format[j] === "[") {
      const parsed = parseBracket();
      if (parsed === null) pendingMalformed = true;
      else pendingIndex = parsed;
    }
    if (format[j] === "*") {
      j++;
      takeStar("width");
    } else {
      if (pendingMalformed) {
        badIndex = true;
        pendingMalformed = false;
      } else if (
        pendingIndex !== undefined &&
        (format[j] === "." ||
          (format[j] >= "0" && format[j] <= "9"))
      ) {
        badIndex = true;
        if (inRange(pendingIndex)) argNum = pendingIndex - 1;
        pendingIndex = undefined;
      }
      if (pendingIndex === undefined) {
        const digitsStart = j;
        while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
        if (j > digitsStart) {
          opts.width = parseInt(format.slice(digitsStart, j), 10);
        }
      }
    }
    if (format[j] === ".") {
      j++;
      if (format[j] === "*") {
        j++;
        takeStar("prec");
      } else if (format[j] === "[") {
        const parsed = parseBracket();
        if (parsed === null) {
          pendingMalformed = true;
          opts.prec = 0;
        } else if (format[j] === "*") {
          pendingIndex = parsed;
          j++;
          takeStar("prec");
        } else {
          // %.[n]verb: precision 0 (or the digits after the index,
          // %.[n]5d) with n as the verb index.
          pendingIndex = parsed;
          const digitsStart = j;
          while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
          opts.prec =
            j > digitsStart ? parseInt(format.slice(digitsStart, j), 10) : 0;
        }
      } else {
        const digitsStart = j;
        while (j < format.length && format[j] >= "0" && format[j] <= "9") j++;
        opts.prec =
          j > digitsStart ? parseInt(format.slice(digitsStart, j), 10) : 0;
      }
    }
    if (pendingIndex === undefined && !pendingMalformed && format[j] === "[") {
      const parsed = parseBracket();
      if (parsed === null) pendingMalformed = true;
      else pendingIndex = parsed;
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
      // %[n]% prints % and leaves the next implicit operand at
      // args[n-1]; an out-of-range index leaves argNum unchanged.
      if (pendingIndex !== undefined && inRange(pendingIndex)) {
        argNum = pendingIndex - 1;
      }
      out += "%";
      continue;
    }
    if (badWidth) out += "%!(BADWIDTH)";
    if (badPrec) out += "%!(BADPREC)";
    if (badIndex || pendingMalformed) {
      if (pendingIndex !== undefined && inRange(pendingIndex)) {
        argNum = pendingIndex - 1;
      }
      out += `%!${verb}(BADINDEX)`;
      continue;
    }
    let arg: unknown;
    if (pendingIndex !== undefined) {
      if (!inRange(pendingIndex)) {
        out += `%!${verb}(BADINDEX)`;
        continue;
      }
      arg = args[pendingIndex - 1];
      argNum = pendingIndex;
    } else if (argNum >= args.length) {
      out += `%!${verb}(MISSING)`;
      continue;
    } else {
      arg = args[argNum++];
    }
    switch (verb) {
      case "T":
        out += pad(truncateRunes(typeName(arg), opts.prec), opts);
        break;
      case "w": {
        if (errorfMode) wrapCount++;
        if (errorfMode && arg instanceof Error) {
          causes.push(arg);
          if (opts.sharp) {
            // Go dereferences the error pointer before the bad
            // verb: &%!w(errors.errorString=errors.errorString{...}).
            const deref = typeName(arg).replace(/^\*/, "");
            out += `&%!w(${deref}=${sharpError(arg, opts).slice(1)})`;
          } else {
            out += pad(truncateRunes(arg.message, opts.prec), opts);
          }
        } else if (arg === null || arg === undefined) {
          out += "%!w(<nil>)";
        } else {
          // %w outside Errorf (or of a non-error) is a BADTYPE
          // whose rendering keeps sharp/plusV: %#w quotes, %+w
          // names struct fields, an error renders as &{...}.
          const rendered =
            arg instanceof Error
              ? errorStructForm(arg, opts)
              : formatValueOpts(arg, opts, false);
          out += `%!w(${typeName(arg)}=${rendered})`;
        }
        break;
      }
      default:
        out += formatVerb(verb, arg, opts, true);
    }
  }
  if (!reordered && argNum < args.length) {
    const extra = args
      .slice(argNum)
      .map((a) =>
        a === null || a === undefined
          ? "<nil>"
          : `${typeName(a)}=${formatValueOpts(a, {}, false)}`,
      )
      .join(", ");
    out += `%!(EXTRA ${extra})`;
  }
  return { text: out, causes, wrapCount };
}

// fmt.Sprintf, frozen verb subset.
export function sprintf(format: string, ...args: unknown[]): string {
  return formatDirectives(format, args, false).text;
}

// fmt.Errorf: the formatted message plus one cause branch per %w
// verb whose operand is an error, in order (PORTING.md section 5).
export function errorf(format: string, ...args: unknown[]): PortError {
  const { text, causes, wrapCount } = formatDirectives(format, args, true);
  const err = new PortError(text, { causes });
  if (wrapCount > 0) {
    Object.defineProperty(err, wrapKind, {
      value: wrapCount === 1 ? "wrapError" : "wrapErrors",
    });
  }
  return err;
}
