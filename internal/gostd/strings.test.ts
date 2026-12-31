import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertNoLoneSurrogates,
  goByteLength,
  goFields,
  goStringCompare,
  goStringFromUtf8,
  goTrimLeft,
  goTrimPrefix,
  goTrimRight,
  goTrimSpace,
  goTrimSuffix,
  goUtf8Bytes,
} from "./strings.ts";

test("byte length counts UTF-8 bytes, not UTF-16 units", () => {
  assert.equal(goByteLength(""), 0);
  assert.equal(goByteLength("hello"), 5);
  assert.equal(goByteLength("héllo"), 6);
  assert.equal(goByteLength("𝄞"), 4);
  assert.equal(goByteLength("a𝄞b"), 6);
});

test("lone surrogates are rejected, astral pairs pass", () => {
  assert.throws(() => goByteLength("\ud800"), TypeError);
  assert.throws(() => goUtf8Bytes("a\udc00b"), TypeError);
  assert.throws(() => assertNoLoneSurrogates("\ud83d x"), TypeError);
  assert.deepEqual([...goUtf8Bytes("😀")], [0xf0, 0x9f, 0x98, 0x80]);
});

test("invalid UTF-8 decodes one U+FFFD per byte, as Go ranges", () => {
  assert.equal(goStringFromUtf8(new Uint8Array([0xff, 0x61])), "�a");
  assert.equal(goStringFromUtf8(new Uint8Array([0xc0, 0x80])), "��");
  assert.equal(goStringFromUtf8(new Uint8Array([0xe2, 0x82])), "��");
  assert.equal(
    goStringFromUtf8(new Uint8Array([0xed, 0xa0, 0x80])),
    "���",
  );
  assert.equal(
    goStringFromUtf8(new Uint8Array([0xe2, 0x82, 0xac])),
    "€",
  );
});

test("string compare is bytewise, not UTF-16 order", () => {
  assert.equal(goStringCompare("abc", "abc"), 0);
  assert.equal(goStringCompare("abc", "abd"), -1);
  assert.equal(goStringCompare("ab", "abc"), -1);
  // U+10000 (f0...) sorts after U+E000 (ee...) bytewise; JS < reverses.
  assert.equal(goStringCompare("\u{10000}", "\ue000"), 1);
});

test("TrimSpace uses the Go space set, not JS trim", () => {
  assert.equal(goTrimSpace("\u0085\u00a0 x \u3000"), "x");
  assert.equal(goTrimSpace("\t\n\v\f\r x \u2028\u2029"), "x");
  // U+FEFF is trimmed by JS trim but is not unicode.IsSpace.
  assert.equal(goTrimSpace("\ufeffx\ufeff"), "\ufeffx\ufeff");
  assert.equal(goTrimSpace(""), "");
});

test("trim prefix/suffix/cutset and Fields", () => {
  assert.equal(goTrimPrefix("foobar", "foo"), "bar");
  assert.equal(goTrimPrefix("foobar", ""), "foobar");
  assert.equal(goTrimSuffix("foobar", "bar"), "foo");
  assert.equal(goTrimLeft("aabbaa", "ab"), "");
  assert.equal(goTrimRight("foobar!!", "!"), "foobar");
  assert.deepEqual(goFields(" a\t b\u3000c "), ["a", "b", "c"]);
  assert.deepEqual(goFields("  "), []);
});
