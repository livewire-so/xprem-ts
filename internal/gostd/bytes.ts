// Go bytes package subset (PORTING.md sections 3 and 5). Trims share
// storage with the input. Case conversion reads each malformed byte
// as U+FFFD and writes the replacement character back, expanding
// one invalid byte to its three-byte encoding, as Go does.

import { PortError } from "../types/errors.ts";
import { assertNoLoneSurrogates, equalFold, stringFromUtf8, utf8Bytes } from "./strings.ts";
import { isSpace } from "./unicode.ts";

export function bytesCompare(a: Uint8Array | null, b: Uint8Array | null): number {
  const na = a?.length ?? 0;
  const nb = b?.length ?? 0;
  if (a && b) {
    for (let i = 0; i < Math.min(na, nb); i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
  }
  return na === nb ? 0 : na < nb ? -1 : 1;
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return (a?.length ?? 0) === (b?.length ?? 0) && bytesCompare(a, b) === 0;
}

// Complete the orbits missing from strings.equalFold. These variants
// share a single uppercase rune, except for the three explicit folds.
function foldVariants(s: string): string {
  return s.replace(
    /[\u00b5\u0345\u03d0\u03d1\u03d5\u03d6\u03f0\u03f1\u03f5\u1c80-\u1c88\u1e9b\u1fbe\u1fd3\u1fe3\ufb05]/gu,
    (ch) => {
      if (ch === "\u1fd3") return "\u0390";
      if (ch === "\u1fe3") return "\u03b0";
      if (ch === "\ufb05") return "\ufb06";
      return ch.toUpperCase();
    },
  );
}

export function bytesEqualFold(a: Uint8Array, b: Uint8Array): boolean {
  return equalFold(foldVariants(stringFromUtf8(a)), foldVariants(stringFromUtf8(b)));
}

function matchesAt(s: Uint8Array, sep: Uint8Array, start: number): boolean {
  if (start < 0 || start + sep.length > s.length) return false;
  for (let i = sep.length - 1; i >= 0; i--) {
    if (s[start + i] !== sep[i]) return false;
  }
  return true;
}

function indexFrom(s: Uint8Array, sep: Uint8Array, start: number): number {
  if (sep.length === 0) return start;
  let i = s.indexOf(sep[0], start);
  while (i >= 0 && i <= s.length - sep.length) {
    if (matchesAt(s, sep, i)) return i;
    i = s.indexOf(sep[0], i + 1);
  }
  return -1;
}

export function bytesIndex(s: Uint8Array, sep: Uint8Array): number {
  return indexFrom(s, sep, 0);
}

export function bytesLastIndex(s: Uint8Array, sep: Uint8Array): number {
  if (sep.length === 0) return s.length;
  if (sep.length > s.length) return -1;
  let i = s.lastIndexOf(sep[0], s.length - sep.length);
  while (i >= 0) {
    if (matchesAt(s, sep, i)) return i;
    if (i === 0) break;
    i = s.lastIndexOf(sep[0], i - 1);
  }
  return -1;
}

export function bytesIndexByte(s: Uint8Array, c: number): number {
  return s.indexOf(c);
}

export function bytesContains(s: Uint8Array, sep: Uint8Array): boolean {
  return bytesIndex(s, sep) >= 0;
}

// Decode just the candidate sequence. A malformed sequence produces
// multiple runes in stringFromUtf8, so only consume the first byte.
function decodeRune(s: Uint8Array, i: number): [number, number] {
  const first = s[i];
  if (first < 0x80) return [first, 1];
  if (first < 0xc2 || first > 0xf4) return [0xfffd, 1];
  const size = first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
  if (i + size > s.length) return [0xfffd, 1];
  const decoded = stringFromUtf8(s.subarray(i, i + size));
  const cp = decoded.codePointAt(0) as number;
  return decoded.length === (cp > 0xffff ? 2 : 1) ? [cp, size] : [0xfffd, 1];
}

export function bytesCount(s: Uint8Array, sep: Uint8Array): number {
  let count = 0;
  if (sep.length === 0) {
    for (let i = 0; i < s.length; i += decodeRune(s, i)[1]) count++;
    return count + 1;
  }
  let start = 0;
  for (;;) {
    const i = indexFrom(s, sep, start);
    if (i < 0) return count;
    count++;
    start = i + sep.length;
  }
}

export function bytesHasPrefix(s: Uint8Array, prefix: Uint8Array): boolean {
  return matchesAt(s, prefix, 0);
}

export function bytesHasSuffix(s: Uint8Array, suffix: Uint8Array): boolean {
  return matchesAt(s, suffix, s.length - suffix.length);
}

function trimRunes(
  s: Uint8Array,
  cut: (cp: number) => boolean,
  side: "left" | "right" | "both",
): Uint8Array {
  let start = 0;
  let end = s.length;
  while (side !== "right" && start < end) {
    const [cp, size] = decodeRune(s, start);
    if (!cut(cp)) break;
    start += size;
  }
  while (side !== "left" && end > start) {
    let i = end - 1;
    while (i > start && end - i < 4 && (s[i] & 0xc0) === 0x80) i--;
    const [cp, size] = decodeRune(s, i);
    if (i + size === end) {
      if (!cut(cp)) break;
      end = i;
    } else {
      // Stray continuation byte after a valid rune or truncated sequence.
      if (!cut(0xfffd)) break;
      end--;
    }
  }
  return s.subarray(start, end);
}

function cutsetPredicate(cutset: string): (cp: number) => boolean {
  assertNoLoneSurrogates(cutset);
  const runes = new Set(cutset);
  return (cp) => runes.has(String.fromCodePoint(cp));
}

export function bytesTrimSpace(s: Uint8Array): Uint8Array {
  return trimRunes(s, isSpace, "both");
}

export function bytesTrim(s: Uint8Array, cutset: string): Uint8Array {
  return trimRunes(s, cutsetPredicate(cutset), "both");
}

export function bytesTrimLeft(s: Uint8Array, cutset: string): Uint8Array {
  return trimRunes(s, cutsetPredicate(cutset), "left");
}

export function bytesTrimRight(s: Uint8Array, cutset: string): Uint8Array {
  return trimRunes(s, cutsetPredicate(cutset), "right");
}

export function bytesTrimPrefix(s: Uint8Array, prefix: Uint8Array): Uint8Array {
  return s.subarray(bytesHasPrefix(s, prefix) ? prefix.length : 0);
}

export function bytesTrimSuffix(s: Uint8Array, suffix: Uint8Array): Uint8Array {
  return s.subarray(0, bytesHasSuffix(s, suffix) ? s.length - suffix.length : s.length);
}

export function bytesRepeat(s: Uint8Array, count: number): Uint8Array {
  if (count < 0) throw new PortError("bytes: negative Repeat count");
  if (count === 0 || s.length === 0) return new Uint8Array(0);
  if (!Number.isInteger(count) || count > 2 ** 31 / s.length) {
    throw new PortError("bytes: Repeat count causes overflow");
  }
  const out = new Uint8Array(s.length * count);
  out.set(s);
  for (let i = s.length; i < out.length; i *= 2) out.copyWithin(i, 0, i);
  return out;
}

export function bytesJoin(parts: Uint8Array[], sep: Uint8Array): Uint8Array {
  let size = Math.max(0, parts.length - 1) * sep.length;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      out.set(sep, offset);
      offset += sep.length;
    }
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

export function bytesReplace(
  s: Uint8Array,
  old: Uint8Array,
  newBytes: Uint8Array,
  n: number,
): Uint8Array {
  if (n === 0) return new Uint8Array(s);
  const matches = bytesCount(s, old);
  const count = n < 0 ? matches : Math.min(n, matches);
  const out = new Uint8Array(s.length + count * (newBytes.length - old.length));
  let start = 0;
  let offset = 0;
  for (let i = 0; i < count; i++) {
    let end = start;
    if (old.length !== 0) end = indexFrom(s, old, start);
    else if (i > 0) end += decodeRune(s, start)[1];
    out.set(s.subarray(start, end), offset);
    offset += end - start;
    out.set(newBytes, offset);
    offset += newBytes.length;
    start = end + old.length;
  }
  out.set(s.subarray(start), offset);
  return out;
}

function simpleCase(cp: number, upper: boolean): string {
  // Unicode simple mappings that differ from JS expansions.
  if (!upper && cp === 0x0130) return "i";
  if (upper) {
    if (cp >= 0x1f80 && cp <= 0x1fa7 && (cp & 8) === 0) return String.fromCodePoint(cp + 8);
    if (cp === 0x1fb3 || cp === 0x1fc3 || cp === 0x1ff3) return String.fromCodePoint(cp + 9);
  }
  const ch = String.fromCodePoint(cp);
  const mapped = upper ? ch.toUpperCase() : ch.toLowerCase();
  return [...mapped].length === 1 ? mapped : ch;
}

function mapCase(s: Uint8Array, upper: boolean): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length;) {
    const [cp, size] = decodeRune(s, i);
    if (cp < 0x80) {
      const first = upper ? 0x61 : 0x41;
      out.push(cp >= first && cp < first + 26 ? cp ^ 0x20 : cp);
    } else if (size === 1) {
      // Invalid byte: decoded as U+FFFD, which case-maps to
      // itself and re-encodes as three bytes.
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(...utf8Bytes(simpleCase(cp, upper)));
    }
    i += size;
  }
  return Uint8Array.from(out);
}

export function bytesToUpper(s: Uint8Array): Uint8Array {
  return mapCase(s, true);
}

export function bytesToLower(s: Uint8Array): Uint8Array {
  return mapCase(s, false);
}
