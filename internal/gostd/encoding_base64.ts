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
  let padding = 0;
  let finished = false; // a padded final group has closed the input
  // Strict trailing-bit failure in the closing group, held until
  // Go would report it: decodeQuantum first skips newlines after
  // the padding, then reports si-2 (2 data + "==") or si-1
  // (3 data + "="), where si is the first byte after those
  // newlines - or the input length at EOF. The value is the
  // padding count of the offending group, 0 when there is none.
  // It also outranks the trailing-garbage error at si itself.
  let strictBadPadding = 0;
  let groupData: Array<{ value: number; offset: number }> = [];
  for (let i = 0; i < input.length; i++) {
    const ch = String.fromCharCode(input[i]);
    if (ch === "\r" || ch === "\n") continue;
    if (finished) {
      // Data after the closing padding group: Go rejects it at the
      // first extra byte ("QQ==QQ==" is not two messages), unless
      // the group also failed strict trailing bits, which Go
      // reports first at si-2/si-1 (see strictBadPadding).
      const offset =
        strictBadPadding > 0 ? i - (strictBadPadding === 2 ? 2 : 1) : i;
      throw new PortError(`illegal base64 data at input byte ${offset}`);
    }
    if (ch === "=") {
      if (!padded) {
        throw new PortError(`illegal base64 data at input byte ${i}`);
      }
      // Padding is only valid after 2 or 3 data characters of a
      // group; Go rejects it at the '=' itself ("Q===" at byte 1).
      if (groupData.length < 2) {
        throw new PortError(`illegal base64 data at input byte ${i}`);
      }
      padding++;
      quantum++;
      if (quantum === 4) {
        if (strict && hasBadTrailingBits(groupData, padding)) {
          strictBadPadding = padding;
        }
        quantum = 0;
        padding = 0;
        groupData = [];
        finished = true;
      }
      continue;
    }
    if (padding > 0) {
      // Data (or junk) where the closing '=' belongs: Go skips
      // newlines after the first '=' and reports the violating
      // byte minus one ("QQ=Q" at 2, "QQ=\nQ" at 3,
      // "QQ=\n\nQ" at 4).
      throw new PortError(`illegal base64 data at input byte ${i - 1}`);
    }
    const value = values.get(ch);
    if (value === undefined) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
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
  if (strictBadPadding > 0) {
    // EOF after the closing group and any newlines Go skipped:
    // si is the input length ("QR==\n" at 3, "Zm9=\n" at 4).
    const offset = input.length - (strictBadPadding === 2 ? 2 : 1);
    throw new PortError(`illegal base64 data at input byte ${offset}`);
  }
  if (padded) {
    // A final group must be complete: 2 data + "==", 3 data + "=", or
    // 4 data. Go's offset for a truncated group is the input length
    // minus the group's data count, counting skipped newlines in
    // the length ("Zg" at 0, "Zg\n" at 1, "Zm9vZg" at 4) - except
    // a group already holding one '=' (2 data + "="), which Go
    // reports at the input length itself ("Zg=" at 3).
    if (quantum !== 0) {
      const offset =
        padding > 0 ? input.length : input.length - quantum;
      throw new PortError(`illegal base64 data at input byte ${offset}`);
    }
  } else if (strict && (quantum === 2 || quantum === 3)) {
    // Raw strict: Go reports a 2-character final group at length-2
    // and a 3-character one at length-1, not at the character
    // carrying the bad bits.
    assertStrictTrailingBits(
      groupData,
      4 - quantum,
      quantum === 2 ? input.length - 2 : input.length - 1,
    );
  }
  if (!padded && quantum === 1) {
    // A single dangling character carries 6 bits, never a whole
    // byte; Go reports it at length-1 ("Z" at 0, "Z\n" at 1).
    throw new PortError(
      `illegal base64 data at input byte ${input.length - 1}`,
    );
  }
  return new Uint8Array(bytes);
}

// Go Strict() decoding rejects non-zero trailing bits in the final
// group ("QR==" where the low 4 bits of R are padding bits). Go's
// error offset is not the character carrying the bad bits: si-2 or
// si-1 for a padded group (si after padding and skipped newlines),
// and a length-derived offset for a raw final group.
function hasBadTrailingBits(
  groupData: Array<{ value: number; offset: number }>,
  padding: number,
): boolean {
  if (padding === 2 && groupData.length === 2) {
    return (groupData[1].value & 0x0f) !== 0;
  }
  if (padding === 1 && groupData.length === 3) {
    return (groupData[2].value & 0x03) !== 0;
  }
  return false;
}

function assertStrictTrailingBits(
  groupData: Array<{ value: number; offset: number }>,
  padding: number,
  errorOffset: number,
): void {
  if (hasBadTrailingBits(groupData, padding)) {
    throw new PortError(`illegal base64 data at input byte ${errorOffset}`);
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
