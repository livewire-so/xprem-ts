// Go encoding/hex (PORTING.md sections 3 and 5). Recorded divergence:
// throwing PortError discards the partial bytes Go returns with an error.

import { PortError } from "../types/errors.ts";
import { utf8Bytes } from "./strings.ts";
import { isPrint } from "./unicode.ts";

const digits = utf8Bytes("0123456789abcdef");

export function hexEncodeToString(bytes: Uint8Array): string {
  return new TextDecoder().decode(hexEncode(bytes));
}

export function hexEncode(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length * 2);
  let i = 0;
  for (const b of bytes) {
    out[i++] = digits[b >> 4];
    out[i++] = digits[b & 0x0f];
  }
  return out;
}

function nibble(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  const code = b.toString(16).toUpperCase().padStart(4, "0");
  const quoted = isPrint(b) ? ` '${String.fromCodePoint(b)}'` : "";
  throw new PortError(`encoding/hex: invalid byte: U+${code}${quoted}`);
}

export function hexDecodeString(s: string): Uint8Array {
  return hexDecode(utf8Bytes(s));
}

export function hexDecode(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.floor(src.length / 2));
  for (let i = 0; i < src.length; i += 2) {
    // An invalid final high digit takes precedence over odd length.
    const high = nibble(src[i]);
    if (i + 1 === src.length) {
      throw new PortError("encoding/hex: odd length hex string");
    }
    out[i / 2] = (high << 4) | nibble(src[i + 1]);
  }
  return out;
}
