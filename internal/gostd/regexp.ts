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
//   classes so the JS `u` flag (needed for rune-wise `.` and
//   negated classes) plus `i` cannot admit U+212A/U+017F via \w.
// - RE2 \s is [\t\n\f\r ]; JS \s also matches \v and Unicode
//   spaces, so \s becomes the explicit RE2 set.
// - RE2 `.` excludes only \n; JS `.` also excludes \r/U+2028/
//   U+2029, so `.` becomes [^\n] (or [\s\S] under (?s)).
// - Replacement strings use Go Expand rules ($1, ${name}, $$),
//   not JS replace patterns.

import { PortError } from "../types/errors.ts";
import { quote } from "./strconv.ts";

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
  let out = "";
  let inClass = false;
  let classFirst = false;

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
          out += inClass ? "0-9" : "[0-9]";
          break;
        case "D":
          if (inClass) throw unsupported(pattern, "\\D in character class");
          out += "[^0-9]";
          break;
        case "w":
          // Under i+u, JS case-folds the A-Z range closure and
          // would admit U+212A/U+017F; RE2 \w never does.
          if (inClass && flags.includes("i")) {
            throw unsupported(pattern, "\\w in character class under (?i)");
          }
          out += inClass
            ? "0-9A-Za-z_"
            : flags.includes("i")
              ? "(?![\\u212a\\u017f])[0-9A-Za-z_]"
              : "[0-9A-Za-z_]";
          break;
        case "W":
          if (inClass) throw unsupported(pattern, "\\W in character class");
          out += flags.includes("i")
            ? "(?:[\\u212a\\u017f]|[^0-9A-Za-z_])"
            : "[^0-9A-Za-z_]";
          break;
        case "s":
          out += inClass ? "\\t\\n\\f\\r " : "[\\t\\n\\f\\r ]";
          break;
        case "S":
          if (inClass) throw unsupported(pattern, "\\S in character class");
          out += "[^\\t\\n\\f\\r ]";
          break;
        case "b":
          out += "\\b";
          break;
        case "B":
          if (inClass) throw unsupported(pattern, "\\B in character class");
          out += "\\B";
          break;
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
          if (inClass) {
            out += "\\]\\\\^-".includes(next) ? "\\" + next : next;
          } else {
            out += "^$\\.*+?()[]{}|/".includes(next) ? "\\" + next : next;
          }
      }
      classFirst = false;
      continue;
    }
    if (inClass) {
      if (c === "[" && pattern[i + 1] === ":") {
        const close = pattern.indexOf(":]", i + 2);
        if (close >= 0) {
          const name = pattern.slice(i + 2, close);
          if (name.startsWith("^")) {
            throw unsupported(pattern, `[:${name}:]`);
          }
          const translated = POSIX_CLASSES[name];
          if (translated === undefined) {
            throw unsupported(pattern, `[:${name}:]`);
          }
          out += translated;
          i = close + 2;
          classFirst = false;
          continue;
        }
      }
      if (c === "]" && !classFirst) {
        inClass = false;
        out += c;
        i++;
        continue;
      }
      if (c === "]" && classFirst) {
        out += "\\]";
        i++;
        classFirst = false;
        continue;
      }
      out += c;
      i++;
      if (!(c === "^" && classFirst)) classFirst = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      classFirst = true;
      out += c;
      i++;
      continue;
    }
    if (c === "(" && pattern[i + 1] === "?") {
      const rest = pattern.slice(i);
      if (rest.startsWith("(?:")) {
        out += "(?:";
        i += 3;
        continue;
      }
      const named = /^\(\?P?<([A-Za-z0-9_]+)>/.exec(rest);
      if (named) {
        out += `(?<${named[1]}>`;
        i += named[0].length;
        continue;
      }
      throw unsupported(pattern, rest.slice(0, 4));
    }
    if (c === ".") {
      out += dotAll ? "[\\s\\S]" : "[^\\n]";
      i++;
      continue;
    }
    if (c === "{") {
      const repeat = /^\{([0-9]+)(,([0-9]*))?\}/.exec(pattern.slice(i));
      if (repeat) {
        const min = Number(repeat[1]);
        const max = repeat[3] === undefined || repeat[3] === ""
          ? undefined
          : Number(repeat[3]);
        if (max !== undefined && max < min) {
          throw new PortError(
            `error parsing regexp: invalid repeat count: \`${repeat[0]}\``,
          );
        }
        out += repeat[0];
        i += repeat[0].length;
      } else {
        out += "\\{";
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  if (inClass) {
    throw new PortError(
      `error parsing regexp: missing closing ]: \`${pattern}\``,
    );
  }
  return { source: out, flags: flags.replace("s", "") + "u" };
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

  findAllString(s: string, n: number): string[] {
    const re = new RegExp(
      this.translated.source,
      this.translated.flags + "g",
    );
    const out: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = re.exec(s)) !== null) {
      out.push(match[0]);
      if (n >= 0 && out.length >= n) break;
      if (match[0] === "") re.lastIndex++;
    }
    return out;
  }

  replaceAllString(src: string, repl: string): string {
    const re = new RegExp(
      this.translated.source,
      this.translated.flags + "g",
    );
    let out = "";
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(src)) !== null) {
      out += src.slice(last, match.index);
      out += expandReplacement(repl, match);
      last = match.index + match[0].length;
      if (match[0] === "") {
        // Go advances one rune past an empty match, copying it.
        if (last < src.length) {
          const width = src.codePointAt(last)! > 0xffff ? 2 : 1;
          out += src.slice(last, last + width);
          last += width;
          re.lastIndex = last;
        } else {
          break;
        }
      }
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
      out[i] = replaced.charCodeAt(i) & 0xff;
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
