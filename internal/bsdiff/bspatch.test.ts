// Port of internal/bsdiff/bspatch_test.go. The Go fuzz targets become
// their seed corpora plus deterministic mutations of the seeds: every
// mutated patch either applies or throws errCorruptPatch, never
// another error and never a hang.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { diff, diffReference, headerSize, magic, offtout } from "./bsdiff.ts";
import { errCorruptPatch, patch } from "./bspatch.ts";
import { compressBzip2 } from "./bzip2.ts";
import { makeRng } from "./scenarios.test.ts";

function readTestdata(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`./testdata/${name}`, import.meta.url)));
}

function fixture(): { old: Uint8Array; new: Uint8Array; patch: Uint8Array } {
  return {
    old: readTestdata("v1.hbc"),
    new: readTestdata("v2.hbc"),
    patch: readTestdata("v1-to-v2.patch"),
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// buildPatch assembles a patch from raw (uncompressed) blocks.
function buildPatch(
  triples: [bigint, bigint, bigint][],
  diffBlock: Uint8Array,
  extra: Uint8Array,
  newSize: bigint,
): Uint8Array {
  const ctrl: number[] = [];
  const buf = new Uint8Array(8);
  for (const tr of triples) {
    for (const v of tr) {
      offtout(v, buf, 0);
      ctrl.push(...buf);
    }
  }
  const ctrlBz = compressBzip2(new Uint8Array(ctrl));
  const diffBz = compressBzip2(diffBlock);
  const extraBz = compressBzip2(extra);
  const header = new Uint8Array(24);
  offtout(BigInt(ctrlBz.length), header, 0);
  offtout(BigInt(diffBz.length), header, 8);
  offtout(newSize, header, 16);
  return concat([new TextEncoder().encode(magic), header, ctrlBz, diffBz, extraBz]);
}

function assertCorrupt(old: Uint8Array, patchBytes: Uint8Array): void {
  assert.throws(
    () => patch(old, patchBytes),
    (err: unknown) => err === errCorruptPatch,
  );
}

test("patch rejects corrupt headers", () => {
  const { old, patch: ref } = fixture();
  const withHeader = (offset: number, b: number): Uint8Array => {
    const p = new Uint8Array(ref);
    p[offset] = b;
    return p;
  };
  const cases: Record<string, Uint8Array> = {
    empty: new Uint8Array(0),
    "shorter than header": ref.subarray(0, 31),
    "bad magic": withHeader(0, 0x58),
    "negative ctrl length": withHeader(15, 0x80),
    "negative diff length": withHeader(23, 0x80),
    "negative new size": withHeader(31, 0x80),
    "ctrl length beyond patch": withHeader(10, 0xff),
    "diff length beyond patch": withHeader(18, 0xff),
    "new size above limit": withHeader(28, 0x7f),
    "truncated inside streams": ref.subarray(0, ref.length - 20),
    "new size larger than data": withHeader(25, 0x10),
  };
  for (const [name, patchBytes] of Object.entries(cases)) {
    try {
      assertCorrupt(old, patchBytes);
    } catch (err) {
      throw new Error(`case ${name}: ${String(err)}`);
    }
  }
});

test("patch rejects corrupt control blocks", () => {
  const old = new TextEncoder().encode("0123456789");
  const cases: Record<string, { triples: [bigint, bigint, bigint][]; newSize: bigint }> = {
    "copy past new size": { triples: [[20n, 0n, 0n]], newSize: 10n },
    "insert past new size": { triples: [[0n, 20n, 0n]], newSize: 10n },
    "negative copy": { triples: [[-1n, 0n, 0n]], newSize: 10n },
    "negative insert": { triples: [[0n, -1n, 0n]], newSize: 10n },
    "seek before old": { triples: [[5n, 0n, -6n], [5n, 0n, 0n]], newSize: 10n },
    "seek past old": { triples: [[5n, 0n, 6n], [5n, 0n, 0n]], newSize: 10n },
    "ctrl block too short": { triples: [[5n, 0n, 0n]], newSize: 10n },
  };
  for (const [name, tc] of Object.entries(cases)) {
    const patchBytes = buildPatch(tc.triples, new Uint8Array(20), new Uint8Array(20), tc.newSize);
    try {
      assertCorrupt(old, patchBytes);
    } catch (err) {
      throw new Error(`case ${name}: ${String(err)}`);
    }
  }
});

test("patch handcrafted control block", () => {
  const old = new TextEncoder().encode("hello world");
  // Copy "hello" as is, insert "!!", skip " ", then copy "world" with
  // +1 on the first byte.
  const patchBytes = buildPatch(
    [
      [5n, 2n, 1n],
      [5n, 0n, 0n],
    ],
    concat([new Uint8Array(5), new Uint8Array([1, 0, 0, 0, 0])]),
    new TextEncoder().encode("!!"),
    12n,
  );
  assert.equal(new TextDecoder().decode(patch(old, patchBytes)), "hello!!xorld");
});

// bspatch cannot know it was given the wrong base: the output is
// garbage, not an error. This is why callers must check the hash of
// the result.
test("patch on wrong base is silent", () => {
  const { old, new: newBytes, patch: ref } = fixture();
  const wrong = new Uint8Array(old);
  wrong[500] ^= 0xff;
  const got = patch(wrong, ref);
  assert.equal(got.length, newBytes.length);
  assert.notDeepEqual(got, newBytes);
});

test("fuzz seeds round-trip through both matchers", () => {
  const { old, new: newBytes } = fixture();
  const seeds: [Uint8Array, Uint8Array][] = [
    [old, newBytes],
    [new TextEncoder().encode("hello world"), new TextEncoder().encode("hello brave new world")],
    [new Uint8Array(0), new Uint8Array([0])],
    [new Uint8Array(100), new Uint8Array(101)],
  ];
  for (const [seedOld, seedNew] of seeds) {
    assert.deepEqual(patch(seedOld, diff(seedOld, seedNew)), seedNew);
    assert.deepEqual(patch(seedOld, diffReference(seedOld, seedNew)), seedNew);
  }
});

test("mutated patches only ever throw errCorruptPatch", () => {
  const { old, new: newBytes, patch: ref } = fixture();
  const rng = makeRng(11);
  const seeds = [ref, ref.subarray(0, headerSize), new TextEncoder().encode(magic)];
  for (const seed of seeds) {
    for (let trial = 0; trial < 300; trial++) {
      const mutated = new Uint8Array(seed);
      const flips = 1 + rng.intn(4);
      for (let i = 0; i < flips && mutated.length > 0; i++) {
        mutated[rng.intn(mutated.length)] ^= 1 + rng.intn(255);
      }
      const truncated =
        rng.intn(3) === 0 && mutated.length > 0
          ? mutated.subarray(0, rng.intn(mutated.length))
          : mutated;
      try {
        const got = patch(old, truncated);
        if (truncated.length === ref.length && truncated.every((b, i) => b === ref[i])) {
          assert.deepEqual(got, newBytes);
        }
      } catch (err) {
        assert.equal(err, errCorruptPatch, `trial ${trial}`);
      }
    }
  }
});

// A 140-byte patch whose control stream expands to two million zero
// triples (copy 0, insert 0, seek 0) with newSize 1: the loop can
// never make progress, and storing a segment per triple turned this
// into a memory/time bomb. It must fail closed as corrupt, fast,
// without retaining per-triple state.
test("patch rejects a zero-triple bomb from a tiny patch", () => {
  // compressBzip2(new Uint8Array(24 * 2_000_000)), embedded so the
  // test does not spend seconds compressing 48 MB of zeros.
  const ctrlBz = new Uint8Array(
    Buffer.from(
      "QlpoOTFBWSZTWedFsVkBX4/AAMAAAAggACCkCDAiqpMAiqpOYoKyTKazFHBGRAAgK4gBgAABAAAQQABBSmgzGpIBsFIB4u5IpwoSCJZoMiA=",
      "base64",
    ),
  );
  const emptyBz = compressBzip2(new Uint8Array(0));
  const header = new Uint8Array(24);
  offtout(BigInt(ctrlBz.length), header, 0);
  offtout(BigInt(emptyBz.length), header, 8);
  offtout(1n, header, 16);
  const patchBytes = concat([
    new TextEncoder().encode(magic),
    header,
    ctrlBz,
    emptyBz,
    emptyBz,
  ]);
  assert.equal(patchBytes.length, 140);
  const heapBefore = process.memoryUsage().heapUsed;
  const started = Date.now();
  assertCorrupt(new Uint8Array(0), patchBytes);
  const elapsedMs = Date.now() - started;
  const heapDelta = process.memoryUsage().heapUsed - heapBefore;
  assert.ok(elapsedMs < 5000, `bomb took ${elapsedMs}ms`);
  assert.ok(heapDelta < 64 * 1024 * 1024, `bomb retained ${heapDelta} heap bytes`);
});

test("patch tolerates isolated zero-progress and seek-only triples", () => {
  const old = new TextEncoder().encode("abc");
  const triples: [bigint, bigint, bigint][] = [];
  for (let i = 0; i < 100; i++) {
    triples.push([0n, 0n, 0n]);
  }
  triples.push([0n, 0n, 2n]); // seek to "c"
  triples.push([1n, 0n, 0n]);
  const patchBytes = buildPatch(triples, new Uint8Array(1), new Uint8Array(0), 1n);
  assert.equal(new TextDecoder().decode(patch(old, patchBytes)), "c");
});

test("patch rejects a long zero-progress run even if output follows", () => {
  const triples: [bigint, bigint, bigint][] = [];
  for (let i = 0; i < 20_000; i++) {
    triples.push([0n, 0n, 0n]);
  }
  triples.push([0n, 1n, 0n]);
  const patchBytes = buildPatch(
    triples,
    new Uint8Array(0),
    new TextEncoder().encode("x"),
    1n,
  );
  assertCorrupt(new Uint8Array(0), patchBytes);
});

// Many one-byte inserts exercise the output chunk coalescing: the
// result must be byte-exact across chunk boundaries.
test("patch coalesces many small segments byte-exactly", () => {
  const count = 90_000;
  const extra = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    extra[i] = i % 251;
  }
  const triples: [bigint, bigint, bigint][] = [];
  for (let i = 0; i < count / 3; i++) {
    triples.push([0n, 3n, 0n]);
  }
  const patchBytes = buildPatch(triples, new Uint8Array(0), extra, BigInt(count));
  assert.deepEqual(patch(new Uint8Array(0), patchBytes), extra);
});
