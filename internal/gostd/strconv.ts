// strconv package subset: integer, float and bool conversions,
// and Quote (the fmt %q string form). Error messages keep Go's exact
// shape (PORTING.md section 5, stdlib message fidelity).

import { PortError } from "../types/errors.ts";
import { assertNoLoneSurrogates } from "./strings.ts";
import { isPrint } from "./unicode.ts";

export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;
export const UINT64_MAX = 2n ** 64n - 1n;

// strconv.Quote: a double-quoted Go string literal. Printable runes
// (unicode.IsPrint) stay literal, including non-ASCII; the named
// escapes are used where Go uses them; other non-printable runes take
// \xNN below U+0080, \uNNNN in the BMP, \UNNNNNNNN above it. A lone
// surrogate has no Go counterpart and is rejected (PORTING.md
// section 3) rather than substituted.
export function quote(s: string): string {
  assertNoLoneSurrogates(s);
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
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
    if (isPrint(cp)) {
      out += ch;
    } else if (cp < 0x80) {
      out += "\\x" + cp.toString(16).padStart(2, "0");
    } else if (cp <= 0xffff) {
      out += "\\u" + cp.toString(16).padStart(4, "0");
    } else {
      out += "\\U" + cp.toString(16).padStart(8, "0");
    }
  }
  return out + '"';
}

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";

function digitValue(ch: string): number {
  const code = ch.codePointAt(0) as number;
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x5a) return code - 0x41 + 10;
  return -1;
}

// Shared ParseInt/ParseUint core. base 0 means the prefix decides
// (0x hex, 0o/leading-0 octal, 0b binary, otherwise decimal) and
// underscores are permitted between digits as in Go literals; an
// explicit base rejects underscores and prefixes.
function parseInteger(
  funcName: string,
  original: string,
  base: number,
  signed: boolean,
  bitSize: number,
): bigint {
  // Go panics on an illegal base/bitSize; the panic text is the
  // contract a recovered panic would print.
  if (base !== 0 && (base < 2 || base > 36)) {
    throw new PortError(`strconv: illegal ${funcName} base ${base}`);
  }
  if (bitSize < 0 || bitSize > 64) {
    throw new PortError(`strconv: illegal ${funcName} bitSize ${bitSize}`);
  }
  const bits = bitSize === 0 ? 64 : bitSize;
  const syntaxError = (): PortError =>
    new PortError(
      `strconv.${funcName}: parsing ${quote(original)}: invalid syntax`,
    );
  let s = original;
  if (s === "") throw syntaxError();
  let negative = false;
  if (s[0] === "+" || s[0] === "-") {
    negative = s[0] === "-";
    if (negative && !signed) throw syntaxError();
    s = s.slice(1);
    if (s === "") throw syntaxError();
  }
  let effectiveBase = base;
  let strippedPrefix = false;
  if (base === 0) {
    if (s.length >= 2 && s[0] === "0" && (s[1] === "x" || s[1] === "X")) {
      effectiveBase = 16;
      s = s.slice(2);
      strippedPrefix = true;
    } else if (s.length >= 2 && s[0] === "0" && (s[1] === "o" || s[1] === "O")) {
      effectiveBase = 8;
      s = s.slice(2);
      strippedPrefix = true;
    } else if (s.length >= 2 && s[0] === "0" && (s[1] === "b" || s[1] === "B")) {
      effectiveBase = 2;
      s = s.slice(2);
      strippedPrefix = true;
    } else if (s.length > 1 && s[0] === "0") {
      effectiveBase = 8;
    } else {
      effectiveBase = 10;
    }
  }
  if (s === "") throw syntaxError();
  let value = 0n;
  let sawDigit = false;
  let prevUnderscore = !strippedPrefix; // no leading/doubled underscore; one may follow a base prefix
  for (const ch of s) {
    if (ch === "_") {
      if (base !== 0 || prevUnderscore) throw syntaxError();
      prevUnderscore = true;
      continue;
    }
    const d = digitValue(ch);
    if (d < 0 || d >= effectiveBase) throw syntaxError();
    value = value * BigInt(effectiveBase) + BigInt(d);
    sawDigit = true;
    prevUnderscore = false;
  }
  if (!sawDigit || prevUnderscore) throw syntaxError();
  const result = negative ? -value : value;
  const min = signed ? -(2n ** BigInt(bits - 1)) : 0n;
  const max = signed
    ? 2n ** BigInt(bits - 1) - 1n
    : 2n ** BigInt(bits) - 1n;
  if (result < min || result > max) {
    throw new PortError(
      `strconv.${funcName}: parsing ${quote(original)}: value out of range`,
    );
  }
  return result;
}

// strconv.ParseInt(s, base, bitSize). Defaults are the pilot form
// (base 10, 64-bit); bitSize 0 means int (64-bit here), and a value
// outside the bitSize range is the same range error Go returns
// (Go also returns the clamped value beside the error; the throw
// convention here carries only the error, recorded in
// interface-decisions.md section 16). Underscores are base-0 only.
export function strconvParseInt(s: string, base = 10, bitSize = 64): bigint {
  return parseInteger("ParseInt", s, base, true, bitSize);
}

// strconv.ParseUint(s, base, bitSize).
export function parseUint(s: string, base = 10, bitSize = 64): bigint {
  return parseInteger("ParseUint", s, base, false, bitSize);
}

// strconv.Atoi on a 64-bit platform is ParseInt(s, 10, 0) with
// int = int64; the error names Atoi.
export function atoi(s: string): bigint {
  try {
    return strconvParseInt(s, 10);
  } catch (err) {
    if (err instanceof PortError) {
      throw new PortError(err.message.replace("strconv.ParseInt", "strconv.Atoi"));
    }
    throw err;
  }
}

// strconv.FormatInt(i, base): lowercase digits, sign only for negatives.
export function formatInt(value: bigint, base = 10): string {
  if (base < 2 || base > 36) {
    throw new PortError(`strconv: illegal AppendInt/FormatInt base`);
  }
  if (value === 0n) return "0";
  const negative = value < 0n;
  let rest = negative ? -value : value;
  let out = "";
  const bigBase = BigInt(base);
  while (rest > 0n) {
    out = DIGITS[Number(rest % bigBase)] + out;
    rest = rest / bigBase;
  }
  return negative ? "-" + out : out;
}

// strconv.FormatUint(i, base).
export function formatUint(value: bigint, base = 10): string {
  if (value < 0n) {
    throw new PortError(`strconv.FormatUint: negative value ${value}`);
  }
  return formatInt(value, base);
}

// strconv.Itoa.
export function itoa(value: bigint): string {
  return formatInt(value, 10);
}

// strconv.ParseBool: 1, t, T, TRUE, true, True / 0, f, F, FALSE,
// false, False. Anything else is a syntax error.
export function parseBool(s: string): boolean {
  switch (s) {
    case "1": case "t": case "T": case "TRUE": case "true": case "True":
      return true;
    case "0": case "f": case "F": case "FALSE": case "false": case "False":
      return false;
    default:
      throw new PortError(
        `strconv.ParseBool: parsing ${quote(s)}: invalid syntax`,
      );
  }
}

// strconv.FormatBool.
export function formatBool(value: boolean): string {
  return value ? "true" : "false";
}

// Each digit run permits underscores only between digits. A hex
// prefix also counts as a digit immediately before the first run.
const decRun = "[0-9](?:_?[0-9])*";
const hexRun = "[0-9a-f](?:_?[0-9a-f])*";
const decimalFloat = new RegExp(
  `^(${decRun}(?:\\.(?:${decRun})?)?|\\.${decRun})(?:e([+-]?${decRun}))?$`, "i",
);
const hexFloat = new RegExp(
  `^0x(_?${hexRun}(?:\\.(?:${hexRun})?)?|\\.${hexRun})p([+-]?${decRun})$`, "i",
);

// Round a nonnegative rational to the nearest integer, ties to even.
function roundEven(n: bigint, d: bigint): bigint {
  const q = n / d;
  const twice = (n % d) * 2n;
  return twice > d || (twice === d && q % 2n !== 0n) ? q + 1n : q;
}

// Round directly at the target spacing. Going through Number first
// can move a decimal onto an exact float32 midpoint.
function scaledFloat(m: bigint, base: bigint, exp: number, bitSize: number): number {
  const n = exp > 0 ? m * base ** BigInt(exp) : m;
  const d = exp < 0 ? base ** BigInt(-exp) : 1n;
  let top = n.toString(2).length - d.toString(2).length;
  if ((n >> BigInt(top)) < d) top--;
  // Subnormals keep the spacing of the smallest normal.
  const shift = bitSize === 32 ? Math.max(top - 23, -149) : Math.max(top - 52, -1074);
  const significand = shift < 0
    ? roundEven(n << BigInt(-shift), d)
    : roundEven(n, d << BigInt(shift));
  const value = Number(significand) * 2 ** shift;
  return bitSize === 32 ? Math.fround(value) : value;
}

// strconv.ParseFloat. Only bitSize 32 selects float32, returned as
// a number. All other sizes select float64. As with ParseInt, the
// throw convention carries only the range error. Go also returns
// signed infinity beside it, which no current caller needs.
export function strconvParseFloat(s: string, bitSize = 64): number {
  if (/^nan$/i.test(s)) return NaN;
  const negative = s[0] === "-";
  const body = negative || s[0] === "+" ? s.slice(1) : s;
  if (/^inf(?:inity)?$/i.test(body)) return negative ? -Infinity : Infinity;
  const hex = /^0x/i.test(body);
  const match = (hex ? hexFloat : decimalFloat).exec(body);
  if (!match) {
    throw new PortError(`strconv.ParseFloat: parsing ${quote(s)}: invalid syntax`);
  }
  const mantissa = match[1].replaceAll("_", "");
  const point = mantissa.indexOf(".");
  const fraction = point < 0 ? 0 : mantissa.length - point - 1;
  let digits = mantissa.replace(".", "").replace(/^0+/, "");
  const width = hex ? 4 : 1;
  let exp = Number(match[2]?.replaceAll("_", "") ?? 0) - width * fraction;
  const position = exp + width * digits.length;
  const rangeError = (): PortError =>
    new PortError(`strconv.ParseFloat: parsing ${quote(s)}: value out of range`);
  if (!digits || position < (hex ? -1075 : -324)) return negative ? -0 : 0;
  if (position > (hex ? 1027 : 309)) throw rangeError();

  // Even the longest binary64 midpoint has at most 768 significant
  // decimal digits (a 54-bit integer times 5^1075). Beyond that we
  // only need to know whether the discarded tail was nonzero.
  if (digits.length > 800) {
    exp += width * (digits.length - 801);
    digits = digits.slice(0, 800) + (/[^0]/.test(digits.slice(800)) ? "1" : "0");
  }
  const m = BigInt(hex ? "0x" + digits : digits);
  const value = scaledFloat(m, hex ? 2n : 10n, exp, bitSize);
  if (!Number.isFinite(value)) throw rangeError();
  return negative ? -value : value;
}

// Return m and exp such that |value| = m * 2^exp, keeping the
// implicit leading bit for normals and the fixed exponent for zero.
function binaryParts(value: number, bitSize: number): [bigint, number] {
  const view = new DataView(new ArrayBuffer(8));
  const single = bitSize === 32;
  if (single) view.setFloat32(0, value);
  else view.setFloat64(0, value);
  const bits = single ? BigInt(view.getUint32(0)) : view.getBigUint64(0);
  const hidden = single ? 1n << 23n : 1n << 52n;
  const field = Number(bits / hidden);
  const fraction = bits % hidden;
  const min = single ? -149 : -1074;
  return field === 0 ? [fraction, min] : [hidden + fraction, min + field - 1];
}

function signedExponent(exp: number, width = 2): string {
  return (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(width, "0");
}

function formatHex(m: bigint, exp: number, prec: number): string {
  const bits = m.toString(2).length - 1;
  exp = m === 0n ? 0 : exp + bits;
  const exact = Math.ceil(bits / 4);
  const places = prec < 0 ? exact : Math.min(prec, exact);
  const shift = 4 * places - bits;
  let rounded = shift < 0 ? roundEven(m, 1n << BigInt(-shift)) : m << BigInt(shift);
  if (rounded === 2n << BigInt(4 * places)) {
    rounded >>= 1n;
    exp++;
  }
  const digits = rounded.toString(16);
  const tail = digits.slice(1);
  const fraction = prec < 0 ? tail.replace(/0+$/, "") : tail.padEnd(prec, "0");
  return "0x" + digits[0] + (fraction ? "." + fraction : "") + "p" + signedExponent(exp);
}

// Return decimal digits and the position of the decimal point.
function decimalParts(
  value: number, m: bigint, exp: number, bitSize: number, format: string, prec: number,
): [string, number] {
  if (m === 0n) return ["0", 1];
  if (prec < 0 && bitSize === 64) {
    const [digits, exponent] = value.toExponential().split("e");
    return [digits.replace(".", ""), Number(exponent) + 1];
  }

  // Expand the exact binary value before rounding to decimal places.
  const coefficient = exp < 0 ? m * 5n ** BigInt(-exp) : m << BigInt(exp);
  const digits = coefficient.toString();
  const point = digits.length + Math.min(0, exp);
  if (prec < 0) {
    // Nine significant digits suffice for float32. At a power of two
    // the upper rounding interval can be wider, so the next digit up
    // may round-trip even when the closer lower candidate does not.
    for (let count = 1; count <= 9 && count < digits.length; count++) {
      const unit = 10n ** BigInt(digits.length - count);
      // Go 1.26's shortest float32 path prefers the upper decimal
      // on a tie at a power of two (e.g. 2^-12).
      const nearest = m === 1n << 23n
        ? (coefficient + unit / 2n) / unit
        : roundEven(coefficient, unit);
      const scale = point - count;
      for (const candidate of [nearest, nearest + 1n]) {
        if (scaledFloat(candidate, 10n, scale, 32) === value) {
          const result = candidate.toString();
          return [result, result.length + scale];
        }
      }
    }
    return [digits, point];
  }
  const count = format === "f" ? point + prec : format === "e" ? prec + 1 : Math.max(prec, 1);
  if (count >= digits.length) return [digits, point];
  if (count < 0) return ["0", 1];
  const rounded = roundEven(coefficient, 10n ** BigInt(digits.length - count));
  if (rounded === 0n) return ["0", 1];
  const result = rounded.toString();
  return [result, point + result.length - count];
}

function formatDecimal(digits: string, point: number, format: string, prec: number): string {
  const general = format === "g";
  const threshold = prec < 0 ? 6 : Math.max(prec, 1);
  const scientific = format === "e" || (general && (point - 1 < -4 || point - 1 >= threshold));
  digits = digits.replace(/0+$/, "") || "0";
  const split = scientific ? 1 : point;
  const integer = split <= 0 ? "0" : digits.slice(0, split).padEnd(split, "0");
  let fraction = split < 0 ? "0".repeat(-split) + digits : digits.slice(split);
  if (!general && prec >= 0) fraction = fraction.padEnd(prec, "0");
  const suffix = scientific ? "e" + signedExponent(point - 1) : "";
  return integer + (fraction ? "." + fraction : "") + suffix;
}

// strconv.FormatFloat. Negative precision selects the shortest
// representation that parses back to the value at the given size.
export function formatFloat(value: number, format: string, prec: number, bitSize = 64): string {
  if (bitSize !== 32 && bitSize !== 64) {
    throw new PortError("strconv: illegal AppendFloat/FormatFloat bitSize");
  }
  if (bitSize === 32) value = Math.fround(value);
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value < 0 ? "-Inf" : "+Inf";
  if (format.length !== 1 || !"eEfgGxXb".includes(format)) return "%" + format;
  const sign = value < 0 || Object.is(value, -0) ? "-" : "";
  value = Math.abs(value);
  const [m, exp] = binaryParts(value, bitSize);
  if (format === "b") return sign + m + "p" + signedExponent(exp, 1);
  const lower = format.toLowerCase();
  let result: string;
  if (lower === "x") {
    result = formatHex(m, exp, prec);
  } else {
    const [digits, point] = decimalParts(value, m, exp, bitSize, lower, prec);
    result = formatDecimal(digits, point, lower, prec);
  }
  return sign + (format === lower ? result : result.toUpperCase());
}
