import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertNoLoneSurrogates,
  byteLength,
  equalFold,
  fields,
  stringCompare,
  stringFromUtf8,
  trimLeft,
  trimPrefix,
  trimRight,
  trimSpace,
  trimSuffix,
  utf8Bytes,
} from "./strings.ts";

test("byte length counts UTF-8 bytes, not UTF-16 units", () => {
  assert.equal(byteLength(""), 0);
  assert.equal(byteLength("hello"), 5);
  assert.equal(byteLength("héllo"), 6);
  assert.equal(byteLength("𝄞"), 4);
  assert.equal(byteLength("a𝄞b"), 6);
});

test("lone surrogates are rejected, astral pairs pass", () => {
  assert.throws(() => byteLength("\ud800"), TypeError);
  assert.throws(() => utf8Bytes("a\udc00b"), TypeError);
  assert.throws(() => assertNoLoneSurrogates("\ud83d x"), TypeError);
  assert.deepEqual([...utf8Bytes("😀")], [0xf0, 0x9f, 0x98, 0x80]);
});

test("invalid UTF-8 decodes one U+FFFD per byte, as Go ranges", () => {
  assert.equal(stringFromUtf8(new Uint8Array([0xff, 0x61])), "�a");
  assert.equal(stringFromUtf8(new Uint8Array([0xc0, 0x80])), "��");
  assert.equal(stringFromUtf8(new Uint8Array([0xe2, 0x82])), "��");
  assert.equal(
    stringFromUtf8(new Uint8Array([0xed, 0xa0, 0x80])),
    "���",
  );
  assert.equal(
    stringFromUtf8(new Uint8Array([0xe2, 0x82, 0xac])),
    "€",
  );
});

test("string compare is bytewise, not UTF-16 order", () => {
  assert.equal(stringCompare("abc", "abc"), 0);
  assert.equal(stringCompare("abc", "abd"), -1);
  assert.equal(stringCompare("ab", "abc"), -1);
  // U+10000 (f0...) sorts after U+E000 (ee...) bytewise; JS < reverses.
  assert.equal(stringCompare("\u{10000}", "\ue000"), 1);
});

test("TrimSpace uses the Go space set, not JS trim", () => {
  assert.equal(trimSpace("\u0085\u00a0 x \u3000"), "x");
  assert.equal(trimSpace("\t\n\v\f\r x \u2028\u2029"), "x");
  // U+FEFF is trimmed by JS trim but is not unicode.IsSpace.
  assert.equal(trimSpace("\ufeffx\ufeff"), "\ufeffx\ufeff");
  assert.equal(trimSpace(""), "");
});

test("trim prefix/suffix/cutset and Fields", () => {
  assert.equal(trimPrefix("foobar", "foo"), "bar");
  assert.equal(trimPrefix("foobar", ""), "foobar");
  assert.equal(trimSuffix("foobar", "bar"), "foo");
  assert.equal(trimLeft("aabbaa", "ab"), "");
  assert.equal(trimRight("foobar!!", "!"), "foobar");
  assert.deepEqual(fields(" a\t b\u3000c "), ["a", "b", "c"]);
  assert.deepEqual(fields("  "), []);
});


test("EqualFold uses simple case folding orbits", () => {
  assert.equal(equalFold("Key", "kEY"), true);
  assert.equal(equalFold("\u212a", "k"), true); // Kelvin sign
  assert.equal(equalFold("\u017f", "S"), true); // long s
  assert.equal(equalFold("\u03a3", "\u03c2"), true); // Sigma / final sigma
  assert.equal(equalFold("abc", "abd"), false);
  assert.equal(equalFold("ab", "abc"), false);
});
