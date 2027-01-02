// crypto/sha256, pure TS and incremental (PORTING.md D-9, frozen in
// docs/porting/interface-decisions.md section 8): WebCrypto digest is
// whole-input only, so bounded-memory hashing on edge runtimes needs
// a streaming implementation whose state is a fixed-size block
// buffer. The API mirrors Go's hash.Hash: update() repeatedly,
// digest() (Go Sum) reads the current digest without disturbing the
// state, so writing may continue after a digest. Inputs are bytes;
// string helpers UTF-8-encode explicitly and reject lone surrogates
// (PORTING.md sections 3, 9).
//
// The Hash interface and bytesToHex helper are duplicated in
// crypto_md5.ts rather than shared through an internal module: the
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


const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export class Sha256 implements Hash {
  readonly size = 32;
  readonly blockSize = 64;
  private state = new Uint32Array(SHA256_INITIAL);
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
    // Finalize on a copy so the live state can keep absorbing input,
    // matching Go hash.Hash Sum semantics.
    const copy = new Sha256();
    copy.state.set(this.state);
    copy.buffer.set(this.buffer);
    copy.bufferLength = this.bufferLength;
    copy.totalLength = this.totalLength;
    const bitLength = copy.totalLength * 8n;
    copy.update(new Uint8Array([0x80]));
    while (copy.bufferLength !== 56) {
      copy.update(new Uint8Array([0]));
    }
    const lengthBlock = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      lengthBlock[7 - i] = Number((bitLength >> BigInt(i * 8)) & 0xffn);
    }
    copy.update(lengthBlock);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      const word = copy.state[i];
      out[i * 4] = (word >>> 24) & 0xff;
      out[i * 4 + 1] = (word >>> 16) & 0xff;
      out[i * 4 + 2] = (word >>> 8) & 0xff;
      out[i * 4 + 3] = word & 0xff;
    }
    return out;
  }

  hexDigest(): string {
    return bytesToHex(this.digest());
  }

  reset(): void {
    this.state.set(SHA256_INITIAL);
    this.buffer.fill(0);
    this.bufferLength = 0;
    this.totalLength = 0n;
  }

  private compress(block: Uint8Array): void {
    const w = new Uint32Array(64);
    for (let i = 0; i < 16; i++) {
      w[i] =
        (block[i * 4] << 24) |
        (block[i * 4 + 1] << 16) |
        (block[i * 4 + 2] << 8) |
        block[i * 4 + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = this.state;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g; g = f; f = e;
      e = (d + temp1) | 0;
      d = c; c = b; b = a;
      a = (temp1 + temp2) | 0;
    }
    const words = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) {
      this.state[i] = (this.state[i] + words[i]) | 0;
    }
  }
}

// sha256.Sum256.
export function sha256(data: Uint8Array): Uint8Array {
  const hash = new Sha256();
  hash.update(data);
  return hash.digest();
}

export function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

export function sha256HexOfString(s: string): string {
  return sha256Hex(utf8Bytes(s));
}
