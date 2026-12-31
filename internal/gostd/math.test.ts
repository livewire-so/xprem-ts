// Go math golden vectors (PORTING.md section 2).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  abs,
  ceil,
  copysign,
  float64bits,
  float64fromBits,
  floor,
  fround,
  inf,
  mathIsInf,
  mathIsNaN,
  max,
  maxFloat64,
  maxInt64,
  maxUint64,
  min,
  nan,
  round,
  roundToEven,
  smallestNonzeroFloat64,
  trunc,
} from "./math.ts";

test("Round and RoundToEven distinguish half ties from their neighbors", () => {
  // At 2^51 the spacing is 0.5. Starting at 2^52 all values are integers.
  const vectors = [
    [2.5, 3, 2],
    [-2.5, -3, -2],
    [3.5, 4, 4],
    [2.4, 2, 2],
    [1.5, 2, 2],
    [0.5, 1, 0],
    [-0.5, -1, -0],
    [-0.4, -0, -0],
    [0.49999999999999994, 0, 0],
    [-0.49999999999999994, -0, -0],
    [0.5000000000000001, 1, 1],
    [2251799813685248.5, 2251799813685249, 2251799813685248],
    [4503599627370495.5, 4503599627370496, 4503599627370496],
    [2 ** 52 + 0.5, 2 ** 52, 2 ** 52],
    [-smallestNonzeroFloat64, -0, -0],
  ];
  for (const [input, away, even] of vectors) {
    assert.equal(round(input), away);
    assert.equal(roundToEven(input), even);
  }
  for (const x of [0, -0, maxFloat64, -maxFloat64, Infinity, -Infinity, NaN]) {
    assert.equal(round(x), x);
    assert.equal(roundToEven(x), x);
  }
});

test("Trunc, Floor, Ceil, Abs and float32 rounding", () => {
  assert.equal(trunc(-1.9), -1);
  assert.equal(trunc(-0.1), -0);
  assert.equal(floor(-1.1), -2);
  assert.equal(ceil(-1.9), -1);
  assert.equal(ceil(-0.1), -0);
  assert.equal(abs(-0), 0);
  assert.equal(abs(-Infinity), Infinity);
  assert.equal(fround(1.1), 1.100000023841858);
  assert.equal(fround(16777217), 16777216);
  assert.equal(fround(-smallestNonzeroFloat64), -0);
});

test("Copysign changes only the sign bit, including on zero and NaN", () => {
  assert.equal(copysign(3, -1), -3);
  assert.equal(copysign(0, -1), -0);
  assert.equal(copysign(-3, 0), 3);
  assert.equal(copysign(Infinity, -0), -Infinity);
  // NaN sign/payload is not asserted: JS engines may canonicalize
  // NaN bit patterns (Bun/JSC does), unlike Go. Recorded divergence.
  assert.equal(mathIsNaN(copysign(NaN, -1)), true);
});

test("Max and Min propagate NaN and distinguish signed zeros", () => {
  assert.equal(max(1, NaN), NaN);
  assert.equal(min(1, NaN), NaN);
  assert.equal(max(0, -0), 0);
  assert.equal(max(-0, 0), 0);
  assert.equal(max(-0, -0), -0);
  assert.equal(min(0, -0), -0);
  assert.equal(min(-0, 0), -0);
  assert.equal(min(0, 0), 0);
  assert.equal(max(-3, 2), 2);
  assert.equal(min(-3, 2), -3);
  // Absorbing infinity wins over NaN in Go math.Max/Min.
  assert.equal(max(Infinity, NaN), Infinity);
  assert.equal(max(NaN, Infinity), Infinity);
  assert.equal(min(-Infinity, NaN), -Infinity);
  assert.equal(min(NaN, -Infinity), -Infinity);
  assert.equal(max(-Infinity, NaN), NaN);
  assert.equal(min(Infinity, NaN), NaN);
});

test("Inf, IsInf, NaN and IsNaN", () => {
  assert.equal(inf(-2), -Infinity);
  assert.equal(inf(0), Infinity);
  assert.equal(inf(1), Infinity);
  assert.equal(mathIsInf(-Infinity, -1), true);
  assert.equal(mathIsInf(-Infinity, 1), false);
  assert.equal(mathIsInf(-Infinity, 0), true);
  assert.equal(mathIsInf(Infinity, 2), true);
  assert.equal(mathIsInf(Infinity, -1), false);
  assert.equal(mathIsInf(maxFloat64, 0), false);
  assert.equal(mathIsInf(NaN, 0), false);
  assert.equal(mathIsNaN(nan()), true);
  assert.equal(mathIsNaN(Infinity), false);
  assert.equal(float64bits(nan()) >> 52n, 0x7ffn);
});

test("Float64bits and Float64frombits preserve sign and value bits", () => {
  assert.equal(float64bits(1), 0x3ff0000000000000n);
  assert.equal(float64bits(-0), 0x8000000000000000n);
  assert.equal(float64fromBits(0x8000000000000000n), -0);
  for (const b of [
    0n, 1n, 0x8000000000000000n, 0xbff0000000000000n, 0x7ff0000000000000n,
  ]) {
    assert.equal(float64bits(float64fromBits(b)), b);
  }
});

test("64-bit limits are exact", () => {
  assert.equal(float64bits(maxFloat64), 0x7fefffffffffffffn);
  assert.equal(float64bits(smallestNonzeroFloat64), 1n);
  assert.equal(maxInt64, 9223372036854775807n);
  assert.equal(maxUint64, 18446744073709551615n);
});
