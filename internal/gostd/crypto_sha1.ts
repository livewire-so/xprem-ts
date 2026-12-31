// Incremental crypto/sha1 for Redis script identifiers (EVALSHA).
// As in crypto_md5.ts, Sum finalizes a copy and leaves the hash writable.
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

const SHA1_INITIAL = new Uint32Array([
  0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
]);

function rotl(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n));
}

export class Sha1 implements Hash {
  readonly size = 20;
  private words = new Uint32Array(80);
  readonly blockSize = 64;
  private state = new Uint32Array(SHA1_INITIAL);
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
    const copy = new Sha1();
    copy.state.set(this.state);
    copy.buffer.set(this.buffer);
    copy.bufferLength = this.bufferLength;
    copy.totalLength = this.totalLength;
    const tail = new Uint8Array(this.bufferLength < 56 ? 64 : 128);
    tail[this.bufferLength] = 0x80;
    new DataView(tail.buffer).setBigUint64(tail.length - 8, this.totalLength * 8n);
    copy.update(tail.subarray(this.bufferLength));
    const out = new Uint8Array(this.size);
    const view = new DataView(out.buffer);
    copy.state.forEach((word, i) => view.setUint32(i * 4, word));
    return out;
  }

  hexDigest(): string {
    return bytesToHex(this.digest());
  }

  reset(): void {
    this.state.set(SHA1_INITIAL);
    this.buffer.fill(0);
    this.bufferLength = 0;
    this.totalLength = 0n;
  }

  private compress(block: Uint8Array): void {
    const words = this.words;
    const view = new DataView(block.buffer, block.byteOffset, block.length);
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(4 * i);
    for (let i = 16; i < 80; i++) {
      words[i] = rotl(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1);
    }
    let [a, b, c, d, e] = this.state;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const next = (rotl(a, 5) + f + e + k + words[i]) | 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = next;
    }
    this.state[0] += a;
    this.state[1] += b;
    this.state[2] += c;
    this.state[3] += d;
    this.state[4] += e;
  }
}

// sha1.Sum.
export function sha1(data: Uint8Array): Uint8Array {
  const hash = new Sha1();
  hash.update(data);
  return hash.digest();
}

export function sha1Hex(data: Uint8Array): string {
  return bytesToHex(sha1(data));
}

export function sha1HexOfString(s: string): string {
  return sha1Hex(utf8Bytes(s));
}
