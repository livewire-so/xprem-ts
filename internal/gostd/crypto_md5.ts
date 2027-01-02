// crypto/md5, pure TS and incremental (PORTING.md D-9, frozen in
// docs/porting/interface-decisions.md section 8): WebCrypto has no MD5 and
// its digest is whole-input only, so bounded-memory hashing on edge
// runtimes needs a streaming implementation whose state is a
// fixed-size block buffer. The API mirrors Go's hash.Hash: update()
// repeatedly, digest() (Go Sum) reads the current digest without
// disturbing the state, so writing may continue after a digest.
// Inputs are bytes; string helpers UTF-8-encode explicitly and
// reject lone surrogates (PORTING.md sections 3, 9).
//
// The Hash interface and bytesToHex helper are duplicated in
// crypto_sha256.ts rather than shared through an internal module:
// frozen gostd file list (interface-decisions.md section 1) has no common
// hash file, and the duplication is a few lines.

import { utf8Bytes } from "./strings.ts";

export interface Hash {
  update(data: Uint8Array): void;
  digest(): Uint8Array;
  hexDigest(): string;
  reset(): void;
  readonly size: number;
  readonly blockSize: number;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}


const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
  0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
  0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
  0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
  0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
  0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

const MD5_INITIAL = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);

function rotl(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n));
}

export class Md5 implements Hash {
  readonly size = 16;
  readonly blockSize = 64;
  private state = new Uint32Array(MD5_INITIAL);
  private buffer = new Uint8Array(64);
  private bufferLength = 0;
  private totalLength = 0n;

  update(data: Uint8Array): void {
    this.totalLength += BigInt(data.length);
    let offset = 0;
    if (this.bufferLength > 0) {
      const take = Math.min(64 - this.bufferLength, data.length);
      this.buffer.set(data.subarray(0, take), this.bufferLength);
      this.bufferLength += take;
      offset += take;
      if (this.bufferLength === 64) {
        this.compress(this.buffer);
        this.bufferLength = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this.compress(data.subarray(offset, offset + 64));
      offset += 64;
    }
    if (offset < data.length) {
      this.buffer.set(data.subarray(offset), 0);
      this.bufferLength = data.length - offset;
    }
  }

  digest(): Uint8Array {
    const copy = new Md5();
    copy.state.set(this.state);
    copy.buffer.set(this.buffer);
    copy.bufferLength = this.bufferLength;
    copy.totalLength = this.totalLength;
    const bitLength = copy.totalLength * 8n;
    copy.update(new Uint8Array([0x80]));
    while (copy.bufferLength !== 56) {
      copy.update(new Uint8Array([0]));
    }
    // MD5 length is little-endian, modulo 2^64.
    const lengthBlock = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      lengthBlock[i] = Number((bitLength >> BigInt(i * 8)) & 0xffn);
    }
    copy.update(lengthBlock);
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
      const word = copy.state[i];
      out[i * 4] = word & 0xff;
      out[i * 4 + 1] = (word >>> 8) & 0xff;
      out[i * 4 + 2] = (word >>> 16) & 0xff;
      out[i * 4 + 3] = (word >>> 24) & 0xff;
    }
    return out;
  }

  hexDigest(): string {
    return bytesToHex(this.digest());
  }

  reset(): void {
    this.state.set(MD5_INITIAL);
    this.buffer.fill(0);
    this.bufferLength = 0;
    this.totalLength = 0n;
  }

  private compress(block: Uint8Array): void {
    const m = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      m[i] =
        block[i * 4] |
        (block[i * 4 + 1] << 8) |
        (block[i * 4 + 2] << 16) |
        (block[i * 4 + 3] << 24);
    }
    let [a, b, c, d] = this.state;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + m[g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(sum, MD5_S[i])) | 0;
    }
    const words = [a, b, c, d];
    for (let i = 0; i < 4; i++) {
      this.state[i] = (this.state[i] + words[i]) | 0;
    }
  }
}

// md5.Sum.
export function md5(data: Uint8Array): Uint8Array {
  const hash = new Md5();
  hash.update(data);
  return hash.digest();
}

export function md5Hex(data: Uint8Array): string {
  return bytesToHex(md5(data));
}

export function md5HexOfString(s: string): string {
  return md5Hex(utf8Bytes(s));
}
