// Copyright 2003-2005 Colin Percival. All rights reserved.
// Ported from bsdiff 4.3 (bsdiff.c). See LICENSE in this directory.
//
// Port of internal/bsdiff/bsdiff.go. Package bsdiff produces and applies
// binary patches in the BSDIFF40 format of bsdiff 4.3, the format read
// by the bspatch embedded in expo-updates. (Patch itself is in
// bspatch.ts.) The exported Diff collides with the unexported diff loop
// after renaming, so the loop is diffInternal (PORTING.md section 1
// collision rule a). Positions and lengths are number: the maxSize cap
// keeps them far below 2^53.

import { bytesCompare } from "../gostd/bytes.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";
import { compressBzip2 } from "./bzip2.ts";
import { qsufsort } from "./qsufsort.ts";
import { newKgramIndex } from "./sparse.ts";

export const magic = "BSDIFF40";
export const magicBytes = utf8Bytes(magic);
export const headerSize = 32;
// maxSize keeps suffix array indices within int32 and stops a corrupt
// header from requesting an absurd allocation.
export const maxSize = 2 ** 30 - 1;

export const errTooLarge = new PortError("bsdiff: input larger than 1 GiB", {
  code: "errTooLarge",
});

// diff returns a patch that turns old into newBytes.
export function diff(old: Uint8Array, newBytes: Uint8Array): Uint8Array {
  if (old.length > maxSize || newBytes.length > maxSize) {
    throw errTooLarge;
  }
  const index = newKgramIndex(old);
  return diffInternal(old, newBytes, (n, expect) => index.search(n, expect));
}

// diffReference is bsdiff 4.3 exactly: it finds matches through a suffix
// array of old and emits the same patch as the C tool, several times
// slower than diff.
export function diffReference(old: Uint8Array, newBytes: Uint8Array): Uint8Array {
  if (old.length > maxSize || newBytes.length > maxSize) {
    throw errTooLarge;
  }
  const I = new Int32Array(old.length + 1);
  const V = new Int32Array(old.length + 1);
  qsufsort(I, V, old);
  // V was only qsufsort scratch; release it before the diff loop.
  return diffInternal(old, newBytes, (n) => search(I, old, n));
}

// diffInternal is the bsdiff main loop; searchFn returns the position
// and length of the match in old to use for newBytes, given the old
// position the current alignment predicts.
function diffInternal(
  old: Uint8Array,
  newBytes: Uint8Array,
  searchFn: (newBytes: Uint8Array, expect: number) => { pos: number; length: number },
): Uint8Array {
  const oldsize = old.length;
  const newsize = newBytes.length;

  const db: number[] = [];
  const ebChunks: Uint8Array[] = [];
  let ebLen = 0;
  const ctrl: number[] = [];
  const buf = new Uint8Array(8);

  let scan = 0;
  let length = 0;
  let pos = 0;
  let lastscan = 0;
  let lastpos = 0;
  let lastoffset = 0;
  while (scan < newsize) {
    let oldscore = 0;

    scan += length;
    for (let scsc = scan; scan < newsize; scan++) {
      const found = searchFn(newBytes.subarray(scan), scan + lastoffset);
      pos = found.pos;
      length = found.length;

      for (; scsc < scan + length; scsc++) {
        if (scsc + lastoffset < oldsize && old[scsc + lastoffset] === newBytes[scsc]) {
          oldscore++;
        }
      }

      if ((length === oldscore && length !== 0) || length > oldscore + 8) {
        break;
      }

      if (scan + lastoffset < oldsize && old[scan + lastoffset] === newBytes[scan]) {
        oldscore--;
      }
    }

    if (length !== oldscore || scan === newsize) {
      let s = 0;
      let sf = 0;
      let lenf = 0;
      for (let i = 0; lastscan + i < scan && lastpos + i < oldsize; ) {
        if (old[lastpos + i] === newBytes[lastscan + i]) {
          s++;
        }
        i++;
        if (s * 2 - i > sf * 2 - lenf) {
          sf = s;
          lenf = i;
        }
      }

      let lenb = 0;
      if (scan < newsize) {
        s = 0;
        let sb = 0;
        for (let i = 1; scan >= lastscan + i && pos >= i; i++) {
          if (old[pos - i] === newBytes[scan - i]) {
            s++;
          }
          if (s * 2 - i > sb * 2 - lenb) {
            sb = s;
            lenb = i;
          }
        }
      }

      if (lastscan + lenf > scan - lenb) {
        const overlap = lastscan + lenf - (scan - lenb);
        s = 0;
        let ss = 0;
        let lens = 0;
        for (let i = 0; i < overlap; i++) {
          if (newBytes[lastscan + lenf - overlap + i] === old[lastpos + lenf - overlap + i]) {
            s++;
          }
          if (newBytes[scan - lenb + i] === old[pos - lenb + i]) {
            s--;
          }
          if (s > ss) {
            ss = s;
            lens = i + 1;
          }
        }

        lenf += lens - overlap;
        lenb -= lens;
      }

      for (let i = 0; i < lenf; i++) {
        db.push((newBytes[lastscan + i] - old[lastpos + i]) & 0xff);
      }
      const extra = newBytes.subarray(lastscan + lenf, scan - lenb);
      ebChunks.push(extra);
      ebLen += extra.length;

      offtout(BigInt(lenf), buf, 0);
      ctrl.push(...buf);
      offtout(BigInt(scan - lenb - (lastscan + lenf)), buf, 0);
      ctrl.push(...buf);
      offtout(BigInt(pos - lenb - (lastpos + lenf)), buf, 0);
      ctrl.push(...buf);

      lastscan = scan - lenb;
      lastpos = pos - lenb;
      lastoffset = pos - scan;
    }
  }

  const eb = new Uint8Array(ebLen);
  let ebOff = 0;
  for (const chunk of ebChunks) {
    eb.set(chunk, ebOff);
    ebOff += chunk.length;
  }
  const ctrlBz = compressBzip2(new Uint8Array(ctrl));
  const diffBz = compressBzip2(new Uint8Array(db));
  const extraBz = compressBzip2(eb);

  const patch = new Uint8Array(headerSize + ctrlBz.length + diffBz.length + extraBz.length);
  patch.set(magicBytes);
  const header = new Uint8Array(24);
  offtout(BigInt(ctrlBz.length), header, 0);
  offtout(BigInt(diffBz.length), header, 8);
  offtout(BigInt(newsize), header, 16);
  patch.set(header, 8);
  patch.set(ctrlBz, headerSize);
  patch.set(diffBz, headerSize + ctrlBz.length);
  patch.set(extraBz, headerSize + ctrlBz.length + diffBz.length);
  return patch;
}

// search returns the position in old of the longest common prefix with
// newBytes and its length, by binary search over the suffix array I.
function search(
  I: Int32Array,
  old: Uint8Array,
  newBytes: Uint8Array,
): { pos: number; length: number } {
  let st = 0;
  let en = old.length;
  while (en - st >= 2) {
    const x = st + Math.floor((en - st) / 2);
    const p = I[x];
    const n = Math.min(old.length - p, newBytes.length);
    if (bytesCompare(old.subarray(p, p + n), newBytes.subarray(0, n)) < 0) {
      st = x;
    } else {
      en = x;
    }
  }

  const x = matchlen(old.subarray(I[st]), newBytes);
  const y = matchlen(old.subarray(I[en]), newBytes);
  if (x > y) {
    return { pos: I[st], length: x };
  }
  return { pos: I[en], length: y };
}

export function matchlen(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  for (; i < n; i++) {
    if (a[i] !== b[i]) {
      return i;
    }
  }
  return n;
}

// offtout writes x as bsdiff's 8 byte sign-magnitude little-endian
// integer into buf at offset.
export function offtout(x: bigint, buf: Uint8Array, offset: number): void {
  let y = x < 0n ? -x : x;
  for (let i = 0; i < 8; i++) {
    buf[offset + i] = Number(y & 0xffn);
    y >>= 8n;
  }
  if (x < 0n) {
    buf[offset + 7] |= 0x80;
  }
}
