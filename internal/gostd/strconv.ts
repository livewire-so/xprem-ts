// strconv package subset: ParseInt/Atoi/ParseUint, FormatInt/Itoa,
// and Quote (the fmt %q string form). Error messages keep Go's exact
// shape (PORTING.md section 5, stdlib message fidelity).

import { GoStdError } from "./errors.ts";
import { assertNoLoneSurrogates } from "./strings.ts";
import { goIsPrint } from "./unicode.ts";

export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;
export const UINT64_MAX = 2n ** 64n - 1n;

// strconv.Quote: a double-quoted Go string literal. Printable runes
// (unicode.IsPrint) stay literal, including non-ASCII; the named
// escapes are used where Go uses them; other non-printable runes take
// \xNN below U+0080, \uNNNN in the BMP, \UNNNNNNNN above it. A lone
// surrogate has no Go counterpart and is rejected (PORTING.md
// section 3) rather than substituted.
export function goQuote(s: string): string {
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
    if (goIsPrint(cp)) {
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
  const code = ch.charCodeAt(0);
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
): bigint {
  const syntaxError = (): GoStdError =>
    new GoStdError(
      `strconv.${funcName}: parsing ${goQuote(original)}: invalid syntax`,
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
  } else if (base < 2 || base > 36) {
    throw new GoStdError(`strconv: illegal AppendInt/FormatInt base`);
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
  const min = signed ? INT64_MIN : 0n;
  const max = signed ? INT64_MAX : UINT64_MAX;
  if (result < min || result > max) {
    throw new GoStdError(
      `strconv.${funcName}: parsing ${goQuote(original)}: value out of range`,
    );
  }
  return result;
}

// strconv.ParseInt(s, base, 64). Default base 10, the form the pilot
// surface used; underscores are base-0 only, as in Go.
export function goParseInt64(s: string, base = 10): bigint {
  return parseInteger("ParseInt", s, base, true);
}

// strconv.ParseUint(s, base, 64).
export function goParseUint64(s: string, base = 10): bigint {
  return parseInteger("ParseUint", s, base, false);
}

// strconv.Atoi on a 64-bit platform is ParseInt(s, 10, 0) with
// int = int64; the error names Atoi.
export function goAtoi(s: string): bigint {
  try {
    return goParseInt64(s, 10);
  } catch (err) {
    if (err instanceof GoStdError) {
      throw new GoStdError(err.message.replace("strconv.ParseInt", "strconv.Atoi"));
    }
    throw err;
  }
}

// strconv.FormatInt(i, base): lowercase digits, sign only for negatives.
export function goFormatInt64(value: bigint, base = 10): string {
  if (base < 2 || base > 36) {
    throw new GoStdError(`strconv: illegal AppendInt/FormatInt base`);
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
export function goFormatUint64(value: bigint, base = 10): string {
  if (value < 0n) {
    throw new GoStdError(`strconv.FormatUint: negative value ${value}`);
  }
  return goFormatInt64(value, base);
}

// strconv.Itoa.
export function goItoa(value: bigint): string {
  return goFormatInt64(value, 10);
}

// strconv.ParseBool: 1, t, T, TRUE, true, True / 0, f, F, FALSE,
// false, False. Anything else is a syntax error.
export function goParseBool(s: string): boolean {
  switch (s) {
    case "1": case "t": case "T": case "TRUE": case "true": case "True":
      return true;
    case "0": case "f": case "F": case "FALSE": case "false": case "False":
      return false;
    default:
      throw new GoStdError(
        `strconv.ParseBool: parsing ${goQuote(s)}: invalid syntax`,
      );
  }
}

// strconv.FormatBool.
export function goFormatBool(value: boolean): string {
  return value ? "true" : "false";
}
