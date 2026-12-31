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


test("unimplemented verb/flag/width/precision throws, never BADTYPE", () => {
  assert.throws(() => sprintf("%f", 1.5), /unsupported format directive %f/);
  assert.throws(() => sprintf("%x", 255n), /unsupported format directive %x/);
  assert.throws(() => sprintf("%5d", 42n), /unsupported format directive %5d/);
  assert.throws(() => sprintf("%-5s", "x"), /unsupported format directive/);
  assert.throws(() => sprintf("%.2s", "xyz"), /unsupported format directive/);
  assert.throws(() => sprintf("%+v", 1n), /unsupported format directive/);
  assert.throws(() => sprintf("%#v", 1n), /unsupported format directive/);
  assert.throws(() => sprintf("%[1]d", 1n), /unsupported format directive/);
  assert.throws(() => sprintf("%*d", 5n, 1n), /unsupported format directive/);
  // A verb Go does not define still renders Go's BADTYPE form.
  assert.equal(sprintf("%z", 1n), "%!z(int64=1)");
});

test("%q surrogate rune substitutes U+FFFD; %d float is BADTYPE", () => {
  assert.equal(sprintf("%q", 0xd800n), "'�'");
  assert.equal(sprintf("%q", 0x110000n), "'�'");
  assert.equal(sprintf("%q", 97), "'a'");
  assert.equal(sprintf("%d", 1.5), "%!d(float64=1.5)");
  assert.equal(sprintf("%d", 1e21), "1000000000000000000000");
  assert.equal(sprintf("%v", 1e21), "1e+21");
});
