// Port of internal/bsdiff/sparse.go: the production matcher. The
// 64-bit k-gram hash is bigint arithmetic wrapped to uint64
// (PORTING.md section 2); positions and lengths are bounded by the
// 1 GiB input cap in bsdiff.ts, so they stay number.

import { matchlen } from "./bsdiff.ts";

const kgram = 16;
const step = 8;
// maxChain caps the candidates examined per lookup.
const maxChain = 32;

// KgramIndex maps the hash of every step-th kgram of old to its
// positions, grouped by bucket in increasing order. (Go's kgram/step
// constants also name the window hashed into the index and the sampling
// interval of old; a match shorter than kgram+step-1 can go unnoticed.)
export class KgramIndex {
  old: Uint8Array = new Uint8Array(0);
  start: Int32Array = new Int32Array(0);
  pos: Int32Array = new Int32Array(0);
  shift = 0n;

  constructor(init?: Partial<KgramIndex>) {
    Object.assign(this, init);
  }

  // search returns the longest match in old for the start of newBytes,
  // among the current alignment expect and the indexed candidates
  // nearest to it.
  search(newBytes: Uint8Array, expect: number): { pos: number; length: number } {
    const old = this.old;
    let pos = 0;
    let length = 0;
    if (0 <= expect && expect < old.length) {
      pos = expect;
      length = matchlen(old.subarray(expect), newBytes);
    }
    for (let j = 0; j < step && j + kgram <= newBytes.length; j++) {
      const h = Number(hash(newBytes.subarray(j)) >> this.shift);
      const lo = this.start[h];
      const hi = this.start[h + 1];
      // Split the bucket at expect+j and walk outward from there.
      const want = expect + j;
      let l = lo;
      let r = hi;
      while (l < r) {
        const m = l + Math.floor((r - l) / 2);
        if (this.pos[m] < want) {
          l = m + 1;
        } else {
          r = m;
        }
      }
      l--;
      for (let n = 0; n < maxChain && (l >= lo || r < hi); n++) {
        let p: number;
        if (r >= hi || (l >= lo && want - this.pos[l] <= this.pos[r] - want)) {
          p = this.pos[l];
          l--;
        } else {
          p = this.pos[r];
          r++;
        }
        const q = p - j;
        if (
          q < 0 ||
          q + length > old.length ||
          (length > 0 && old[q + length - 1] !== newBytes[length - 1])
        ) {
          continue;
        }
        const m = matchlen(old.subarray(q), newBytes);
        if (m > length || (m === length && abs(q - expect) < abs(pos - expect))) {
          pos = q;
          length = m;
        }
      }
    }
    return { pos, length };
  }
}

export function newKgramIndex(old: Uint8Array): KgramIndex {
  let n = 0;
  if (old.length >= kgram) {
    n = Math.floor((old.length - kgram) / step) + 1;
  }
  let bits = 8;
  while (2 ** bits < n) {
    bits++;
  }
  const x = new KgramIndex({
    old,
    shift: BigInt(64 - bits),
    start: new Int32Array(2 ** bits + 1),
    pos: new Int32Array(n),
  });
  for (let i = 0; i < n; i++) {
    x.start[Number(hash(old.subarray(i * step)) >> x.shift) + 1]++;
  }
  for (let h = 1; h < x.start.length; h++) {
    x.start[h] += x.start[h - 1];
  }
  for (let i = 0; i < n; i++) {
    const h = Number(hash(old.subarray(i * step)) >> x.shift);
    x.pos[x.start[h]] = i * step;
    x.start[h]++;
  }
  x.start.copyWithin(1, 0, x.start.length - 1);
  x.start[0] = 0;
  return x;
}

function readUint64LE(b: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) {
    v = (v << 8n) | BigInt(b[offset + i]);
  }
  return v;
}

function hash(b: Uint8Array): bigint {
  let h = BigInt.asUintN(64, readUint64LE(b, 0) * 0x9e3779b97f4a7c15n);
  if (kgram > 8) {
    h ^= BigInt.asUintN(64, readUint64LE(b, kgram - 8) * 0xc2b2ae3d27d4eb4fn);
    h = BigInt.asUintN(64, h * 0x9e3779b97f4a7c15n);
  }
  return h;
}

function abs(x: number): number {
  return x < 0 ? -x : x;
}
