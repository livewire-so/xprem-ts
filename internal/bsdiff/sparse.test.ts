// Port of internal/bsdiff/sparse_test.go. The byte streams come from
// the local PRNG in scenarios.test.ts instead of Go's math/rand; the
// assertions are the Go properties, unchanged.

import assert from "node:assert/strict";
import { test } from "node:test";
import { matchlen } from "./bsdiff.ts";
import { newKgramIndex } from "./sparse.ts";
import { makeRng } from "./scenarios.test.ts";

const kgram = 16;
const step = 8;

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

// Every indexed window must be found again from its own position,
// whatever alignment the search expects.
test("kgram index finds every indexed window", () => {
  const rng = makeRng(6);
  const old = rng.read(20000);
  const x = newKgramIndex(old);
  for (let p = 0; p + kgram <= old.length; p += step) {
    const want = Math.min(64, old.length - p);
    const { pos, length } = x.search(old.subarray(p, p + want), -1);
    assert.equal(pos, p, `window at ${p}`);
    assert.equal(length, want, `window at ${p}`);
  }
});

// A block of old copied anywhere into new, at any alignment, is found
// in full as long as it spans at least one indexed window
// (kgram+step-1 bytes).
test("search finds unaligned matches", () => {
  const rng = makeRng(7);
  const old = rng.read(50000);
  const x = newKgramIndex(old);
  for (const size of [kgram + step - 1, 30, 64, 200, 4096]) {
    for (let trial = 0; trial < 50; trial++) {
      const p = rng.intn(old.length - size);
      const expect = rng.intn(old.length);
      const { pos, length } = x.search(old.subarray(p, p + size), expect);
      assert.equal(length, size, `size ${size} at ${p}`);
      assert.deepEqual(old.subarray(pos, pos + size), old.subarray(p, p + size));
    }
  }
});

// When the current alignment already matches, it wins over an equally
// long match elsewhere: that is what keeps the control block short.
test("search prefers current alignment", () => {
  const block = makeRng(8).read(100);
  const old = concat([block, new Uint8Array(1000), block]);
  const x = newKgramIndex(old);
  let found = x.search(block, 1100);
  assert.equal(found.pos, 1100);
  assert.equal(found.length, 100);
  found = x.search(block, 0);
  assert.equal(found.pos, 0);
});

test("kgram index tiny inputs", () => {
  for (let n = 0; n < kgram + step + 1; n++) {
    const old = new Uint8Array(n);
    for (let i = 0; i < n; i++) old[i] = i;
    const x = newKgramIndex(old);
    for (const newBytes of [
      new Uint8Array(0),
      old,
      old.subarray(Math.floor(n / 2)),
      concat([old, old]),
    ]) {
      const { pos, length } = x.search(newBytes, 0);
      assert.ok(length <= Math.min(old.length, newBytes.length));
      assert.ok(pos >= 0 && pos <= old.length);
      if (length > 0) {
        assert.deepEqual(old.subarray(pos, pos + length), newBytes.subarray(0, length));
      }
    }
  }
});

// matchlen must agree with the byte-by-byte answer at every prefix
// length and alignment.
test("matchlen", () => {
  const rng = makeRng(9);
  const naive = (a: Uint8Array, b: Uint8Array): number => {
    const n = Math.min(a.length, b.length);
    let i = 0;
    for (; i < n; i++) {
      if (a[i] !== b[i]) return i;
    }
    return n;
  };
  for (let trial = 0; trial < 2000; trial++) {
    const a = rng.read(rng.intn(70));
    let b = new Uint8Array(a);
    if (rng.intn(4) > 0 && b.length > 0) {
      b[rng.intn(b.length)] ^= 1 + rng.intn(255);
    }
    if (rng.intn(2) === 0 && b.length > 0) {
      b = b.subarray(0, rng.intn(b.length + 1));
    }
    assert.equal(matchlen(a, b), naive(a, b), `trial ${trial}`);
  }
});
