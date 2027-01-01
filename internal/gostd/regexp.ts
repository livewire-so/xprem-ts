// Go regexp (RE2) translation helpers (PORTING.md section 3),
// scoped to the five production patterns (config GCP secret name,
// expoimport history asset key, upload manifest key, middleware
// peer-address redaction, signing-key AWS secret id). This is not a
// general RE2 engine: constructs outside the translated subset
// (lookaround, backreferences, \A/\z anchors, scoped flag groups,
// negated POSIX classes) throw instead of approximating.
//
// Translation rules that matter for parity:
// - \d and \w are ASCII-only in RE2; they become explicit ASCII
//   classes. Under (?i) RE2 fold-closes the class, admitting
//   U+212A (fold of K/k) and U+017F (fold of S/s) into \w and
//   excluding them from \W; JS `i`+`u` fold closure of the
//   explicit A-Za-z range does exactly the same, so no special
//   casing is wanted. \b/\B under (?i) are the exception: JS
//   treats the fold variants as word characters there, RE2's
//   ASCII boundary does not.
// - RE2 \s is [\t\n\f\r ]; JS \s also matches \v and Unicode
//   spaces, so \s becomes the explicit RE2 set.
// - RE2 `.` excludes only \n; JS `.` also excludes \r/U+2028/
//   U+2029, so `.` becomes [^\n] (or [\s\S] under (?s)).
// - (?m) ^/$ are line boundaries at \n only in RE2; JS `m` also
//   breaks at \r/U+2028/U+2029, so `m` is translated to
//   lookarounds instead of passed through.
// - Replacement strings use Go Expand rules ($1, ${name}, $$),
//   not JS replace patterns.

import { PortError } from "../types/errors.ts";
import { quote } from "./strconv.ts";

// Inverse of the Latin-1 byte view Regexp.replaceAll builds with
// String.fromCharCode: byte b is the character U+00b. A table, not
// UTF-16 unit arithmetic and not TextEncoder (which would UTF-8
// encode bytes >= 0x80 and break byte preservation).
const LATIN1_BYTE = new Map(
  Array.from({ length: 256 }, (_, b) => [String.fromCharCode(b), b]),
);

export interface TranslatedPattern {
  source: string;
  flags: string;
}

const POSIX_CLASSES: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7f",
  blank: "\\t ",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-/:-@\\[-`{-~",
  space: "\\t\\n\\v\\f\\r ",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
};

function unsupported(pattern: string, what: string): PortError {
  return new PortError(
    `error parsing regexp: unsupported construct ${what} in \`${pattern}\``,
  );
}

interface ClassElement {
  kind: "single" | "expansion";
  out: string;
  src: string;
  cp: number;
}

// Parse one [...] class starting at pattern[start] === "[".
// A "-" after a class expansion (\s, \d, \w, \p{...}, POSIX) is a
// literal in RE2, never a range operator, so it is escaped in the
// output: unescaped, the expansion's last character would form a
// range with what follows ([\s-a] would become space-to-a). A "-"
// between two single characters is a range and is validated with
// Go's error text; a class expansion as the range end is an error
// in RE2 ([a-\s], [a-[:alpha:]]), not a literal.
function parseCharClass(
  pattern: string,
  start: number,
): { out: string; next: number } {
  let i = start + 1;
  let out = "[";
  if (pattern[i] === "^") {
    out += "^";
    i++;
  }
  let first = true;

  const element = (rangeLoSrc?: string): ClassElement => {
    const c = pattern[i];
    if (c === "[") {
      const posix = /^\[:(\^?)([A-Za-z]+):\]/.exec(pattern.slice(i));
      if (posix) {
        if (rangeLoSrc !== undefined) {
          throw new PortError(
            `error parsing regexp: invalid character class range: \`${rangeLoSrc}-[\``,
          );
        }
        if (posix[1] === "^") throw unsupported(pattern, `[:^${posix[2]}:]`);
        const translated = POSIX_CLASSES[posix[2]];
        if (translated === undefined) {
          throw new PortError(
            `error parsing regexp: invalid character class range: \`${posix[0]}\``,
          );
        }
        i += posix[0].length;
        return { kind: "expansion", out: translated, src: posix[0], cp: -1 };
      }
      i++;
      return { kind: "single", out: "\\[", src: "[", cp: 0x5b };
    }
    if (c === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        throw new PortError(
          `error parsing regexp: trailing backslash at end of expression: \`${pattern}\``,
        );
      }
      const escapeError = () =>
        new PortError(
          `error parsing regexp: invalid escape sequence: \`\\${next}\``,
        );
      i += 2;
      switch (next) {
        case "d":
        case "s":
        case "w": {
          if (rangeLoSrc !== undefined) throw escapeError();
          const expansion =
            next === "d" ? "0-9" : next === "s" ? "\\t\\n\\f\\r " : "0-9A-Za-z_";
          return { kind: "expansion", out: expansion, src: "\\" + next, cp: -1 };
        }
        case "D":
        case "S":
        case "W":
          if (rangeLoSrc !== undefined) throw escapeError();
          throw unsupported(pattern, `\\${next} in character class`);
        case "b":
        case "B":
          // Word boundary is not a class member in RE2 (and \b is
          // not backspace there either).
          throw escapeError();
        case "A":
        case "z":
        case "C":
        case "Q":
          throw unsupported(pattern, `\\${next}`);
        case "a":
          return { kind: "single", out: "\\x07", src: "\\a", cp: 0x07 };
        case "f":
        case "n":
        case "r":
        case "t":
        case "v": {
          const cp = { f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b }[next];
          return { kind: "single", out: "\\" + next, src: "\\" + next, cp };
        }
        case "x": {
          if (pattern[i] === "{") {
            const close = pattern.indexOf("}", i);
            if (close < 0) throw unsupported(pattern, "\\x{");
            const hex = pattern.slice(i + 1, close);
            const src = "\\x{" + hex + "}";
            i = close + 1;
            return {
              kind: "single",
              out: "\\u{" + hex + "}",
              src,
              cp: parseInt(hex, 16),
            };
          }
          const hex = pattern.slice(i, i + 2);
          i += 2;
          return {
            kind: "single",
            out: "\\x" + hex,
            src: "\\x" + hex,
            cp: parseInt(hex, 16),
          };
        }
        case "p":
        case "P": {
          if (rangeLoSrc !== undefined) throw escapeError();
          let name: string;
          if (pattern[i] === "{") {
            const close = pattern.indexOf("}", i);
            if (close < 0) throw unsupported(pattern, "\\p{");
            name = pattern.slice(i + 1, close);
            i = close + 1;
          } else {
            name = pattern[i] ?? "";
            i += 1;
          }
          if (!/^[A-Za-z]{1,2}$/.test(name)) {
            throw unsupported(pattern, `\\${next}{${name}}`);
          }
          return {
            kind: "expansion",
            out: `\\${next}{${name}}`,
            src: `\\${next}{${name}}`,
            cp: -1,
          };
        }
        default: {
          if (next >= "1" && next <= "9") {
            throw unsupported(pattern, "backreference");
          }
          if (/[A-Za-z0-9]/.test(next)) throw unsupported(pattern, `\\${next}`);
          return {
            kind: "single",
            out: "\\]\\\\^-".includes(next) ? "\\" + next : next,
            src: "\\" + next,
            cp: next.codePointAt(0) as number,
          };
        }
      }
    }
    const cp = pattern.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    return {
      kind: "single",
      out: ch === "]" || ch === "-" ? "\\" + ch : ch,
      src: ch,
      cp,
    };
  };

  for (;;) {
    if (i >= pattern.length) {
      throw new PortError(
        `error parsing regexp: missing closing ]: \`${pattern}\``,
      );
    }
    if (pattern[i] === "]" && !first) {
      i++;
      return { out: out + "]", next: i };
    }
    const el = element();
    first = false;
    // Range: single "-" single, where the "-" is not the literal
    // trailing dash before "]". A literal "-" element (after an
    // expansion, after a range, or leading) can itself be the
    // low end of a range: [\s--a] is \s plus the range --a.
    if (
      el.kind === "single" &&
      pattern[i] === "-" &&
      i + 1 < pattern.length &&
      pattern[i + 1] !== "]"
    ) {
      i++; // consume "-"
      const hi = element(el.src);
      if (hi.kind !== "single" || el.cp > hi.cp) {
        throw new PortError(
          `error parsing regexp: invalid character class range: \`${el.src}-${hi.src}\``,
        );
      }
      out += el.out + "-" + hi.out;
    } else {
      out += el.out;
    }
  }
}

export function translateRe2Pattern(pattern: string): TranslatedPattern {
  let flags = "";
  let i = 0;
  // Leading flag group (?ims) applies to the whole pattern.
  const flagGroup = /^\(\?([ims]+)\)/.exec(pattern);
  if (flagGroup) {
    flags = [...new Set(flagGroup[1])].join("");
    i = flagGroup[0].length;
  }
  const dotAll = flags.includes("s");
  const multiline = flags.includes("m");
  const ignoreCase = flags.includes("i");
  let out = "";
  // Repetition validation with Go's error text: a quantifier needs
  // a preceding atom, and quantifiers do not nest (a lazy "?" is
  // part of the quantifier it follows).
  let prevAtom = false;
  let prevQuantifier = "";
  const quantifier = (text: string) => {
    if (!prevAtom) {
      if (prevQuantifier !== "") {
        throw new PortError(
          `error parsing regexp: invalid nested repetition operator: \`${prevQuantifier}${text}\``,
        );
      }
      throw new PortError(
        `error parsing regexp: missing argument to repetition operator: \`${text}\``,
      );
    }
    prevAtom = false;
    prevQuantifier = text;
  };
  const atom = () => {
    prevAtom = true;
    prevQuantifier = "";
  };

  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        throw new PortError(
          `error parsing regexp: trailing backslash at end of expression: \`${pattern}\``,
        );
      }
      i += 2;
      switch (next) {
        case "d":
          out += "[0-9]";
          break;
        case "D":
          out += "[^0-9]";
          break;
        case "w":
          out += "[0-9A-Za-z_]";
          break;
        case "W":
          out += "[^0-9A-Za-z_]";
          break;
        case "s":
          out += "[\\t\\n\\f\\r ]";
          break;
        case "S":
          out += "[^\\t\\n\\f\\r ]";
          break;
        case "b":
        case "B": {
          // JS \b under i treats U+212A/U+017F as word characters;
          // RE2's ASCII boundary does not, and no i-mode class can
          // tell the fold variants from K/k/S/s. Scope i off for
          // the boundary assertion itself (RegExp modifiers; a
          // runtime without them fails at compile, not silently).
          out += ignoreCase ? `(?-i:\\${next})` : "\\" + next;
          break;
        }
        case "A":
        case "z":
        case "C":
        case "Q":
          throw unsupported(pattern, `\\${next}`);
        case "a":
          out += "\\x07";
          break;
        case "f":
        case "n":
        case "r":
        case "t":
        case "v":
          out += "\\" + next;
          break;
        case "x": {
          if (pattern[i] === "{") {
            const close = pattern.indexOf("}", i);
            if (close < 0) throw unsupported(pattern, "\\x{");
            out += "\\u{" + pattern.slice(i + 1, close) + "}";
            i = close + 1;
          } else {
            out += "\\x" + pattern.slice(i, i + 2);
            i += 2;
          }
          break;
        }
        case "p":
        case "P": {
          let name: string;
          if (pattern[i] === "{") {
            const close = pattern.indexOf("}", i);
            if (close < 0) throw unsupported(pattern, "\\p{");
            name = pattern.slice(i + 1, close);
            i = close + 1;
          } else {
            name = pattern[i] ?? "";
            i += 1;
          }
          if (!/^[A-Za-z]{1,2}$/.test(name)) {
            throw unsupported(pattern, `\\${next}{${name}}`);
          }
          out += `\\${next}{${name}}`;
          break;
        }
        default:
          if (next >= "1" && next <= "9") {
            throw unsupported(pattern, "backreference");
          }
          if (/[A-Za-z0-9]/.test(next)) {
            throw unsupported(pattern, `\\${next}`);
          }
          // Escaped punctuation: keep the escape only where JS
          // (u flag) requires or allows it.
          out += "^$\\.*+?()[]{}|/".includes(next) ? "\\" + next : next;
      }
      atom();
      continue;
    }
    if (c === "[") {
      const parsed = parseCharClass(pattern, i);
      out += parsed.out;
      i = parsed.next;
      atom();
      continue;
    }
    if (c === "(" && pattern[i + 1] === "?") {
      const rest = pattern.slice(i);
      if (rest.startsWith("(?:")) {
        out += "(?:";
        i += 3;
        prevAtom = false;
        prevQuantifier = "";
        continue;
      }
      const named = /^\(\?P?<([A-Za-z0-9_]+)>/.exec(rest);
      if (named) {
        out += `(?<${named[1]}>`;
        i += named[0].length;
        prevAtom = false;
        prevQuantifier = "";
        continue;
      }
      throw unsupported(pattern, rest.slice(0, 4));
    }
    if (c === "(" || c === "|") {
      out += c;
      i++;
      prevAtom = false;
      prevQuantifier = "";
      continue;
    }
    if (c === ")") {
      out += c;
      i++;
      atom();
      continue;
    }
    if (c === ".") {
      out += dotAll ? "[\\s\\S]" : "[^\\n]";
      i++;
      atom();
      continue;
    }
    if (c === "^") {
      out += multiline ? "(?:^|(?<=\\n))" : "^";
      i++;
      atom();
      continue;
    }
    if (c === "$") {
      out += multiline ? "(?:$|(?=\\n))" : "$";
      i++;
      atom();
      continue;
    }
    if (c === "*" || c === "+" || c === "?") {
      quantifier(c);
      let text = c;
      i++;
      if (pattern[i] === "?") {
        text += "?";
        prevQuantifier = text;
        i++;
      }
      out += text;
      continue;
    }
    if (c === "{") {
      const repeat = /^\{([0-9]+)(,([0-9]*))?\}/.exec(pattern.slice(i));
      if (repeat) {
        const min = Number(repeat[1]);
        const max =
          repeat[3] === undefined || repeat[3] === ""
            ? undefined
            : Number(repeat[3]);
        // RE2 caps repeat counts at 1000; the count is validated
        // before the missing-argument check ({1001} alone reports
        // the count, {2} alone the missing argument).
        if (min > 1000 || (max !== undefined && (max > 1000 || max < min))) {
          throw new PortError(
            `error parsing regexp: invalid repeat count: \`${repeat[0]}\``,
          );
        }
        quantifier(repeat[0]);
        let text = repeat[0];
        i += repeat[0].length;
        if (pattern[i] === "?") {
          text += "?";
          prevQuantifier = text;
          i++;
        }
        out += text;
      } else {
        out += "\\{";
        i++;
        atom();
      }
      continue;
    }
    if (c === "]" || c === "}") {
      // Literal in RE2; JS u mode rejects both unescaped.
      out += "\\" + c;
      i++;
      atom();
      continue;
    }
    out += c;
    i++;
    atom();
  }
  return { source: out, flags: flags.replace("s", "").replace("m", "") + "u" };
}

function expandReplacement(
  repl: string,
  match: RegExpExecArray,
): string {
  let out = "";
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i];
    if (c !== "$") {
      out += c;
      continue;
    }
    const next = repl[i + 1];
    if (next === "$") {
      out += "$";
      i++;
      continue;
    }
    let name: string | null = null;
    if (next === "{") {
      const close = repl.indexOf("}", i + 2);
      if (close > i + 2) {
        name = repl.slice(i + 2, close);
        i = close;
      }
    } else if (next !== undefined && /[0-9A-Za-z_]/.test(next)) {
      let j = i + 1;
      while (j < repl.length && /[0-9A-Za-z_]/.test(repl[j])) j++;
      name = repl.slice(i + 1, j);
      i = j - 1;
    }
    if (name === null) {
      out += "$";
      continue;
    }
    if (/^[0-9]+$/.test(name)) {
      out += match[Number(name)] ?? "";
    } else {
      out += match.groups?.[name] ?? "";
    }
  }
  return out;
}

export class Regexp {
  private readonly translated: TranslatedPattern;
  private readonly re: RegExp;

  readonly pattern: string;

  constructor(pattern: string) {
    this.pattern = pattern;
    this.translated = translateRe2Pattern(pattern);
    try {
      this.re = new RegExp(this.translated.source, this.translated.flags);
    } catch (err) {
      throw new PortError(
        `error parsing regexp: ${err instanceof Error ? err.message : String(err)}: \`${pattern}\``,
      );
    }
  }

  string(): string {
    return this.pattern;
  }

  matchString(s: string): boolean {
    return this.re.test(s);
  }

  findString(s: string): string {
    return this.re.exec(s)?.[0] ?? "";
  }

  findStringSubmatch(s: string): string[] | null {
    const match = this.re.exec(s);
    if (!match) return null;
    return [...match].map((group) => group ?? "");
  }

  // Go's allMatches iteration, shared by FindAll and ReplaceAll:
  // an empty match abutting the end of the previous match is
  // discarded, and the search then advances one rune (not one
  // UTF-16 code unit: advancing into a surrogate pair makes JS
  // re-report the same empty match forever). n === 0 yields no
  // matches; n < 0 yields all of them.
  private allMatches(s: string, n: number): RegExpExecArray[] {
    if (n === 0) return [];
    const re = new RegExp(this.translated.source, this.translated.flags + "g");
    const out: RegExpExecArray[] = [];
    let pos = 0;
    let prevMatchEnd = -1;
    while (pos <= s.length) {
      re.lastIndex = pos;
      const match = re.exec(s);
      if (!match) break;
      const end = match.index + match[0].length;
      if (match[0] !== "" || end !== prevMatchEnd) {
        out.push(match);
        if (n > 0 && out.length >= n) break;
      }
      prevMatchEnd = end;
      if (match[0] === "") {
        if (end >= s.length) break;
        pos = end + (s.codePointAt(end)! > 0xffff ? 2 : 1);
      } else {
        pos = end;
      }
    }
    return out;
  }

  findAllString(s: string, n: number): string[] {
    return this.allMatches(s, n).map((match) => match[0]);
  }

  replaceAllString(src: string, repl: string): string {
    let out = "";
    let last = 0;
    for (const match of this.allMatches(src, -1)) {
      out += src.slice(last, match.index);
      out += expandReplacement(repl, match);
      last = match.index + match[0].length;
    }
    out += src.slice(last);
    return out;
  }

  // ReplaceAll over bytes: byte-preserving via a Latin-1 view, so
  // invalid UTF-8 survives. The production byte pattern (peer
  // address redaction) is ASCII; a pattern with literal non-ASCII
  // runes would not match byte-wise here (recorded divergence).
  replaceAll(src: Uint8Array, repl: Uint8Array): Uint8Array {
    const toLatin1 = (bytes: Uint8Array): string => {
      let s = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        s += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      return s;
    };
    const replaced = this.replaceAllString(toLatin1(src), toLatin1(repl));
    const out = new Uint8Array(replaced.length);
    for (let i = 0; i < replaced.length; i++) {
      out[i] = LATIN1_BYTE.get(replaced[i]) as number;
    }
    return out;
  }
}

// regexp.Compile.
export function compileRegexp(pattern: string): Regexp {
  return new Regexp(pattern);
}

// regexp.MustCompile: panics in Go; throws PortError here.
export function mustCompileRegexp(pattern: string): Regexp {
  try {
    return new Regexp(pattern);
  } catch (err) {
    if (err instanceof PortError) {
      throw new PortError(
        `regexp: Compile(${quote(pattern)}): ${err.message}`,
      );
    }
    throw err;
  }
}
