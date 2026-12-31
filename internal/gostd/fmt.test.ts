import assert from "node:assert/strict";
import { test } from "node:test";
import { formatGoFloat, goFormatValue, goSprintf } from "./fmt.ts";

test("Sprintf pilot verbs", () => {
  assert.equal(goSprintf("%s=%d", "n", 42n), "n=42");
  assert.equal(goSprintf("%q", 'a"b'), '"a\\"b"');
  assert.equal(goSprintf("%v %v %v", true, null, 7n), "true <nil> 7");
  assert.equal(goSprintf("%T %T %T", "s", 7n, true), "string int64 bool");
  assert.equal(goSprintf("100%%"), "100%");
  assert.equal(goSprintf("%s", new Uint8Array([0x68, 0x69])), "hi");
  assert.equal(goSprintf("%q", 97n), "'a'");
  assert.equal(goSprintf("%v", new Error("boom")), "boom");
});

test("Sprintf missing, extra, bad verb, no verb", () => {
  assert.equal(goSprintf("%d %d", 1n), "1 %!d(MISSING)");
  assert.equal(goSprintf("%d", 1n, "x"), "1%!(EXTRA string=x)");
  assert.equal(goSprintf("%d", "x"), "%!d(string=x)");
  assert.equal(goSprintf("%s", 42n), "%!s(int64=42)");
  assert.equal(goSprintf("trailing %"), "trailing %!(NOVERB)");
});

test("%v composite shapes", () => {
  assert.equal(goFormatValue([1n, "a", true]), "[1 a true]");
  assert.equal(goFormatValue(new Uint8Array([1, 2, 255])), "[1 2 255]");
  assert.equal(goFormatValue({ b: 2n, a: 1n }), "map[a:1 b:2]");
  assert.equal(goFormatValue([]), "[]");
});

test("%v float64 uses Go 'g' shortest with exponent at 1e6 / 1e-5", () => {
  assert.equal(formatGoFloat(0), "0");
  assert.equal(formatGoFloat(-0), "-0");
  assert.equal(formatGoFloat(1.5), "1.5");
  assert.equal(formatGoFloat(999999), "999999");
  assert.equal(formatGoFloat(1000000), "1e+06");
  assert.equal(formatGoFloat(1234567.89), "1.23456789e+06");
  assert.equal(formatGoFloat(0.0001), "0.0001");
  assert.equal(formatGoFloat(0.00001), "1e-05");
  assert.equal(formatGoFloat(NaN), "NaN");
  assert.equal(formatGoFloat(Infinity), "+Inf");
  assert.equal(formatGoFloat(-Infinity), "-Inf");
  assert.equal(goSprintf("%v", 0.1 + 0.2), "0.30000000000000004");
});
