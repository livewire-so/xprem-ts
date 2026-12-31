// Port of internal/update/failed_ids.go.

import {
  byteLength,
  stringFromUtf8,
  trimLeft,
  trimRight,
  trimSpace,
  utf8Bytes,
} from "../gostd/strings.ts";

// maxFailedUpdateIDs matches the cap expo-updates applies on its side
// (SELECT ... WHERE failed_launch_count > 0 ORDER BY commit_time DESC LIMIT 5).
export const maxFailedUpdateIds = 5;

// maxFailedUpdateIDsRaw bounds the header itself, not just the entries kept.
export const maxFailedUpdateIdsRaw = 512;

// parseUuid is google/uuid.Parse, returning the canonical lowercase
// spelling or null. The accepted forms are exactly Go's: 36-char
// hyphenated, urn:uuid: prefixed (case-insensitive prefix), 38-char
// with the first character stripped and the last ignored (the braced
// form, as Go implements it), and 32-char raw hex. Hex is
// case-insensitive; hyphen positions are checked, nothing else.
export function parseUuid(value: string): string | null {
  // google/uuid.Parse measures and slices BYTES. Every accepted
  // form is pure ASCII, so any non-ASCII byte rejects outright --
  // slicing the JS string by characters instead would let a
  // multi-byte first character satisfy the 38-byte braced form
  // ("é" + canonical UUID is 38 bytes) that Go rejects.
  let bytes: number;
  try {
    bytes = byteLength(value);
  } catch {
    return null;
  }
  if (bytes !== value.length) {
    return null;
  }
  let s = value;
  switch (bytes) {
    case 36:
      break;
    case 36 + 9:
      if (s.slice(0, 9).toLowerCase() !== "urn:uuid:") {
        return null;
      }
      s = s.slice(9);
      break;
    case 36 + 2:
      s = s.slice(1);
      break;
    case 32: {
      if (!/^[0-9a-fA-F]{32}$/.test(s)) {
        return null;
      }
      const hex = s.toLowerCase();
      return (
        `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
        `${hex.slice(16, 20)}-${hex.slice(20)}`
      );
    }
    default:
      return null;
  }
  if (s[8] !== "-" || s[13] !== "-" || s[18] !== "-" || s[23] !== "-") {
    return null;
  }
  const hex = s.slice(0, 36).replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    return null;
  }
  return s.slice(0, 36).toLowerCase();
}

// ParseFailedUpdateIDs reads the Expo-Recent-Failed-Update-IDs header, a
// quoted-UUID list (RFC 8941 style). Invalid entries are dropped and the
// result is deduplicated and capped. A nil result stays null.
export function parseFailedUpdateIds(raw: string): string[] | null {
  if (raw === "") {
    return null;
  }
  // Bound the input before splitting it: the cap below stops at five VALID
  // entries, so a header of nothing but invalid ones is walked in full, and Go
  // accepts request headers up to 1 MiB. Five quoted UUIDs fit in ~200 bytes.
  // Go slices raw[:512] BYTES: a multi-byte rune straddling the
  // bound is cut mid-rune, and the entry it belonged to then fails
  // UUID parsing. Truncating by characters (or trimming characters
  // until the byte count fits) would keep entries Go never reaches
  // when multi-byte filler precedes them, so the bound is applied
  // to the encoded bytes and decoded Go-style (invalid bytes become
  // U+FFFD, which no UUID form accepts).
  let bounded: string;
  try {
    const encoded = utf8Bytes(raw);
    bounded =
      encoded.length > maxFailedUpdateIdsRaw
        ? stringFromUtf8(encoded.subarray(0, maxFailedUpdateIdsRaw))
        : raw;
  } catch {
    // A lone surrogate cannot be a Go header byte string; drop the
    // header rather than throw on a client-supplied value.
    return null;
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of bounded.split(",")) {
    const trimmed = trimRight(trimLeft(trimSpace(part), '"'), '"');
    const id = parseUuid(trimmed);
    if (id === null) {
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
    if (ids.length === maxFailedUpdateIds) {
      break;
    }
  }
  if (ids.length === 0) {
    return null;
  }
  return ids;
}
