import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFloat, formatValue, sprintf } from "./fmt.ts";

test("Sprintf pilot verbs", () => {
  assert.equal(sprintf("%s=%d", "n", 42n), "n=42");
  assert.equal(sprintf("%q", 'a"b'), '"a\\"b"');
  assert.equal(sprintf("%v %v %v", true, null, 7n), "true <nil> 7");
  assert.equal(sprintf("%T %T %T", "s", 7n, true), "string int64 bool");
  assert.equal(sprintf("100%%"), "100%");
  assert.equal(sprintf("%s", new Uint8Array([0x68, 0x69])), "hi");
  assert.equal(sprintf("%q", 97n), "'a'");
  assert.equal(sprintf("%v", new Error("boom")), "boom");
});

test("Sprintf missing, extra, bad verb, no verb", () => {
  assert.equal(sprintf("%d %d", 1n), "1 %!d(MISSING)");
  assert.equal(sprintf("%d", 1n, "x"), "1%!(EXTRA string=x)");
  assert.equal(sprintf("%d", "x"), "%!d(string=x)");
  assert.equal(sprintf("%s", 42n), "%!s(int64=42)");
  assert.equal(sprintf("trailing %"), "trailing %!(NOVERB)");
});

test("%v composite shapes", () => {
  assert.equal(formatValue([1n, "a", true]), "[1 a true]");
  assert.equal(formatValue(new Uint8Array([1, 2, 255])), "[1 2 255]");
  assert.equal(formatValue({ b: 2n, a: 1n }), "map[a:1 b:2]");
  assert.equal(formatValue([]), "[]");
});

test("%v float64 uses Go 'g' shortest with exponent at 1e6 / 1e-5", () => {
  assert.equal(formatFloat(0), "0");
  assert.equal(formatFloat(-0), "-0");
  assert.equal(formatFloat(1.5), "1.5");
  assert.equal(formatFloat(999999), "999999");
  assert.equal(formatFloat(1000000), "1e+06");
  assert.equal(formatFloat(1234567.89), "1.23456789e+06");
  assert.equal(formatFloat(0.0001), "0.0001");
  assert.equal(formatFloat(0.00001), "1e-05");
  assert.equal(formatFloat(NaN), "NaN");
  assert.equal(formatFloat(Infinity), "+Inf");
  assert.equal(formatFloat(-Infinity), "-Inf");
  assert.equal(sprintf("%v", 0.1 + 0.2), "0.30000000000000004");
});
