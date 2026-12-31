// Copyright 2003-2005 Colin Percival. All rights reserved.
// Ported from bsdiff 4.3 (bspatch.c). See LICENSE in this directory.
//
// Port of internal/bsdiff/bspatch.go. Header and control values are
// int64 in Go and can exceed 2^53 in a corrupt patch, so offtin returns
// bigint and range checks run in bigint before narrowing to number
// (PORTING.md section 2). Stream reads reproduce io.ReadFull over the
// standard library bzip2 reader exactly, including a read that returns
// data and an error together: ReadFull succeeds only if that read
// filled the buffer.

import { PortError } from "../types/errors.ts";
import { headerSize, magic, maxSize } from "./bsdiff.ts";
import { Bzip2Reader } from "./bzip2.ts";

// errCorruptPatch is returned by patch for anything that is not a
// well-formed BSDIFF40 patch for a file of the announced size.
export const errCorruptPatch = new PortError("bsdiff: corrupt patch", {
  code: "ErrCorruptPatch",
});

// readFull mirrors io.ReadFull: it fills buf exactly or throws
// errCorruptPatch (the Go caller maps every ReadFull error to
// ErrCorruptPatch). An empty buf reads nothing, as in Go.
function readFull(reader: Bzip2Reader, buf: Uint8Array): void {
  let total = 0;
  while (total < buf.length) {
    const { n, err } = reader.read(buf.subarray(total));
    total += n;
    if (err !== null) {
      if (total >= buf.length) {
        return;
      }
      throw errCorruptPatch;
    }
    if (n === 0) {
      // The bzip2 reader returns 0 with no error only for an empty
      // buffer, which the loop condition excludes; guard anyway so a
      // reader change cannot spin here.
      throw errCorruptPatch;
    }
  }
}

// patch applies a BSDIFF40 patch to old and returns the new file. It
// does not verify that old is the file the patch was made for: the
// caller must compare the result against the expected hash.
export function patch(old: Uint8Array, patchBytes: Uint8Array): Uint8Array {
  if (patchBytes.length < headerSize || !hasMagic(patchBytes)) {
    throw errCorruptPatch;
  }
  const ctrlLen = offtin(patchBytes, 8);
  const diffLen = offtin(patchBytes, 16);
  const newSize = offtin(patchBytes, 24);
  const rest = BigInt(patchBytes.length - headerSize);
  if (
    ctrlLen < 0n ||
    diffLen < 0n ||
    newSize < 0n ||
    newSize > BigInt(maxSize) ||
    ctrlLen > rest ||
    diffLen > rest - ctrlLen
  ) {
    throw errCorruptPatch;
  }
  const diffStart = headerSize + Number(ctrlLen);
  const extraStart = diffStart + Number(diffLen);
  const ctrl = new Bzip2Reader(patchBytes.subarray(headerSize, diffStart));
  const diffReader = new Bzip2Reader(patchBytes.subarray(diffStart, extraStart));
  const extra = new Bzip2Reader(patchBytes.subarray(extraStart));

  const oldSize = old.length;
  const newSizeNum = Number(newSize);
  // The output is assembled from decoded segments, so a bogus header
  // cannot force a huge allocation up front.
  const segments: Uint8Array[] = [];
  let outLen = 0;
  let oldpos = 0;
  const buf = new Uint8Array(8);
  while (outLen < newSizeNum) {
    const c: bigint[] = [0n, 0n, 0n];
    for (let i = 0; i < 3; i++) {
      readFull(ctrl, buf);
      c[i] = offtin(buf, 0);
    }

    if (c[0] < 0n || c[0] > BigInt(newSizeNum - outLen)) {
      throw errCorruptPatch;
    }
    const copyLen = Number(c[0]);
    const copySeg = new Uint8Array(copyLen);
    readFull(diffReader, copySeg);
    for (let i = 0; i < copyLen; i++) {
      if (oldpos + i < oldSize) {
        copySeg[i] = (copySeg[i] + old[oldpos + i]) & 0xff;
      }
    }
    segments.push(copySeg);
    outLen += copyLen;
    oldpos += copyLen;

    if (c[1] < 0n || c[1] > BigInt(newSizeNum - outLen)) {
      throw errCorruptPatch;
    }
    const insertLen = Number(c[1]);
    const insertSeg = new Uint8Array(insertLen);
    readFull(extra, insertSeg);
    segments.push(insertSeg);
    outLen += insertLen;

    // Stricter than bspatch.c, which tolerates seeks outside old:
    // bsdiff never emits them, and rejecting them keeps oldpos from
    // overflowing.
    if (c[2] < BigInt(-oldpos) || c[2] > BigInt(oldSize - oldpos)) {
      throw errCorruptPatch;
    }
    oldpos += Number(c[2]);
  }
  const out = new Uint8Array(outLen);
  let offset = 0;
  for (const seg of segments) {
    out.set(seg, offset);
    offset += seg.length;
  }
  return out;
}

function hasMagic(patchBytes: Uint8Array): boolean {
  for (let i = 0; i < magic.length; i++) {
    if (patchBytes[i] !== magic.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

// offtin reads bsdiff's 8 byte sign-magnitude little-endian integer at
// offset.
export function offtin(buf: Uint8Array, offset: number): bigint {
  let y = BigInt(buf[offset + 7] & 0x7f);
  for (let i = 6; i >= 0; i--) {
    y = y * 256n + BigInt(buf[offset + i]);
  }
  if ((buf[offset + 7] & 0x80) !== 0) {
    y = -y;
  }
  return y;
}
