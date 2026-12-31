// Port of internal/services/header_dictionary.go.

import { byteLength, stringCompare, utf8Bytes } from "../gostd/strings.ts";

// maxHeaderDictionaryValue bounds one member.
export const maxHeaderDictionaryValue = 512;

// HeaderDictionary accumulates the members of an RFC 8941 dictionary
// header. Setting a key that is already present replaces it. Held by
// the caller across a whole response so several features can
// contribute members to one header.
export class HeaderDictionary {
  membersInternal: Map<string, string> = new Map();

  // set stores a member, dropping one whose value is over the bound
  // rather than cutting it. A structured value is not a string that
  // can be shortened: cutting lands mid-token or mid-escape and
  // produces something that parses but means something else. Callers
  // assemble a value that fits; this is the backstop.
  set(key: string, value: string): void {
    if (key === "" || value === "" || byteLength(value) > maxHeaderDictionaryValue) {
      return;
    }
    // An RFC 8941 string carries 0x20-0x7E and nothing else.
    if (!isStructuredStringSafe(value)) {
      return;
    }
    this.membersInternal.set(key, value);
  }

  // encode renders the dictionary with keys sorted, so the same state
  // always produces the same bytes. Empty when there is nothing to
  // carry.
  encode(): string {
    if (this.membersInternal.size === 0) {
      return "";
    }
    const keys = [...this.membersInternal.keys()].sort(stringCompare);
    const parts = keys.map(
      (key) =>
        key + '="' + escapeStructuredString(this.membersInternal.get(key) as string) + '"',
    );
    return parts.join(", ");
  }
}

export function newHeaderDictionary(): HeaderDictionary {
  return new HeaderDictionary();
}

export function isStructuredStringSafe(value: string): boolean {
  const bytes = utf8Bytes(value);
  for (const byte of bytes) {
    if (byte < 0x20 || byte > 0x7e) {
      return false;
    }
  }
  return true;
}

// escapeStructuredString escapes the two characters an RFC 8941 string
// cannot carry raw. Callers pass branch names, which validation.name
// does not screen for quotes.
export function escapeStructuredString(value: string): string {
  if (!value.includes('"') && !value.includes("\\")) {
    return value;
  }
  let escaped = "";
  for (const rune of value) {
    if (rune === '"' || rune === "\\") {
      escaped += "\\";
    }
    escaped += rune;
  }
  return escaped;
}
