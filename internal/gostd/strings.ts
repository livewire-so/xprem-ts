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

// strings.EqualFold: Unicode simple case folding equality, not
// locale lowercasing. Go folds through unicode.SimpleFold cycles, so
// 'K' = 'k' = U+212A (Kelvin), 's' = 'S' = U+017F (long s), and
// Sigma has a three-rune cycle. JS toLowerCase alone misses the
// Kelvin/long-s folds (and encoding/json's field fallback is
// EqualFold, so the miss is observable there). The fold key below
// canonicalizes each rune to the smallest code point in its fold
// orbit as approximated by lower/upper mappings plus the recorded
// special orbits; full SimpleFold table parity is a stage-5 gate
// (stage4-freeze.md section 16).
const FOLD_SPECIALS = new Map<number, number>([
  [0x212a, 0x6b], // Kelvin sign folds with K/k
  [0x017f, 0x73], // long s folds with S/s
  [0x03c2, 0x03c3], // final sigma folds with Sigma/sigma
]);

function foldKey(ch: string): string {
  const cp = ch.codePointAt(0) as number;
  const special = FOLD_SPECIALS.get(cp);
  if (special !== undefined) return String.fromCodePoint(special);
  const lower = ch.toLowerCase();
  // Multi-rune lower mappings (e.g. U+0130) are not simple folds;
  // Go compares rune-by-rune, so such a rune folds only with itself.
  if ([...lower].length !== 1) return ch;
  const lowerCp = lower.codePointAt(0) as number;
  return String.fromCodePoint(FOLD_SPECIALS.get(lowerCp) ?? lowerCp);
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
