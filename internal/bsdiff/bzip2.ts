// Port of internal/bsdiff/bzip2.go, expanded per the G-17 decision
// (docs/porting/stage5.md): the Go file is a 24-line wrapper over
// github.com/dsnet/compress/bzip2 at level 9 for compression and the Go
// standard library compress/bzip2 reader for decompression (bspatch.go).
// Patch bytes must match Go Diff exactly, so this file ports both codecs
// in pure TypeScript:
//
//   - compressBzip2 follows the dsnet/compress writer algorithm (RLE1
//     into a level*100000 buffer with its exact flush boundaries, BWT,
//     MTF+RLE2, round-robin prefix trees of 50 symbols, two-queue
//     Huffman length generation with the maxBits fix-up, canonical
//     prefixes, selector MTF unary coding, code-length delta coding).
//     The one internal substitution is the BWT ordering: dsnet uses
//     SA-IS over the doubled input and keeps suffixes starting below n,
//     which is the cyclic-rotation order of the input with equal
//     rotations ordered by descending start index (the shorter doubled
//     suffix is a prefix of the longer). This port computes that order
//     directly by prefix doubling over rotations; golden vectors
//     (including periodic inputs, where rotations tie) pin the
//     equivalence. Prefix code values are
//     stored canonical MSB-first where dsnet stores them bit-reversed;
//     the emitted bit stream is the same.
//   - Bzip2Reader follows the Go standard library reader semantics,
//     including its lazy CRC checks (block/file checksums are verified
//     only when a read reaches the end of a block/file, so a caller
//     that stops early never sees them), concatenated-stream handling,
//     degenerate Huffman tree construction, and error precedence
//     (a bit-reader error overrides the structural error). One known
//     divergence: the standard library sorts Huffman codes with an
//     unstable sort, this port's sort is stable, so a degenerate
//     (over-subscribed) tree whose codes tie may decode differently.
//     Such trees only arise from corrupt input; well-formed streams
//     are unaffected.
//
// Both originals are BSD-licensed (dsnet/compress by Joe Tsai; Go
// standard library by The Go Authors).

import { PortError } from "../types/errors.ts";

const hdrMagic = 0x425a; // "BZ"
const blkMagic = 0x314159265359; // BCD of pi
const endMagic = 0x177245385090; // BCD of sqrt(pi)
const blockSize = 100000;
const level = 9; // bzip2.BestCompression, as in bzip2.go

const minNumTrees = 2;
const maxNumTrees = 6;
const maxPrefixBits = 20;
const numBlockSyms = 50;

// The bzip2 CRC-32: standard polynomial, bits processed MSB-first.
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i << 24;
    for (let j = 0; j < 8; j++) {
      crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function updateCrc(val: number, buf: Uint8Array): number {
  let crc = ~val;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[((crc >>> 24) ^ buf[i]) & 0xff] ^ (crc << 8);
  }
  return ~crc >>> 0;
}

// BitWriter accumulates an MSB-first bit stream, the order bzip2 uses.
class BitWriter {
  private bytes: number[] = [];
  private cur = 0;
  private numBits = 0;

  private writeBit(bit: number): void {
    this.cur = (this.cur << 1) | bit;
    this.numBits++;
    if (this.numBits === 8) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.numBits = 0;
    }
  }

  // writeBitsBE writes the low nb bits of v, most-significant first
  // (dsnet WriteBitsBE64).
  writeBitsBE(v: number, nb: number): void {
    if (nb > 31) {
      // The 48-bit magics: split so the shift loop stays in 31 bits.
      const lowBits = nb - 31;
      this.writeBitsBE(Math.floor(v / 2 ** lowBits), 31);
      this.writeBitsBE(v % 2 ** lowBits, lowBits);
      return;
    }
    for (let i = nb - 1; i >= 0; i--) {
      this.writeBit((v >> i) & 1);
    }
  }

  // writeBitsLSB writes the low nb bits of v, least-significant first
  // (dsnet WriteBits, used for the symbol bitmaps and code-length
  // deltas, where bit i of the value is stream position i).
  writeBitsLSB(v: number, nb: number): void {
    for (let i = 0; i < nb; i++) {
      this.writeBit((v >> i) & 1);
    }
  }

  finish(): Uint8Array {
    if (this.numBits > 0) {
      this.bytes.push(this.cur << (8 - this.numBits));
      this.cur = 0;
      this.numBits = 0;
    }
    return new Uint8Array(this.bytes);
  }
}

// Run-length encoding stage 1: every sequence of 4..255 duplicated bytes
// is replaced by the first 4 bytes and a repeat-count byte. The encoder
// always terminates repeat sequences with a count and never produces run
// lengths of 256..259. Write stops when the output buffer is full; the
// caller flushes a block and retries with the unconsumed input, which is
// what fixes block boundaries at level*blockSize RLE bytes.
class RunLengthEncoding {
  readonly buf = new Uint8Array(level * blockSize);
  idx = 0;
  private lastVal = 0;
  private lastCnt = 0;

  init(): void {
    this.idx = 0;
    this.lastVal = 0;
    this.lastCnt = 0;
  }

  // write consumes data from offset; done reports the buffer filled
  // before the input was exhausted (dsnet's rleDone).
  write(data: Uint8Array, offset: number): { consumed: number; done: boolean } {
    for (let i = offset; i < data.length; i++) {
      const b = data[i];
      if (this.lastVal !== b) {
        this.lastCnt = 0;
      }
      this.lastCnt++;
      if (this.lastCnt < 4) {
        if (this.idx >= this.buf.length) {
          return { consumed: i - offset, done: true };
        }
        this.buf[this.idx++] = b;
      } else if (this.lastCnt === 4) {
        if (this.idx + 1 >= this.buf.length) {
          return { consumed: i - offset, done: true };
        }
        this.buf[this.idx++] = b;
        this.buf[this.idx++] = 0;
      } else if (this.lastCnt < 256) {
        this.buf[this.idx - 1]++;
      } else {
        if (this.idx >= this.buf.length) {
          return { consumed: i - offset, done: true };
        }
        this.lastCnt = 1;
        this.buf[this.idx++] = b;
      }
      this.lastVal = b;
    }
    return { consumed: data.length - offset, done: false };
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.idx);
  }
}

// rotationOrder returns the start indices of buf's cyclic rotations in
// sorted order, equal rotations by descending start index (see the file
// header for why that is dsnet's BWT order). Prefix doubling with radix
// (counting) sort; stops when every rotation has its own rank or when
// the rank partition stops refining, which means the rotations left in
// each class are identical.
function rotationOrder(buf: Uint8Array): Int32Array {
  const n = buf.length;
  const sa = new Int32Array(n);
  const rank = new Int32Array(n);
  const tmp = new Int32Array(n);
  const seen = new Array<boolean>(256).fill(false);
  for (let i = 0; i < n; i++) {
    sa[i] = i;
    rank[i] = buf[i];
    seen[buf[i]] = true;
  }
  let distinct = 0;
  for (const b of seen) {
    if (b) distinct++;
  }
  let prevR = distinct - 1;
  let maxRank = 255;
  const sa2 = new Int32Array(n);
  const cnt = new Int32Array(n + 256);
  // Counting sort of sa by key(i) = rank[(i + k) % n] + 1 (k < n).
  const countingSort = (k: number): void => {
    cnt.fill(0, 0, maxRank + 2);
    for (let i = 0; i < n; i++) {
      const idx = sa[i];
      cnt[rank[idx + k < n ? idx + k : idx + k - n] + 1]++;
    }
    let sum = 0;
    for (let i = 0; i <= maxRank + 1; i++) {
      const c = cnt[i];
      cnt[i] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const idx = sa[i];
      sa2[cnt[rank[idx + k < n ? idx + k : idx + k - n] + 1]++] = idx;
    }
    sa.set(sa2);
  };
  for (let k = 1; k < n; k <<= 1) {
    // Sort by (rank[i], rank[i + k]): second key first, then first key
    // (k = 0 key is rank[i] + 1, order-equivalent to rank[i]).
    countingSort(k);
    countingSort(0);
    tmp[sa[0]] = 0;
    let r = 0;
    for (let i = 1; i < n; i++) {
      const cur = sa[i];
      const prev = sa[i - 1];
      if (
        rank[cur] !== rank[prev] ||
        rank[cur + k < n ? cur + k : cur + k - n] !==
          rank[prev + k < n ? prev + k : prev + k - n]
      ) {
        r++;
      }
      tmp[cur] = r;
    }
    rank.set(tmp);
    maxRank = r;
    if (r === n - 1 || r === prevR) {
      break;
    }
    prevR = r;
  }
  // Final order by rank, equal ranks by descending start index: stable
  // counting sort by rank over indices in descending order.
  for (let i = 0; i < n; i++) {
    sa[i] = n - 1 - i;
  }
  cnt.fill(0, 0, maxRank + 1);
  for (let i = 0; i < n; i++) {
    cnt[rank[i]]++;
  }
  let sum = 0;
  for (let i = 0; i <= maxRank; i++) {
    const c = cnt[i];
    cnt[i] = sum;
    sum += c;
  }
  for (let i = 0; i < n; i++) {
    const idx = sa[i];
    sa2[cnt[rank[idx]]++] = idx;
  }
  return sa2;
}

// burrowsWheelerEncode transforms buf in place and returns the origin
// pointer.
function burrowsWheelerEncode(buf: Uint8Array): number {
  const n = buf.length;
  if (n === 0) {
    return -1;
  }
  const order = rotationOrder(buf);
  const out = new Uint8Array(n);
  let ptr = 0;
  for (let j = 0; j < n; j++) {
    const i = order[j];
    if (i === 0) {
      ptr = j;
    }
    out[j] = buf[i === 0 ? n - 1 : i - 1];
  }
  buf.set(out);
  return ptr;
}

// moveToFrontEncode is the MTF transform with RLE2 augmentation: runs of
// front-of-dict symbols become RUNA/RUNB (0/1) symbols encoding the run
// length, other symbols are emitted as dict index + 1.
function moveToFrontEncode(dict: Uint8Array, vals: Uint8Array): number[] {
  const syms: number[] = [];
  let lastNum = 0;
  for (let v = 0; v < vals.length; v++) {
    const val = vals[v];
    let idx = 0;
    for (let di = 0; di < dict.length; di++) {
      if (dict[di] === val) {
        idx = di;
        break;
      }
    }
    dict.copyWithin(1, 0, idx);
    dict[0] = val;
    if (idx === 0) {
      lastNum++;
      continue;
    }
    if (lastNum > 0) {
      for (let rc = lastNum + 1; rc !== 1; rc >>= 1) {
        syms.push(rc & 1);
      }
      lastNum = 0;
    }
    syms.push(idx + 1);
  }
  if (lastNum > 0) {
    for (let rc = lastNum + 1; rc !== 1; rc >>= 1) {
      syms.push(rc & 1);
    }
  }
  return syms;
}

interface PrefixCode {
  sym: number;
  cnt: number;
  len: number;
  val: number;
}

// generateLengths assigns code lengths by the two-queue Huffman
// algorithm over codes sorted ascending by count (ties by symbol), then
// applies dsnet's tree-rotation fix-up if any length exceeds maxBits.
// Codes stay sorted by count.
function generateLengths(codes: PrefixCode[], maxBits: number): void {
  if (codes.length <= 1) {
    if (codes.length === 1) {
      codes[0].len = 0;
    }
    return;
  }
  interface Node {
    cnt: number;
    n0: number;
    n1: number;
    c0: PrefixCode | null;
    c1: PrefixCode | null;
  }
  const nodes: Node[] = [];
  let freqIdx = 0;
  let nodeIdx = 0;
  while (codes.length - freqIdx + (nodes.length - nodeIdx) > 1) {
    const node: Node = { cnt: 0, n0: -1, n1: -1, c0: null, c1: null };
    for (const side of [0, 1] as const) {
      if (
        nodeIdx >= nodes.length ||
        (freqIdx < codes.length && codes[freqIdx].cnt <= nodes[nodeIdx].cnt)
      ) {
        const c = codes[freqIdx++];
        node.cnt += c.cnt;
        if (side === 0) node.c0 = c;
        else node.c1 = c;
      } else {
        node.cnt += nodes[nodeIdx].cnt;
        if (side === 0) node.n0 = nodeIdx;
        else node.n1 = nodeIdx;
        nodeIdx++;
      }
    }
    nodes.push(node);
  }
  const rootIdx = nodeIdx;
  let fixBits = false;
  const explore = (idx: number, depth: number): void => {
    const node = nodes[idx];
    if (node.c0 === null) {
      explore(node.n0, depth + 1);
    } else {
      fixBits = fixBits || depth > maxBits;
      node.c0.len = depth;
    }
    if (node.c1 === null) {
      explore(node.n1, depth + 1);
    } else {
      fixBits = fixBits || depth > maxBits;
      node.c1.len = depth;
    }
  };
  explore(rootIdx, 1);
  if (!fixBits) {
    return;
  }
  // Histogram of lengths, then rotate until the largest is <= maxBits.
  const symBits: number[] = [];
  for (const c of codes) {
    while (c.len >= symBits.length) {
      symBits.push(0);
    }
    symBits[c.len]++;
  }
  const treeRotate = (nb: number): void => {
    if (symBits[nb - 1] === 0) {
      treeRotate(nb - 1);
    }
    symBits[nb - 1] -= 1;
    symBits[nb] += 3;
    symBits[nb + 1] -= 2;
  };
  for (let i = symBits.length - 1; i > maxBits; i--) {
    while (symBits[i] > 0) {
      treeRotate(i - 1);
    }
  }
  // Codes are sorted ascending by count; the shortest lengths go to the
  // most frequent symbols, assigned from the back.
  let end = codes.length;
  for (let nb = 0; nb < symBits.length; nb++) {
    const cnt = symBits[nb];
    if (cnt > 0) {
      const pos = end - cnt;
      for (let i = pos; i < end; i++) {
        codes[i].len = nb;
      }
      end = pos;
    }
  }
}

// generatePrefixes assigns canonical code values (MSB-first) from the
// lengths of codes sorted ascending by symbol.
function generatePrefixes(codes: PrefixCode[]): void {
  if (codes.length <= 1) {
    if (codes.length === 1) {
      codes[0].val = 0;
    }
    return;
  }
  let minBits = codes[0].len;
  let maxBits = codes[0].len;
  const bitCnts = new Array<number>(maxPrefixBits + 1).fill(0);
  for (const c of codes) {
    if (c.len < minBits) minBits = c.len;
    if (c.len > maxBits) maxBits = c.len;
    bitCnts[c.len]++;
  }
  const nextCodes = new Array<number>(maxPrefixBits + 1).fill(0);
  let code = 0;
  for (let i = minBits; i <= maxBits; i++) {
    code <<= 1;
    nextCodes[i] = code;
    code += bitCnts[i];
  }
  for (const c of codes) {
    c.val = nextCodes[c.len]++;
  }
}

class Bzip2Writer {
  private wr = new BitWriter();
  private wrHdr = false;
  private blkCrc = 0;
  private endCrc = 0;
  private crc = 0;
  private rle = new RunLengthEncoding();

  write(data: Uint8Array): void {
    let pos = 0;
    for (;;) {
      const { consumed } = this.rle.write(data, pos);
      this.crc = updateCrc(this.crc, data.subarray(pos, pos + consumed));
      pos += consumed;
      if (pos >= data.length) {
        return;
      }
      this.flush();
    }
  }

  private writeHeader(): void {
    if (!this.wrHdr) {
      this.wr.writeBitsBE(hdrMagic, 16);
      this.wr.writeBitsBE(0x68, 8); // 'h'
      this.wr.writeBitsBE(0x30 + level, 8); // '0' + level
      this.wrHdr = true;
    }
  }

  private flush(): void {
    const vals = this.rle.bytes();
    if (vals.length === 0) {
      return;
    }
    this.writeHeader();
    this.encodeBlock(new Uint8Array(vals));
    this.endCrc = (((this.endCrc << 1) | (this.endCrc >>> 31)) ^ this.blkCrc) >>> 0;
    this.blkCrc = 0;
    this.rle.init();
  }

  close(): Uint8Array {
    this.flush();
    this.writeHeader();
    this.wr.writeBitsBE(endMagic, 48);
    this.wr.writeBitsBE(this.endCrc, 32);
    return this.wr.finish();
  }

  private encodeBlock(buf: Uint8Array): void {
    this.blkCrc = this.crc;
    this.wr.writeBitsBE(blkMagic, 48);
    this.wr.writeBitsBE(this.blkCrc, 32);
    this.wr.writeBitsBE(0, 1); // not randomized
    this.crc = 0;

    const ptr = burrowsWheelerEncode(buf);
    this.wr.writeBitsBE(ptr, 24);

    const dictMap = new Array<boolean>(256).fill(false);
    for (const c of buf) {
      dictMap[c] = true;
    }
    const dict: number[] = [];
    const bmapLo = new Array<number>(16).fill(0);
    let bmapHi = 0;
    for (let i = 0; i < 256; i++) {
      if (dictMap[i]) {
        dict.push(i);
        bmapHi |= 1 << (i >> 4);
        bmapLo[i >> 4] |= 1 << (i & 0xf);
      }
    }
    this.wr.writeBitsLSB(bmapHi, 16);
    for (const m of bmapLo) {
      if (m > 0) {
        this.wr.writeBitsLSB(m, 16);
      }
    }

    const syms = moveToFrontEncode(new Uint8Array(dict), buf);
    this.encodePrefix(syms, dict.length);
  }

  private encodePrefix(syms: number[], dictLen: number): void {
    const numSyms = dictLen + 2; // RUNA, RUNB, dict symbols, EOB
    syms.push(numSyms - 1); // EOB marker

    let numTrees = maxNumTrees;
    const limits = [200, 600, 1200, 2400];
    for (let i = 0; i < limits.length; i++) {
      if (syms.length < limits[i]) {
        numTrees = minNumTrees + i;
        break;
      }
    }
    const numSels = Math.floor((syms.length + numBlockSyms - 1) / numBlockSyms);
    const treeSels = new Uint8Array(numSels);
    for (let i = 0; i < numSels; i++) {
      treeSels[i] = i % numTrees;
    }

    const codes2d: PrefixCode[][] = [];
    for (let i = 0; i < numTrees; i++) {
      const pc: PrefixCode[] = [];
      for (let j = 0; j < numSyms; j++) {
        pc.push({ sym: j, cnt: 0, len: 0, val: 0 });
      }
      codes2d.push(pc);
    }
    let blkLen = 0;
    let selIdx = 0;
    let codes: PrefixCode[] = codes2d[0];
    for (const sym of syms) {
      if (blkLen === 0) {
        blkLen = numBlockSyms;
        codes = codes2d[treeSels[selIdx++]];
      }
      blkLen--;
      codes[sym].cnt++;
    }
    for (let i = 0; i < numTrees; i++) {
      const pc = codes2d[i];
      pc.sort((a, b) => a.cnt - b.cnt || a.sym - b.sym); // SortByCount
      generateLengths(pc, maxPrefixBits);
      pc.sort((a, b) => a.sym - b.sym); // SortBySymbol
    }

    this.wr.writeBitsBE(numTrees, 3);
    this.wr.writeBitsBE(numSels, 15);
    // Selector MTF over the identity dict, unary coded: value v is
    // v one-bits followed by a zero bit.
    const selDict: number[] = [];
    for (let i = 0; i < 256; i++) {
      selDict.push(i);
    }
    for (let i = 0; i < numSels; i++) {
      const val = treeSels[i];
      let idx = 0;
      for (let di = 0; di < selDict.length; di++) {
        if (selDict[di] === val) {
          idx = di;
          break;
        }
      }
      selDict.copyWithin(1, 0, idx);
      selDict[0] = val;
      for (let b = 0; b < idx; b++) {
        this.wr.writeBitsLSB(1, 1);
      }
      this.wr.writeBitsLSB(0, 1);
    }
    // Code lengths per tree, delta coded from a 5-bit starting length.
    for (let i = 0; i < numTrees; i++) {
      const pc = codes2d[i];
      generatePrefixes(pc);
      let clen = pc[0].len;
      this.wr.writeBitsBE(clen, 5);
      for (const c of pc) {
        while (c.len < clen) {
          this.wr.writeBitsLSB(3, 2); // "11": decrement
          clen--;
        }
        while (c.len > clen) {
          this.wr.writeBitsLSB(1, 2); // "10": increment
          clen++;
        }
        this.wr.writeBitsLSB(0, 1);
      }
    }
    blkLen = 0;
    selIdx = 0;
    codes = codes2d[0];
    for (const sym of syms) {
      if (blkLen === 0) {
        blkLen = numBlockSyms;
        codes = codes2d[treeSels[selIdx++]];
      }
      blkLen--;
      const c = codes[sym];
      this.wr.writeBitsBE(c.val, c.len);
    }
  }
}

// compressBzip2 writes one bzip2 stream at level 9, like bsdiff.c does.
// The standard library only decompresses bzip2, hence the dependency in
// Go; here the codec is ported (see file header).
export function compressBzip2(data: Uint8Array): Uint8Array {
  const w = new Bzip2Writer();
  w.write(data);
  return w.close();
}

// ---- Decompression: Go standard library compress/bzip2 semantics ----

// errEof mirrors io.EOF; errUnexpectedEof mirrors io.ErrUnexpectedEOF.
export const errEof = new PortError("EOF", { code: "EOF" });
const errUnexpectedEof = new PortError("unexpected EOF", { code: "ErrUnexpectedEOF" });

function structuralError(msg: string): PortError {
  return new PortError("bzip2 data invalid: " + msg);
}

// BitReader is a bit position over the input. The standard library
// buffers up to a few bytes in a uint64 and, on a failed fill, keeps
// the buffered bits for later reads; a bit position exposes the same
// next bits in the same order, and the one place the buffering could
// differ (raw byte reads after alignment) is only reached after
// successful reads, where less than a byte is buffered. Error timing
// matches: a read that cannot be satisfied sets errUnexpectedEof and
// returns 0 without consuming.
class BitReader {
  private bytePos = 0;
  private bitPos = 0; // bits already consumed in data[bytePos], 0..7
  err: PortError | null = null;
  private data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  // readByteRaw reads the next underlying byte; the caller aligns to a
  // byte boundary first. Null at end of input (io.EOF).
  readByteRaw(): number | null {
    if (this.bytePos >= this.data.length) {
      return null;
    }
    return this.data[this.bytePos++];
  }

  alignToByte(): void {
    if (this.bitPos !== 0) {
      this.bitPos = 0;
      this.bytePos++;
    }
  }

  readBitValue(): number {
    if (this.bytePos >= this.data.length) {
      this.err = errUnexpectedEof;
      return 0;
    }
    const bit = (this.data[this.bytePos] >> (7 - this.bitPos)) & 1;
    this.bitPos++;
    if (this.bitPos === 8) {
      this.bitPos = 0;
      this.bytePos++;
    }
    return bit;
  }

  readBits64(req: number): number {
    const remaining = (this.data.length - this.bytePos) * 8 - this.bitPos;
    if (remaining < req) {
      this.err = errUnexpectedEof;
      return 0;
    }
    let result = 0;
    for (let i = 0; i < req; i++) {
      result = result * 2 + this.readBitValue();
    }
    return result;
  }

  readBits(req: number): number {
    return this.readBits64(req);
  }

  readBit(): boolean {
    return this.readBits(1) !== 0;
  }
}

interface HuffmanNode {
  left: number;
  right: number;
  leftValue: number;
  rightValue: number;
}

const invalidNodeValue = 0xffff;

class HuffmanTree {
  nodes: HuffmanNode[] = [];
  nextNode = 0;

  decode(br: BitReader): number {
    let nodeIndex = 0;
    for (;;) {
      const node = this.nodes[nodeIndex];
      const bit = br.readBitValue();
      nodeIndex = bit === 1 ? node.left : node.right;
      if (nodeIndex === invalidNodeValue) {
        return bit === 1 ? node.leftValue : node.rightValue;
      }
    }
  }
}

interface HuffmanCode {
  code: number;
  codeLen: number;
  value: number;
}

function buildHuffmanNode(
  t: HuffmanTree,
  codes: HuffmanCode[],
  level: number,
): { nodeIndex: number; err: PortError | null } {
  const test = 1 << (31 - level);
  let firstRightIndex = codes.length;
  for (let i = 0; i < codes.length; i++) {
    if ((codes[i].code & test) !== 0) {
      firstRightIndex = i;
      break;
    }
  }
  const left = codes.slice(0, firstRightIndex);
  const right = codes.slice(firstRightIndex);
  if (left.length === 0 || right.length === 0) {
    // A superfluous level, observed in the wild; handled like the
    // standard library.
    if (codes.length < 2) {
      return { nodeIndex: 0, err: structuralError("empty Huffman tree") };
    }
    if (level === 31) {
      return { nodeIndex: 0, err: structuralError("equal symbols in Huffman tree") };
    }
    return buildHuffmanNode(t, left.length === 0 ? right : left, level + 1);
  }
  const nodeIndex = t.nextNode;
  const node = t.nodes[t.nextNode++];
  if (left.length === 1) {
    node.left = invalidNodeValue;
    node.leftValue = left[0].value;
  } else {
    const res = buildHuffmanNode(t, left, level + 1);
    if (res.err !== null) return res;
    node.left = res.nodeIndex;
  }
  if (right.length === 1) {
    node.right = invalidNodeValue;
    node.rightValue = right[0].value;
  } else {
    const res = buildHuffmanNode(t, right, level + 1);
    if (res.err !== null) return res;
    node.right = res.nodeIndex;
  }
  return { nodeIndex, err: null };
}

function newHuffmanTree(lengths: Uint8Array): { tree: HuffmanTree; err: PortError | null } {
  const pairs: { value: number; length: number }[] = [];
  for (let i = 0; i < lengths.length; i++) {
    pairs.push({ value: i, length: lengths[i] });
  }
  pairs.sort((a, b) => a.length - b.length || a.value - b.value);
  // Assign codes from the longest length down, packed at the MSB end.
  let code = 0;
  let length = 32;
  const codes: HuffmanCode[] = new Array<HuffmanCode>(lengths.length);
  for (let i = pairs.length - 1; i >= 0; i--) {
    if (length > pairs[i].length) {
      length = pairs[i].length;
    }
    codes[i] = { code, codeLen: length, value: pairs[i].value };
    code = (code + 2 ** (32 - length)) >>> 0;
  }
  // The standard library's sort here is unstable; this one is stable
  // (see the degenerate-tree divergence in the file header).
  codes.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const t = new HuffmanTree();
  t.nodes = [];
  for (let i = 0; i < codes.length; i++) {
    t.nodes.push({ left: 0, right: 0, leftValue: 0, rightValue: 0 });
  }
  const res = buildHuffmanNode(t, codes, 0);
  return { tree: t, err: res.err };
}

class MoveToFrontDecoder {
  private list: Uint8Array;

  constructor(list: Uint8Array) {
    this.list = list;
  }

  decode(n: number): number {
    const b = this.list[n];
    this.list.copyWithin(1, 0, n);
    this.list[0] = b;
    return b;
  }

  first(): number {
    return this.list[0];
  }
}

// Bzip2Reader mirrors the standard library reader: read returns the
// number of bytes filled and an error (errEof at end of stream), with
// the standard library's lazy checksum verification and error
// precedence. A read may return both n > 0 and an error.
export class Bzip2Reader {
  private br: BitReader;
  private fileCrc = 0;
  private blockCrc = 0;
  private wantBlockCrc = 0;
  private setupDone = false;
  private eof = false;
  private blockSizeBytes = 0;
  private c = new Uint32Array(256);
  private tt = new Uint32Array(0);
  private tPos = 0;
  private preRle: Uint32Array = new Uint32Array(0);
  private preRleUsed = 0;
  private lastByte = 0;
  private byteRepeats = 0;
  private repeats = 0;

  constructor(data: Uint8Array) {
    this.br = new BitReader(data);
  }

  private setup(needMagic: boolean): PortError | null {
    const br = this.br;
    if (needMagic) {
      if (br.readBits(16) !== hdrMagic) {
        return structuralError("bad magic value");
      }
    }
    if (br.readBits(8) !== 0x68) {
      return structuralError("non-Huffman entropy encoding");
    }
    const lvl = br.readBits(8);
    if (lvl < 0x31 || lvl > 0x39) {
      return structuralError("invalid compression level");
    }
    this.fileCrc = 0;
    this.blockSizeBytes = 100 * 1000 * (lvl - 0x30);
    if (this.blockSizeBytes > this.tt.length) {
      this.tt = new Uint32Array(this.blockSizeBytes);
    }
    return null;
  }

  read(buf: Uint8Array): { n: number; err: PortError | null } {
    if (this.eof) {
      return { n: 0, err: errEof };
    }
    if (!this.setupDone) {
      let err = this.setup(true);
      if (this.br.err !== null) {
        err = this.br.err;
      }
      if (err !== null) {
        return { n: 0, err };
      }
      this.setupDone = true;
    }
    const res = this.readInternal(buf);
    if (this.br.err !== null) {
      res.err = this.br.err;
    }
    return res;
  }

  private readFromBlock(buf: Uint8Array): number {
    let n = 0;
    while ((this.repeats > 0 || this.preRleUsed < this.preRle.length) && n < buf.length) {
      if (this.repeats > 0) {
        buf[n++] = this.lastByte;
        this.repeats--;
        if (this.repeats === 0) {
          this.lastByte = -1;
        }
        continue;
      }
      this.tPos = this.preRle[this.tPos];
      const b = this.tPos & 0xff;
      this.tPos >>= 8;
      this.preRleUsed++;
      if (this.byteRepeats === 3) {
        this.repeats = b;
        this.byteRepeats = 0;
        continue;
      }
      if (this.lastByte === b) {
        this.byteRepeats++;
      } else {
        this.byteRepeats = 0;
      }
      this.lastByte = b;
      buf[n++] = b;
    }
    return n;
  }

  private readInternal(buf: Uint8Array): { n: number; err: PortError | null } {
    for (;;) {
      const n = this.readFromBlock(buf);
      if (n > 0 || buf.length === 0) {
        this.blockCrc = updateCrc(this.blockCrc, buf.subarray(0, n));
        return { n, err: null };
      }
      // End of block. Check CRC.
      if (this.blockCrc !== this.wantBlockCrc) {
        this.br.err = structuralError("block checksum mismatch");
        return { n: 0, err: this.br.err };
      }
      const br = this.br;
      const magic = br.readBits64(48);
      if (magic === blkMagic) {
        const err = this.readBlock();
        if (err !== null) {
          return { n: 0, err };
        }
      } else if (magic === endMagic) {
        const wantFileCrc = br.readBits64(32) >>> 0;
        if (br.err !== null) {
          return { n: 0, err: br.err };
        }
        if (this.fileCrc !== wantFileCrc) {
          br.err = structuralError("file checksum mismatch");
          return { n: 0, err: br.err };
        }
        // Skip to the byte boundary; a concatenated file would start
        // with "BZ".
        br.alignToByte();
        const b = br.readByteRaw();
        if (b === null) {
          br.err = errEof;
          this.eof = true;
          return { n: 0, err: errEof };
        }
        const z = br.readByteRaw();
        if (z === null) {
          br.err = errUnexpectedEof;
          return { n: 0, err: errUnexpectedEof };
        }
        if (b !== 0x42 || z !== 0x5a) {
          return { n: 0, err: structuralError("bad magic value in continuation file") };
        }
        const err = this.setup(false);
        if (err !== null) {
          return { n: 0, err };
        }
      } else {
        return { n: 0, err: structuralError("bad magic value found") };
      }
    }
  }

  private readBlock(): PortError | null {
    const br = this.br;
    this.wantBlockCrc = br.readBits64(32) >>> 0;
    this.blockCrc = 0;
    this.fileCrc =
      (((this.fileCrc << 1) | (this.fileCrc >>> 31)) ^ this.wantBlockCrc) >>> 0;
    if (br.readBits(1) !== 0) {
      return structuralError("deprecated randomized files");
    }
    const origPtr = br.readBits(24);

    const symbolRangeUsedBitmap = br.readBits(16);
    const symbolPresent = new Array<boolean>(256).fill(false);
    let numSymbols = 0;
    for (let symRange = 0; symRange < 16; symRange++) {
      if ((symbolRangeUsedBitmap & (1 << (15 - symRange))) !== 0) {
        const bits = br.readBits(16);
        for (let symbol = 0; symbol < 16; symbol++) {
          if ((bits & (1 << (15 - symbol))) !== 0) {
            symbolPresent[16 * symRange + symbol] = true;
            numSymbols++;
          }
        }
      }
    }
    if (numSymbols === 0) {
      return structuralError("no symbols in input");
    }
    const numHuffmanTrees = br.readBits(3);
    if (numHuffmanTrees < 2 || numHuffmanTrees > 6) {
      return structuralError("invalid number of Huffman trees");
    }
    const numSelectors = br.readBits(15);
    const treeIndexes = new Uint8Array(numSelectors);
    const mtfTreeList = new Uint8Array(numHuffmanTrees);
    for (let i = 0; i < numHuffmanTrees; i++) {
      mtfTreeList[i] = i;
    }
    const mtfTreeDecoder = new MoveToFrontDecoder(mtfTreeList);
    for (let i = 0; i < numSelectors; i++) {
      let c = 0;
      for (;;) {
        if (br.readBits(1) === 0) {
          break;
        }
        c++;
      }
      if (c >= numHuffmanTrees) {
        return structuralError("tree index too large");
      }
      treeIndexes[i] = mtfTreeDecoder.decode(c);
    }
    const symbols = new Uint8Array(numSymbols);
    let nextSymbol = 0;
    for (let i = 0; i < 256; i++) {
      if (symbolPresent[i]) {
        symbols[nextSymbol++] = i;
      }
    }
    const mtf = new MoveToFrontDecoder(symbols);
    numSymbols += 2; // RUNA and RUNB
    const huffmanTrees: HuffmanTree[] = [];
    const lengths = new Uint8Array(numSymbols);
    for (let i = 0; i < numHuffmanTrees; i++) {
      let length = br.readBits(5);
      for (let j = 0; j < numSymbols; j++) {
        for (;;) {
          if (length < 1 || length > 20) {
            return structuralError("Huffman length out of range");
          }
          if (!br.readBit()) {
            break;
          }
          if (br.readBit()) {
            length--;
          } else {
            length++;
          }
        }
        lengths[j] = length;
      }
      const { tree, err } = newHuffmanTree(lengths);
      if (err !== null) {
        return err;
      }
      huffmanTrees.push(tree);
    }

    let selectorIndex = 1;
    if (treeIndexes.length === 0) {
      return structuralError("no tree selectors given");
    }
    if (treeIndexes[0] >= huffmanTrees.length) {
      return structuralError("tree selector out of range");
    }
    let currentHuffmanTree = huffmanTrees[treeIndexes[0]];
    let bufIndex = 0;
    let repeat = 0;
    let repeatPower = 0;
    this.c.fill(0);
    let decoded = 0;
    for (;;) {
      if (decoded === 50) {
        if (selectorIndex >= numSelectors) {
          return structuralError("insufficient selector indices for number of symbols");
        }
        if (treeIndexes[selectorIndex] >= huffmanTrees.length) {
          return structuralError("tree selector out of range");
        }
        currentHuffmanTree = huffmanTrees[treeIndexes[selectorIndex]];
        selectorIndex++;
        decoded = 0;
      }
      const v = currentHuffmanTree.decode(br);
      decoded++;
      if (v < 2) {
        if (repeat === 0) {
          repeatPower = 1;
        }
        repeat += repeatPower << v;
        repeatPower <<= 1;
        if (repeat > 2 * 1024 * 1024) {
          return structuralError("repeat count too large");
        }
        continue;
      }
      if (repeat > 0) {
        if (repeat > this.blockSizeBytes - bufIndex) {
          return structuralError("repeats past end of block");
        }
        for (let i = 0; i < repeat; i++) {
          const b = mtf.first();
          this.tt[bufIndex] = b;
          this.c[b]++;
          bufIndex++;
        }
        repeat = 0;
      }
      if (v === numSymbols - 1) {
        break; // EOF symbol
      }
      const b = mtf.decode(v - 1);
      if (bufIndex >= this.blockSizeBytes) {
        return structuralError("data exceeds block size");
      }
      this.tt[bufIndex] = b;
      this.c[b]++;
      bufIndex++;
    }
    if (origPtr >= bufIndex) {
      return structuralError("origPtr out of bounds");
    }
    this.preRle = this.tt.subarray(0, bufIndex);
    this.preRleUsed = 0;
    this.tPos = inverseBwt(this.preRle, origPtr, this.c);
    this.lastByte = -1;
    this.byteRepeats = 0;
    this.repeats = 0;
    return null;
  }
}

function inverseBwt(tt: Uint32Array, origPtr: number, c: Uint32Array): number {
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    sum += c[i];
    c[i] = sum - c[i];
  }
  for (let i = 0; i < tt.length; i++) {
    const b = tt[i] & 0xff;
    tt[c[b]] |= i << 8;
    c[b]++;
  }
  return tt[origPtr] >>> 8;
}
