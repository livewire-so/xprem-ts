// crypto/sha512, pure TS and incremental (PORTING.md D-9, frozen in
// docs/porting/interface-decisions.md sections 1 and 8): same shape as
// crypto_sha256.ts. digest() (Go Sum) reads the current digest
// without disturbing the state. 64-bit words are bigint, wrapped
// after every addition (PORTING.md section 2). String helpers
// UTF-8-encode explicitly and reject lone surrogates.
//
// The Hash interface and bytesToHex helper are duplicated here
// rather than shared through an internal module: the frozen gostd
// file list (interface-decisions.md section 1) has no common hash file.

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

const MASK64 = (1n << 64n) - 1n;

const SHA512_K: bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

const SHA512_INITIAL: bigint[] = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];

function rotr(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

export class Sha512 implements Hash {
  readonly size = 64;
  readonly blockSize = 128;
  private state: bigint[] = [...SHA512_INITIAL];
  private buffer = new Uint8Array(128);
  private bufferLength = 0;
  private totalLength = 0n;

  update(data: Uint8Array): void {
    this.totalLength += BigInt(data.length);
    let offset = 0;
    if (this.bufferLength > 0) {
      const take = Math.min(128 - this.bufferLength, data.length);
      this.buffer.set(data.subarray(0, take), this.bufferLength);
      this.bufferLength += take;
      offset += take;
      if (this.bufferLength === 128) {
        this.compress(this.buffer);
        this.bufferLength = 0;
      }
    }
    while (offset + 128 <= data.length) {
      this.compress(data.subarray(offset, offset + 128));
      offset += 128;
    }
    if (offset < data.length) {
      this.buffer.set(data.subarray(offset), 0);
      this.bufferLength = data.length - offset;
    }
  }

  digest(): Uint8Array {
    // Finalize on a copy so the live state can keep absorbing input,
    // matching Go hash.Hash Sum semantics. SHA-512 padding appends
    // the 128-bit big-endian bit length.
    const copy = new Sha512();
    copy.state = [...this.state];
    copy.buffer.set(this.buffer);
    copy.bufferLength = this.bufferLength;
    copy.totalLength = this.totalLength;
    const bitLength = copy.totalLength * 8n;
    copy.update(new Uint8Array([0x80]));
    while (copy.bufferLength !== 112) {
      copy.update(new Uint8Array([0]));
    }
    const lengthBlock = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      lengthBlock[15 - i] = Number((bitLength >> BigInt(i * 8)) & 0xffn);
    }
    copy.update(lengthBlock);
    const out = new Uint8Array(64);
    for (let i = 0; i < 8; i++) {
      let word = copy.state[i];
      for (let j = 7; j >= 0; j--) {
        out[i * 8 + j] = Number(word & 0xffn);
        word >>= 8n;
      }
    }
    return out;
  }

  hexDigest(): string {
    return bytesToHex(this.digest());
  }

  reset(): void {
    this.state = [...SHA512_INITIAL];
    this.buffer.fill(0);
    this.bufferLength = 0;
    this.totalLength = 0n;
  }

  private compress(block: Uint8Array): void {
    const w: bigint[] = new Array<bigint>(80).fill(0n);
    for (let i = 0; i < 16; i++) {
      let word = 0n;
      for (let j = 0; j < 8; j++) {
        word = (word << 8n) | BigInt(block[i * 8 + j]);
      }
      w[i] = word;
    }
    for (let i = 16; i < 80; i++) {
      const s0 = rotr(w[i - 15], 1n) ^ rotr(w[i - 15], 8n) ^ (w[i - 15] >> 7n);
      const s1 = rotr(w[i - 2], 19n) ^ rotr(w[i - 2], 61n) ^ (w[i - 2] >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64;
    }
    let [a, b, c, d, e, f, g, h] = this.state;
    for (let i = 0; i < 80; i++) {
      const s1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA512_K[i] + w[i]) & MASK64;
      const s0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) & MASK64;
      h = g; g = f; f = e;
      e = (d + temp1) & MASK64;
      d = c; c = b; b = a;
      a = (temp1 + temp2) & MASK64;
    }
    const words = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) {
      this.state[i] = (this.state[i] + words[i]) & MASK64;
    }
  }
}

// sha512.Sum512.
export function sha512(data: Uint8Array): Uint8Array {
  const hash = new Sha512();
  hash.update(data);
  return hash.digest();
}

export function sha512Hex(data: Uint8Array): string {
  return bytesToHex(sha512(data));
}

export function sha512HexOfString(s: string): string {
  return sha512Hex(utf8Bytes(s));
}
