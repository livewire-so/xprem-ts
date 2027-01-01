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
import { headerSize, magicBytes, maxSize } from "./bsdiff.ts";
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

// maxZeroProgressTriples bounds consecutive control triples that
// produce no output (copy 0, insert 0, seek only). Go's loop consumes
// the control stream until it ends and only then fails with
// ErrCorruptPatch, but the control stream is bzip2: a 140-byte patch
// expands to two million zero triples, so consuming it is a CPU and
// (with per-triple segment storage) memory denial of service from a
// tiny input. Failing closed with the same errCorruptPatch after this
// many consecutive zero-progress triples is a recorded divergence
// from Go; diff emits a triple per match segment, so zero-output
// triples are at most isolated boundary artifacts and a run anywhere
// near this bound is not a patch diff produced.
const maxZeroProgressTriples = 4096;

// Output is coalesced into chunks of this size: a patch of one-byte
// inserts must not retain one array object per byte.
const outputChunkSize = 64 * 1024;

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
  // The output is assembled from decoded segments coalesced into
  // fixed-size chunks, so a bogus header cannot force a huge
  // allocation up front and a patch of tiny segments cannot retain
  // one array object per segment. Empty segments are never stored.
  const chunks: Uint8Array[] = [];
  let chunk = new Uint8Array(Math.min(outputChunkSize, newSizeNum));
  let chunkUsed = 0;
  const appendSegment = (seg: Uint8Array): void => {
    if (seg.length === 0) {
      return;
    }
    if (seg.length >= outputChunkSize) {
      if (chunkUsed > 0) {
        chunks.push(chunk.subarray(0, chunkUsed));
        chunk = new Uint8Array(Math.min(outputChunkSize, newSizeNum));
        chunkUsed = 0;
      }
      chunks.push(seg);
      return;
    }
    if (chunkUsed + seg.length > chunk.length) {
      chunks.push(chunk.subarray(0, chunkUsed));
      chunk = new Uint8Array(Math.min(outputChunkSize, newSizeNum));
      chunkUsed = 0;
    }
    chunk.set(seg, chunkUsed);
    chunkUsed += seg.length;
  };
  let outLen = 0;
  let oldpos = 0;
  let zeroProgressTriples = 0;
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
    if (copyLen > 0) {
      const copySeg = new Uint8Array(copyLen);
      readFull(diffReader, copySeg);
      for (let i = 0; i < copyLen; i++) {
        if (oldpos + i < oldSize) {
          copySeg[i] = (copySeg[i] + old[oldpos + i]) & 0xff;
        }
      }
      appendSegment(copySeg);
    }
    outLen += copyLen;
    oldpos += copyLen;

    if (c[1] < 0n || c[1] > BigInt(newSizeNum - outLen)) {
      throw errCorruptPatch;
    }
    const insertLen = Number(c[1]);
    if (insertLen > 0) {
      const insertSeg = new Uint8Array(insertLen);
      readFull(extra, insertSeg);
      appendSegment(insertSeg);
    }
    outLen += insertLen;

    // Stricter than bspatch.c, which tolerates seeks outside old:
    // bsdiff never emits them, and rejecting them keeps oldpos from
    // overflowing.
    if (c[2] < BigInt(-oldpos) || c[2] > BigInt(oldSize - oldpos)) {
      throw errCorruptPatch;
    }
    oldpos += Number(c[2]);

    if (copyLen === 0 && insertLen === 0) {
      zeroProgressTriples++;
      if (zeroProgressTriples > maxZeroProgressTriples) {
        throw errCorruptPatch;
      }
    } else {
      zeroProgressTriples = 0;
    }
  }
  if (chunkUsed > 0) {
    chunks.push(chunk.subarray(0, chunkUsed));
  }
  const out = new Uint8Array(outLen);
  let offset = 0;
  for (const seg of chunks) {
    out.set(seg, offset);
    offset += seg.length;
  }
  return out;
}

function hasMagic(patchBytes: Uint8Array): boolean {
  for (let i = 0; i < magicBytes.length; i++) {
    if (patchBytes[i] !== magicBytes[i]) {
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
