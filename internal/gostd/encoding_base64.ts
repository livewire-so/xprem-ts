// encoding/base64 subset. The raw URL encoding (URL alphabet, no
// padding) is what tokens carry; the standard encoding with padding is
// what encoding/json emits for []byte. The two are not interchangeable
// (PORTING.md section 3), so both are named explicitly. Inputs are
// bytes; a string convenience would hide the UTF-8 boundary.

import { PortError } from "../types/errors.ts";
import { utf8Bytes } from "./strings.ts";

const STD_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encode(bytes: Uint8Array, alphabet: string, padded: boolean): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) out += alphabet[((b1 & 0x0f) << 2) | (b2 >> 6)];
    else if (padded) out += "=";
    if (has2) out += alphabet[b2 & 0x3f];
    else if (padded) out += "=";
  }
  return out;
}

function decode(
  s: string,
  alphabet: string,
  padded: boolean,
  strict = false,
): Uint8Array {
  const values = new Map([...alphabet].map((c, i) => [c, i]));
  // Go reports the input byte offset in CorruptInputError; iterate the
  // UTF-8 bytes so a non-ASCII character reports its first byte offset.
  // (A lone surrogate is rejected by utf8Bytes before this point.)
  const input = utf8Bytes(s);
  const bytes: number[] = [];
  let acc = 0;
  let accBits = 0;
  let quantum = 0; // data characters in the current 4-char group
  let lastDataOffset = -1;
  let padding = 0;
  let finished = false; // a padded final group has closed the input
  let groupData: Array<{ value: number; offset: number }> = [];
  for (let i = 0; i < input.length; i++) {
    const ch = String.fromCharCode(input[i]);
    if (ch === "\r" || ch === "\n") continue;
    if (finished) {
      // Data after the closing padding group: Go rejects it at the
      // first extra byte ("QQ==QQ==" is not two messages).
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    if (ch === "=") {
      if (!padded) {
        throw new PortError(`illegal base64 data at input byte ${i}`);
      }
      padding++;
      quantum++;
      if (quantum > 4 || padding > 2) {
        throw new PortError(`illegal base64 data at input byte ${i}`);
      }
      if (quantum === 4) {
        if (strict) assertStrictTrailingBits(groupData, padding);
        quantum = 0;
        padding = 0;
        groupData = [];
        finished = true;
      }
      continue;
    }
    if (padding > 0) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    const value = values.get(ch);
    if (value === undefined) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    lastDataOffset = i;
    groupData.push({ value, offset: i });
    acc = (acc << 6) | value;
    accBits += 6;
    quantum++;
    if (quantum === 4) {
      quantum = 0;
      groupData = [];
    }
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  if (padded) {
    // A final group must be complete: 2 data + "==", 3 data + "=", or
    // 4 data. quantum counts data+padding of the unfinished group.
    if (quantum !== 0) {
      throw new PortError(
        `illegal base64 data at input byte ${Math.max(lastDataOffset, 0)}`,
      );
    }
  } else if (strict && (quantum === 2 || quantum === 3)) {
    assertStrictTrailingBits(groupData, 4 - quantum);
  }
  if (!padded && quantum === 1) {
    // A single dangling character carries 6 bits, never a whole byte.
    throw new PortError(
      `illegal base64 data at input byte ${Math.max(lastDataOffset, 0)}`,
    );
  }
  return new Uint8Array(bytes);
}

// Go Strict() decoding rejects non-zero trailing bits in the final
// group ("QR==" where the low 4 bits of R are padding bits). The
// error offset is the character carrying the bad bits.
function assertStrictTrailingBits(
  groupData: Array<{ value: number; offset: number }>,
  padding: number,
): void {
  if (padding === 2 && groupData.length === 2) {
    if ((groupData[1].value & 0x0f) !== 0) {
      throw new PortError(
        `illegal base64 data at input byte ${groupData[1].offset}`,
      );
    }
  } else if (padding === 1 && groupData.length === 3) {
    if ((groupData[2].value & 0x03) !== 0) {
      throw new PortError(
        `illegal base64 data at input byte ${groupData[2].offset}`,
      );
    }
  }
}

// base64.RawURLEncoding.EncodeToString.
export function base64RawUrlEncode(bytes: Uint8Array): string {
  return encode(bytes, URL_ALPHABET, false);
}

// base64.RawURLEncoding.DecodeString: padding is rejected, \r and \n
// are ignored, errors carry the input byte offset.
export function base64RawUrlDecode(s: string): Uint8Array {
  return decode(s, URL_ALPHABET, false);
}

// base64.StdEncoding.EncodeToString (padded, standard alphabet).
export function base64StdEncode(bytes: Uint8Array): string {
  return encode(bytes, STD_ALPHABET, true);
}

// base64.StdEncoding.DecodeString.
export function base64StdDecode(s: string): Uint8Array {
  return decode(s, STD_ALPHABET, true);
}

// base64.URLEncoding (padded, URL alphabet).
export function base64UrlEncode(bytes: Uint8Array): string {
  return encode(bytes, URL_ALPHABET, true);
}

export function base64UrlDecode(s: string): Uint8Array {
  return decode(s, URL_ALPHABET, true);
}

// base64.RawStdEncoding (standard alphabet, no padding).
export function base64RawStdEncode(bytes: Uint8Array): string {
  return encode(bytes, STD_ALPHABET, false);
}

export function base64RawStdDecode(s: string): Uint8Array {
  return decode(s, STD_ALPHABET, false);
}

// Strict variants: base64.StdEncoding.Strict() and friends.
export function base64StdStrictDecode(s: string): Uint8Array {
  return decode(s, STD_ALPHABET, true, true);
}

export function base64RawUrlStrictDecode(s: string): Uint8Array {
  return decode(s, URL_ALPHABET, false, true);
}
