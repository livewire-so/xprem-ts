// encoding/base64 subset. The raw URL encoding (URL alphabet, no
// padding) is what tokens carry; the standard encoding with padding is
// what encoding/json emits for []byte. The two are not interchangeable
// (PORTING.md section 3), so both are named explicitly. Inputs are
// bytes; a string convenience would hide the UTF-8 boundary.

import { GoStdError } from "./errors.ts";
import { goUtf8Bytes } from "./strings.ts";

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

function decode(s: string, alphabet: string, padded: boolean): Uint8Array {
  const values = new Map([...alphabet].map((c, i) => [c, i]));
  // Go reports the input byte offset in CorruptInputError; iterate the
  // UTF-8 bytes so a non-ASCII character reports its first byte offset.
  // (A lone surrogate is rejected by goUtf8Bytes before this point.)
  const input = goUtf8Bytes(s);
  const bytes: number[] = [];
  let acc = 0;
  let accBits = 0;
  let quantum = 0; // data characters in the current 4-char group
  let lastDataOffset = -1;
  let padding = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = String.fromCharCode(input[i]);
    if (ch === "\r" || ch === "\n") continue;
    if (ch === "=") {
      if (!padded) {
        throw new GoStdError(`illegal base64 data at input byte ${i}`);
      }
      padding++;
      quantum++;
      if (quantum > 4 || padding > 2) {
        throw new GoStdError(`illegal base64 data at input byte ${i}`);
      }
      if (quantum === 4) {
        quantum = 0;
        padding = 0;
      }
      continue;
    }
    if (padding > 0) {
      throw new GoStdError(`illegal base64 data at input byte ${i}`);
    }
    const value = values.get(ch);
    if (value === undefined) {
      throw new GoStdError(`illegal base64 data at input byte ${i}`);
    }
    lastDataOffset = i;
    acc = (acc << 6) | value;
    accBits += 6;
    quantum++;
    if (quantum === 4) quantum = 0;
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  if (padded) {
    // A final group must be complete: 2 data + "==", 3 data + "=", or
    // 4 data. quantum counts data+padding of the unfinished group.
    if (quantum !== 0) {
      throw new GoStdError(
        `illegal base64 data at input byte ${Math.max(lastDataOffset, 0)}`,
      );
    }
  } else if (quantum === 1) {
    // A single dangling character carries 6 bits, never a whole byte.
    throw new GoStdError(
      `illegal base64 data at input byte ${Math.max(lastDataOffset, 0)}`,
    );
  }
  return new Uint8Array(bytes);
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
