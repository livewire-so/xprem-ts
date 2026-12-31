// Port of internal/update/failed_ids.go.

import { byteLength, trimLeft, trimRight, trimSpace } from "../gostd/strings.ts";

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
  let s = value;
  switch (byteLength(s)) {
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
  // Go slices bytes; a multi-byte rune straddling the bound is cut, and
  // the entry it belonged to then fails UUID parsing either way.
  let bounded = raw;
  if (byteLength(bounded) > maxFailedUpdateIdsRaw) {
    bounded = bounded.slice(0, maxFailedUpdateIdsRaw);
    while (byteLength(bounded) > maxFailedUpdateIdsRaw) {
      bounded = bounded.slice(0, -1);
    }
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
