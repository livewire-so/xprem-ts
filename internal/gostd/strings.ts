// strings package subset plus the byte/rune boundary rules of
// PORTING.md section 3: Go string length and slicing are byte
// operations, ranging is over runes, and a lone surrogate is rejected
// with TypeError before TextEncoder can substitute U+FFFD on an
// encoding/hashing/signing path. The one place substitution is kept is
// where Go itself substitutes (JSON marshal, see encoding_json.ts).

import { isSpace } from "./unicode.ts";

const textEncoder = new TextEncoder();

// Throws TypeError if s contains an unpaired surrogate. Astral pairs
// are valid and pass. Every gostd entry point that UTF-8-encodes a
// string runs this first (PORTING.md section 3).
export function assertNoLoneSurrogates(s: string): void {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new TypeError(
          `lone surrogate U+${code.toString(16).toUpperCase()} at index ${i}: not encodable as UTF-8`,
        );
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError(
        `lone surrogate U+${code.toString(16).toUpperCase()} at index ${i}: not encodable as UTF-8`,
      );
    }
  }
}

// len(s) in Go: the UTF-8 byte count, not the UTF-16 code-unit count.
export function byteLength(s: string): number {
  assertNoLoneSurrogates(s);
  return textEncoder.encode(s).length;
}

// []byte(s) in Go.
export function utf8Bytes(s: string): Uint8Array {
  assertNoLoneSurrogates(s);
  return textEncoder.encode(s);
}

// string(bytes) read the way Go ranges over it: each invalid UTF-8 byte
// yields one U+FFFD and advances one byte (utf8.DecodeRune semantics).
// TextDecoder instead collapses some invalid sequences into a single
// U+FFFD, so the decode is done explicitly. Overlong forms, surrogate
// halves, and values above U+10FFFF are invalid, as in Go.
export function stringFromUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i++;
      continue;
    }
    let size = 0;
    let codePoint = 0;
    let min = 0;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      size = 2; codePoint = b0 & 0x1f; min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      size = 3; codePoint = b0 & 0x0f; min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      size = 4; codePoint = b0 & 0x07; min = 0x10000;
    }
    if (size === 0 || i + size > bytes.length) {
      out += "�";
      i++;
      continue;
    }
    let valid = true;
    for (let j = 1; j < size; j++) {
      const b = bytes[i + j];
      if (b < 0x80 || b > 0xbf) {
        valid = false;
        break;
      }
      codePoint = (codePoint << 6) | (b & 0x3f);
    }
    if (
      !valid ||
      codePoint < min ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      out += "�";
      i++;
      continue;
    }
    out += String.fromCodePoint(codePoint);
    i += size;
  }
  return out;
}

// strings.Compare: bytewise lexicographic order over UTF-8. JS < on
// strings is UTF-16 code-unit order, which disagrees for astral
// characters against BMP characters at or above U+E000.
export function stringCompare(a: string, b: string): number {
  const ba = utf8Bytes(a);
  const bb = utf8Bytes(b);
  const n = Math.min(ba.length, bb.length);
  for (let i = 0; i < n; i++) {
    if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1;
  }
  if (ba.length === bb.length) return 0;
  return ba.length < bb.length ? -1 : 1;
}

// strings.TrimSpace: trims unicode.IsSpace runes from both ends.
export function trimSpace(s: string): string {
  const chars = [...s];
  let start = 0;
  let end = chars.length;
  while (start < end && isSpace(chars[start].codePointAt(0) as number)) {
    start++;
  }
  while (end > start && isSpace(chars[end - 1].codePointAt(0) as number)) {
    end--;
  }
  return chars.slice(start, end).join("");
}

export function trimPrefix(s: string, prefix: string): string {
  return prefix !== "" && s.startsWith(prefix) ? s.slice(prefix.length) : s;
}

export function trimSuffix(s: string, suffix: string): string {
  return suffix !== "" && s.endsWith(suffix) ? s.slice(0, -suffix.length) : s;
}

// strings.TrimLeft / TrimRight: cutset is a set of runes, not a prefix.
export function trimLeft(s: string, cutset: string): string {
  const cut = new Set([...cutset]);
  const chars = [...s];
  let start = 0;
  while (start < chars.length && cut.has(chars[start])) {
    start++;
  }
  return chars.slice(start).join("");
}

export function trimRight(s: string, cutset: string): string {
  const cut = new Set([...cutset]);
  const chars = [...s];
  let end = chars.length;
  while (end > 0 && cut.has(chars[end - 1])) {
    end--;
  }
  return chars.slice(0, end).join("");
}

// strings.Fields: splits around runs of unicode.IsSpace, dropping
// empty fields. An all-space (or empty) string yields no fields; Go
// returns an empty non-nil slice there.
export function fields(s: string): string[] {
  const fields: string[] = [];
  let current = "";
  for (const ch of s) {
    if (isSpace(ch.codePointAt(0) as number)) {
      if (current !== "") {
        fields.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current !== "") fields.push(current);
  return fields;
}

// strings.Split: splits after each occurrence of sep. An empty sep
// splits after each rune (Go: each UTF-8 sequence); splitting the
// empty string by an empty sep yields no elements, by a non-empty
// sep one empty element.
export function split(s: string, sep: string): string[] {
  if (sep === "") return [...s];
  const parts: string[] = [];
  let rest = s;
  for (;;) {
    const at = rest.indexOf(sep);
    if (at < 0) {
      parts.push(rest);
      return parts;
    }
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + sep.length);
  }
}

// Case mapping and folding follow Go's unicode simple mappings
// (unicode.ToLower/ToUpper/SimpleFold), not JS full mappings: no
// expansions (ß stays ß under toUpper, ﬀ stays ﬀ), no context
// (Σ lowers to σ even word-finally, never ς). The platform
// single-rune mapping reproduces Go's for almost every rune; the
// overrides below are the exhaustive difference between Go 1.26's
// tables and the platform (Node 24, Unicode 17) mappings over all
// code points, derived by running Go's unicode package against the
// JS mappings. Identity ranges pin runes newer Unicode case-maps
// but Go's table does not (e.g. U+1C89, Georgian Extended
// U+10D50..U+10D65): Go leaves them unchanged, so must we.
// Regenerate when Go's Unicode version moves.
const FOLD_OVERRIDES = new Map<number, number>([
  [0x399, 0x345], [0x39c, 0xb5], [0x3b9, 0x345], [0x3bc, 0xb5],
  [0x3d0, 0x3b2], [0x3d1, 0x3b8], [0x3d5, 0x3c6], [0x3d6, 0x3c0],
  [0x3f0, 0x3ba], [0x3f1, 0x3c1], [0x3f5, 0x3b5], [0x1c80, 0x432],
  [0x1c81, 0x434], [0x1c82, 0x43e], [0x1c83, 0x441], [0x1c84, 0x442],
  [0x1c85, 0x442], [0x1c86, 0x44a], [0x1c87, 0x463], [0x1e9b, 0x1e61],
  [0x1fbe, 0x345], [0xa64a, 0x1c88], [0xa64b, 0x1c88],
]);
const LOWER_OVERRIDES = new Map<number, number>([[0x130, 0x69]]);
const UPPER_OVERRIDES = new Map<number, number>([
  [0x1fb3, 0x1fbc], [0x1fc3, 0x1fcc], [0x1ff3, 0x1ffc],
]);
// Greek with ypogegrammeni: JS uppercases to two runes, Go's simple
// mapping is the single prosgegrammeni capital eight above.
const UPPER_RANGES: Array<[number, number]> = [
  [0x1f80, 0x1f87], [0x1f90, 0x1f97], [0x1fa0, 0x1fa7],
];
const LOWER_IDENTITY: Array<[number, number]> = [
  [0x1c89, 0x1c89], [0xa7cb, 0xa7cc], [0xa7ce, 0xa7ce],
  [0xa7d2, 0xa7d2], [0xa7d4, 0xa7d4], [0xa7da, 0xa7da],
  [0xa7dc, 0xa7dc], [0x10d50, 0x10d65], [0x16ea0, 0x16eb8],
];
const UPPER_IDENTITY: Array<[number, number]> = [
  [0x19b, 0x19b], [0x264, 0x264], [0x1c8a, 0x1c8a],
  [0xa7cd, 0xa7cd], [0xa7cf, 0xa7cf], [0xa7d3, 0xa7d3],
  [0xa7d5, 0xa7d5], [0xa7db, 0xa7db], [0x10d70, 0x10d85],
  [0x16ebb, 0x16ed3],
];

function inRanges(ranges: Array<[number, number]>, cp: number): boolean {
  return ranges.some(([lo, hi]) => cp >= lo && cp <= hi);
}

// One rune through a simple case mapping: override first, then the
// platform mapping when it is a single rune, else the rune itself
// (a multi-rune platform result is a full mapping Go does not do).
function mapRune(
  ch: string,
  upper: boolean,
): string {
  const cp = ch.codePointAt(0) as number;
  const override = (upper ? UPPER_OVERRIDES : LOWER_OVERRIDES).get(cp);
  if (override !== undefined) return String.fromCodePoint(override);
  if (upper && inRanges(UPPER_RANGES, cp)) {
    return String.fromCodePoint(cp + 8);
  }
  if (inRanges(upper ? UPPER_IDENTITY : LOWER_IDENTITY, cp)) return ch;
  const mapped = upper ? ch.toUpperCase() : ch.toLowerCase();
  return [...mapped].length === 1 ? mapped : ch;
}

// strings.ToLower: per-rune unicode.ToLower. İ (U+0130) lowers to
// plain i in Go; ß and ﬀ are unchanged by toUpper.
export function toLower(s: string): string {
  return [...s].map((ch) => mapRune(ch, false)).join("");
}

// strings.ToUpper: per-rune unicode.ToUpper.
export function toUpper(s: string): string {
  return [...s].map((ch) => mapRune(ch, true)).join("");
}

// strings.EqualFold: Unicode simple case folding equality, not
// locale lowercasing. Go folds through unicode.SimpleFold cycles, so
// 'K' = 'k' = U+212A (Kelvin), 's' = 'S' = U+017F (long s), Sigma has
// a three-rune cycle, and the micro sign folds with Mu. The fold key
// canonicalizes each rune through the override table above plus the
// special orbits and single-rune lowercasing; with the overrides
// this matches Go's SimpleFold orbits for every code point
// (verified exhaustively against Go 1.26, including no false
// positives from newer-Unicode platform mappings). Go compares rune
// by rune, so different rune counts are unequal. (encoding/json's
// field fallback is EqualFold, so parity is observable there.)
const FOLD_SPECIALS = new Map<number, number>([
  [0x212a, 0x6b], // Kelvin sign folds with K/k
  [0x017f, 0x73], // long s folds with S/s
  [0x03c2, 0x03c3], // final sigma folds with Sigma/sigma
]);

function foldKey(ch: string): number {
  const cp = ch.codePointAt(0) as number;
  const override = FOLD_OVERRIDES.get(cp);
  if (override !== undefined) return override;
  if (inRanges(LOWER_IDENTITY, cp)) return cp;
  const special = FOLD_SPECIALS.get(cp);
  if (special !== undefined) return special;
  const lower = ch.toLowerCase();
  // Multi-rune lower mappings (e.g. U+0130) are not simple folds;
  // such a rune folds only with itself.
  if ([...lower].length !== 1) return cp;
  const lowerCp = lower.codePointAt(0) as number;
  return FOLD_SPECIALS.get(lowerCp) ?? lowerCp;
}

export function equalFold(a: string, b: string): boolean {
  const aChars = [...a];
  const bChars = [...b];
  if (aChars.length !== bChars.length) return false;
  for (let i = 0; i < aChars.length; i++) {
    if (aChars[i] !== bChars[i] && foldKey(aChars[i]) !== foldKey(bChars[i])) {
      return false;
    }
  }
  return true;
}
