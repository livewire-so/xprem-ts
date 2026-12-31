// Stage-3 probe 4 (local part): JS transliteration of the production
// patch path -- internal/bsdiff/bsdiff.go diff() + sparse.go
// newKgramIndex/search (NOT qsufsort/DiffReference, which production
// never calls). Validated against the repo golden: decompressed
// control/diff/extra blocks must equal testdata/v1-to-v2.sparse.patch
// blocks byte-for-byte (the same requireSameBlocks contract the Go
// test pins). bzip2 is the system CLI at level 9 as a codec stand-in:
// it proves block content and patch size class, not that a JS/WASM
// bzip2 encoder exists with matching bytes or CPU (see probes.md).
// Also measures the 1.7 MB fixture bundle pair and applies every
// produced patch back in JS.
//
// Run: node scripts/porting/pilot/probe-bsdiff.mjs
//      bun  scripts/porting/pilot/probe-bsdiff.mjs

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

// --- sparse.go transliteration -------------------------------------------
const KGRAM = 16, STEP = 8, MAX_CHAIN = 32;
const MASK64 = (1n << 64n) - 1n;
function hash64(b, off) {
  const dv = new DataView(b.buffer, b.byteOffset + off, KGRAM);
  let h = (dv.getBigUint64(0, true) * 0x9E3779B97F4A7C15n) & MASK64;
  h ^= (dv.getBigUint64(KGRAM - 8, true) * 0xC2B2AE3D27D4EB4Fn) & MASK64;
  h = (h * 0x9E3779B97F4A7C15n) & MASK64;
  return h;
}
function matchlen(a, aOff, b, bOff) {
  const n = Math.min(a.length - aOff, b.length - bOff);
  let i = 0;
  while (i < n && a[aOff + i] === b[bOff + i]) i++;
  return i;
}
function newKgramIndex(old) {
  const n = old.length >= KGRAM ? Math.floor((old.length - KGRAM) / STEP) + 1 : 0;
  let bits = 8;
  while ((1 << bits) < n) bits++;
  const shift = BigInt(64 - bits);
  const start = new Int32Array((1 << bits) + 1);
  const pos = new Int32Array(n);
  for (let i = 0; i < n; i++) start[Number(hash64(old, i * STEP) >> shift) + 1]++;
  for (let h = 1; h < start.length; h++) start[h] += start[h - 1];
  for (let i = 0; i < n; i++) {
    const h = Number(hash64(old, i * STEP) >> shift);
    pos[start[h]] = i * STEP;
    start[h]++;
  }
  start.copyWithin(1, 0, start.length - 1);
  start[0] = 0;
  return { old, start, pos, shift };
}
function search(x, nw, nwOff, expect) {
  const old = x.old;
  let pos = 0, length = 0;
  if (expect >= 0 && expect < old.length) {
    pos = expect; length = matchlen(old, expect, nw, nwOff);
  }
  for (let j = 0; j < STEP && j + KGRAM <= nw.length - nwOff; j++) {
    const h = Number(hash64(nw, nwOff + j) >> x.shift);
    const lo = x.start[h], hi = x.start[h + 1];
    const want = expect + j;
    let l = lo, r = hi;
    while (l < r) {
      const m = l + ((r - l) >> 1);
      if (x.pos[m] < want) l = m + 1; else r = m;
    }
    l--;
    for (let cnt = 0; cnt < MAX_CHAIN && (l >= lo || r < hi); cnt++) {
      let p;
      if (r >= hi || (l >= lo && want - x.pos[l] <= x.pos[r] - want)) { p = x.pos[l]; l--; }
      else { p = x.pos[r]; r++; }
      const q = p - j;
      if (q < 0 || q + length > old.length ||
          (length > 0 && old[q + length - 1] !== nw[nwOff + length - 1])) continue;
      const m = matchlen(old, q, nw, nwOff);
      if (m > length || (m === length && Math.abs(q - expect) < Math.abs(pos - expect))) {
        pos = q; length = m;
      }
    }
  }
  return [pos, length];
}

// --- bsdiff.go diff() transliteration ------------------------------------
function offtout(x, buf, off) {
  let y = x < 0 ? -x : x;
  for (let i = 0; i < 8; i++) { buf[off + i] = y % 256; y = Math.floor(y / 256); }
  if (x < 0) buf[off + 7] |= 0x80;
}
function diffBlocks(old, nw) {
  const idx = newKgramIndex(old);
  // Preallocated typed arrays, mirroring Go's make([]byte, 0, newsize):
  // plain JS number arrays cost ~8x and dominated RSS in the first run
  // (8 MiB input -> 210 MiB delta); this representation is the port rule.
  const db = new Uint8Array(nw.length), eb = new Uint8Array(nw.length), ctrl = [];
  let dbLen = 0, ebLen = 0;
  const oldsize = old.length, newsize = nw.length;
  let scan = 0, length = 0, pos = 0, lastscan = 0, lastpos = 0, lastoffset = 0;
  while (scan < newsize) {
    let oldscore = 0;
    scan += length;
    for (let scsc = scan; scan < newsize; scan++) {
      [pos, length] = search(idx, nw, scan, scan + lastoffset);
      for (; scsc < scan + length; scsc++) {
        if (scsc + lastoffset < oldsize && old[scsc + lastoffset] === nw[scsc]) oldscore++;
      }
      if ((length === oldscore && length !== 0) || length > oldscore + 8) break;
      if (scan + lastoffset < oldsize && old[scan + lastoffset] === nw[scan]) oldscore--;
    }
    if (length !== oldscore || scan === newsize) {
      let s = 0, sf = 0, lenf = 0;
      for (let i = 0; lastscan + i < scan && lastpos + i < oldsize;) {
        if (old[lastpos + i] === nw[lastscan + i]) s++;
        i++;
        if (s * 2 - i > sf * 2 - lenf) { sf = s; lenf = i; }
      }
      let lenb = 0;
      if (scan < newsize) {
        s = 0; let sb = 0;
        for (let i = 1; scan >= lastscan + i && pos >= i; i++) {
          if (old[pos - i] === nw[scan - i]) s++;
          if (s * 2 - i > sb * 2 - lenb) { sb = s; lenb = i; }
        }
      }
      if (lastscan + lenf > scan - lenb) {
        const overlap = (lastscan + lenf) - (scan - lenb);
        s = 0; let ss = 0, lens = 0;
        for (let i = 0; i < overlap; i++) {
          if (nw[lastscan + lenf - overlap + i] === old[lastpos + lenf - overlap + i]) s++;
          if (nw[scan - lenb + i] === old[pos - lenb + i]) s--;
          if (s > ss) { ss = s; lens = i + 1; }
        }
        lenf += lens - overlap;
        lenb -= lens;
      }
      for (let i = 0; i < lenf; i++) db[dbLen++] = (nw[lastscan + i] - old[lastpos + i]) & 0xff;
      for (let i = lastscan + lenf; i < scan - lenb; i++) eb[ebLen++] = nw[i];
      ctrl.push(lenf, (scan - lenb) - (lastscan + lenf), (pos - lenb) - (lastpos + lenf));
      lastscan = scan - lenb;
      lastpos = pos - lenb;
      lastoffset = pos - scan;
    }
  }
  const ctrlBytes = new Uint8Array(ctrl.length * 8);
  ctrl.forEach((v, i) => offtout(v, ctrlBytes, i * 8));
  return { ctrl: ctrlBytes, diff: db.subarray(0, dbLen), extra: eb.subarray(0, ebLen) };
}

// --- bzip2 via system CLI (codec stand-in only) ---------------------------
function bzip2(data, decompress = false) {
  const args = decompress ? ["-dc"] : ["-9", "-c"];
  const r = spawnSync("bzip2", args, { input: Buffer.from(data), maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`bzip2 ${args} failed: ${r.stderr}`);
  return new Uint8Array(r.stdout);
}
function makePatch(old, nw) {
  const tDiff = performance.now();
  const b = diffBlocks(old, nw);
  const diffMs = performance.now() - tDiff;
  const tBz = performance.now();
  const ctrlBz = bzip2(b.ctrl), diffBz = bzip2(b.diff), extraBz = bzip2(b.extra);
  const bzMs = performance.now() - tBz;
  const patch = new Uint8Array(32 + ctrlBz.length + diffBz.length + extraBz.length);
  patch.set(new TextEncoder().encode("BSDIFF40"), 0);
  offtout(ctrlBz.length, patch, 8);
  offtout(diffBz.length, patch, 16);
  offtout(nw.length, patch, 24);
  patch.set(ctrlBz, 32);
  patch.set(diffBz, 32 + ctrlBz.length);
  patch.set(extraBz, 32 + ctrlBz.length + diffBz.length);
  return { patch, blocks: b, diffMs, bzMs };
}
function offtin(buf, off) {
  let y = 0;
  for (let i = 7; i >= 0; i--) y = y * 256 + (i === 7 ? buf[off + i] & 0x7f : buf[off + i]);
  return buf[off + 7] & 0x80 ? -y : y;
}
function patchBlocks(patch) {
  const ctrlLen = offtin(patch, 8), diffLen = offtin(patch, 16);
  return {
    ctrl: bzip2(patch.subarray(32, 32 + ctrlLen), true),
    diff: bzip2(patch.subarray(32 + ctrlLen, 32 + ctrlLen + diffLen), true),
    extra: bzip2(patch.subarray(32 + ctrlLen + diffLen), true),
    newSize: offtin(patch, 24),
  };
}
function applyPatch(old, patch) {
  const { ctrl, diff, extra, newSize } = patchBlocks(patch);
  const out = new Uint8Array(newSize);
  let oldpos = 0, newpos = 0, ctrlpos = 0, diffpos = 0, extrapos = 0;
  while (newpos < newSize) {
    const x = offtin(ctrl, ctrlpos), y = offtin(ctrl, ctrlpos + 8), z = offtin(ctrl, ctrlpos + 16);
    ctrlpos += 24;
    for (let i = 0; i < x; i++) out[newpos + i] = (diff[diffpos + i] + (old[oldpos + i] ?? 0)) & 0xff;
    newpos += x; oldpos += x; diffpos += x;
    out.set(extra.subarray(extrapos, extrapos + y), newpos);
    newpos += y; extrapos += y; oldpos += z;
  }
  return out;
}
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// 1. Golden: v1 -> v2 blocks must equal the pinned sparse patch blocks.
const td = new URL("../../../internal/bsdiff/testdata/", import.meta.url);
const v1 = new Uint8Array(readFileSync(new URL("v1.hbc", td)));
const v2 = new Uint8Array(readFileSync(new URL("v2.hbc", td)));
const golden = new Uint8Array(readFileSync(new URL("v1-to-v2.sparse.patch", td)));
const g = makePatch(v1, v2);
const gb = patchBlocks(golden);
check("golden blocks byte-identical (ctrl/diff/extra)",
  eq(g.blocks.ctrl, gb.ctrl) && eq(g.blocks.diff, gb.diff) && eq(g.blocks.extra, gb.extra),
  `ctrl ${g.blocks.ctrl.length}B diff ${g.blocks.diff.length}B extra ${g.blocks.extra.length}B`);
check("golden patch applies back to v2", eq(applyPatch(v1, g.patch), v2),
  `js patch ${g.patch.length}B vs golden ${golden.length}B (bzip2 encoder bytes may differ)`);

// 2. Representative bundle pair: 1.7 MB Hermes fixtures.
const fixtureDir = readdirSync(td).find((d) => d.endsWith("-fixtures"));
const oldB = new Uint8Array(gunzipSync(readFileSync(new URL(`${fixtureDir}/old.hbc.gz`, td))));
const newB = new Uint8Array(gunzipSync(readFileSync(new URL(`${fixtureDir}/new.hbc.gz`, td))));
const theirs = readFileSync(new URL(`${fixtureDir}/test.patch`, td)).length;
const rss0 = process.memoryUsage().rss;
const t0 = performance.now();
const big = makePatch(oldB, newB);
const ms = performance.now() - t0;
const rss1 = process.memoryUsage().rss;
check("1.7MB fixture patch applies back", eq(applyPatch(oldB, big.patch), newB));
console.log(`INFO ${runtime}: old ${oldB.length}B new ${newB.length}B js patch ${big.patch.length}B ` +
  `(upstream test patch ${theirs}B) total ${ms.toFixed(0)}ms (diff ${big.diffMs.toFixed(0)}ms + bzip2-cli ${big.bzMs.toFixed(0)}ms) rss delta ${((rss1 - rss0) / 1048576).toFixed(1)}MiB`);

// 3. Synthetic stress: 8 MiB bundle-like data, scattered edits + insert.
let seed = 42;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const words = ["function", "return", "const", "require", "module", "exports", "class", "async", "await", "prototype"];
const mk = (n) => {
  const parts = [];
  let len = 0;
  while (len < n) { const w = words[Math.floor(rnd() * words.length)] + Math.floor(rnd() * 1000) + ";"; parts.push(w); len += w.length; }
  return new TextEncoder().encode(parts.join(""));
};
const sOld = mk(8 << 20);
const sNew = Uint8Array.from(sOld);
for (let i = 0; i < 2000; i++) sNew[Math.floor(rnd() * sNew.length)] ^= 0xff;
const rss2 = process.memoryUsage().rss;
const t1 = performance.now();
const stress = makePatch(sOld, sNew);
const ms2 = performance.now() - t1;
const rss3 = process.memoryUsage().rss;
check("8MiB synthetic patch applies back", eq(applyPatch(sOld, stress.patch), sNew));
console.log(`INFO ${runtime}: 8MiB synthetic patch ${stress.patch.length}B total ${ms2.toFixed(0)}ms (diff ${stress.diffMs.toFixed(0)}ms + bzip2-cli ${stress.bzMs.toFixed(0)}ms) ` +
  `rss delta ${((rss3 - rss2) / 1048576).toFixed(1)}MiB`);

const failed = results.filter((r) => !r.ok).length;
console.log(failed === 0
  ? `probe-bsdiff passed on ${runtime} (${results.length} checks)`
  : `probe-bsdiff FAILED on ${runtime} (${failed}/${results.length})`);
process.exit(failed === 0 ? 0 : 1);
