// Go bytes golden vectors (PORTING.md sections 3 and 5).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PortError } from "../types/errors.ts";
import {
  bytesCompare,
  bytesContains,
  bytesCount,
  bytesEqual,
  bytesEqualFold,
  bytesHasPrefix,
  bytesHasSuffix,
  bytesIndex,
  bytesIndexByte,
  bytesJoin,
  bytesLastIndex,
  bytesRepeat,
  bytesReplace,
  bytesToLower,
  bytesToUpper,
  bytesTrim,
  bytesTrimLeft,
  bytesTrimPrefix,
  bytesTrimRight,
  bytesTrimSpace,
  bytesTrimSuffix,
} from "./bytes.ts";
import { utf8Bytes } from "./strings.ts";

const empty = new Uint8Array(0);

test("Compare and Equal use unsigned bytes and treat nil as empty", () => {
  assert.equal(bytesCompare(utf8Bytes("abc"), utf8Bytes("abd")), -1);
  assert.equal(bytesCompare(null, empty), 0);
  assert.equal(bytesCompare(Uint8Array.of(0xff), Uint8Array.of(0)), 1);
  assert.equal(bytesCompare(utf8Bytes("abc"), utf8Bytes("ab")), 1);
  assert.equal(bytesEqual(null, empty), true);
  assert.equal(bytesEqual(utf8Bytes("é"), utf8Bytes("é")), true);
  assert.equal(bytesEqual(Uint8Array.of(0xfe), Uint8Array.of(0xff)), false);
});

test("EqualFold compares simple fold orbits and one replacement rune per invalid byte", () => {
  const vectors: Array<[string, string, boolean]> = [
    ["AbC", "aBc", true],
    ["K", "\u212a", true],
    ["\u017f", "s", true],
    ["Σ", "ς", true],
    ["µ", "μ", true],
    ["\u0345", "ι", true],
    ["ß", "SS", false],
    ["İ", "i", false],
    ["ı", "I", false],
  ];
  for (const [a, b, want] of vectors) {
    assert.equal(bytesEqualFold(utf8Bytes(a), utf8Bytes(b)), want, a);
  }
  assert.equal(bytesEqualFold(Uint8Array.of(0xff), utf8Bytes("\ufffd")), true);
  assert.equal(bytesEqualFold(Uint8Array.of(0xe2, 0x82), utf8Bytes("��")), true);
});

test("Index, LastIndex, IndexByte and Contains return byte positions", () => {
  const s = utf8Bytes("hello");
  assert.equal(bytesIndex(s, utf8Bytes("ll")), 2);
  assert.equal(bytesIndex(s, empty), 0);
  assert.equal(bytesIndex(empty, empty), 0);
  assert.equal(bytesIndex(s, utf8Bytes("x")), -1);
  assert.equal(bytesIndex(utf8Bytes("éx"), utf8Bytes("x")), 2);
  assert.equal(bytesLastIndex(utf8Bytes("abab"), utf8Bytes("ab")), 2);
  assert.equal(bytesLastIndex(utf8Bytes("aaa"), utf8Bytes("aa")), 1);
  assert.equal(bytesLastIndex(s, empty), 5);
  assert.equal(bytesLastIndex(s, utf8Bytes("ha")), -1);
  assert.equal(bytesLastIndex(empty, s), -1);
  assert.equal(bytesIndexByte(s, 0x6c), 2);
  assert.equal(bytesIndexByte(s, 0), -1);
  assert.equal(bytesContains(s, empty), true);
  assert.equal(bytesContains(empty, s), false);
});

test("Count skips overlapping matches and counts rune boundaries for empty sep", () => {
  assert.equal(bytesCount(utf8Bytes("aaa"), utf8Bytes("aa")), 1);
  assert.equal(bytesCount(utf8Bytes("abc"), empty), 4);
  assert.equal(bytesCount(empty, empty), 1);
  assert.equal(bytesCount(utf8Bytes("é€😀�"), empty), 5);
  for (const bytes of [
    [0xc0, 0x80], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80],
  ]) {
    assert.equal(bytesCount(Uint8Array.from(bytes), empty), bytes.length + 1);
  }
});

test("TrimSpace uses unicode.IsSpace and leaves malformed input untouched", () => {
  for (const [s, want] of [
    [" \t\r\n\v\f abc \u00a0", "abc"],
    ["\u00a0x\u2003", "x"],
    ["\u0085\ufeff\u3000", "\ufeff"],
    ["\t\n", ""],
  ]) {
    assert.deepEqual(bytesTrimSpace(utf8Bytes(s)), utf8Bytes(want));
  }
  const invalid = Uint8Array.of(0x20, 0xff, 0x20, 0xe2, 0x82, 0x20);
  assert.deepEqual(bytesTrimSpace(invalid), invalid.subarray(1, 5));
});

test("Trim uses a set of runes including astral and replacement characters", () => {
  assert.deepEqual(bytesTrim(utf8Bytes("xxabcxx"), "x"), utf8Bytes("abc"));
  assert.deepEqual(bytesTrimLeft(utf8Bytes("aabbaa"), "ab"), empty);
  assert.deepEqual(bytesTrim(utf8Bytes("éxé"), "é"), utf8Bytes("x"));
  assert.deepEqual(bytesTrimRight(utf8Bytes("😀x😀é"), "é😀"), utf8Bytes("😀x"));
  assert.deepEqual(bytesTrim(Uint8Array.of(0xff, 0x78, 0xff), "\ufffd"), utf8Bytes("x"));
  const mixed = Uint8Array.of(...utf8Bytes("�é�"), 0x80, 0xe2, 0x82);
  assert.deepEqual(bytesTrim(mixed, "\ufffd"), utf8Bytes("é"));
  assert.deepEqual(bytesTrim(mixed, ""), mixed);
  assert.throws(() => bytesTrim(empty, "\ud800"), TypeError);
});

test("HasPrefix, HasSuffix, TrimPrefix and TrimSuffix match raw bytes", () => {
  const s = utf8Bytes("abc");
  assert.equal(bytesHasPrefix(s, empty), true);
  assert.equal(bytesHasSuffix(s, empty), true);
  assert.equal(bytesHasPrefix(s, utf8Bytes("ab")), true);
  assert.equal(bytesHasSuffix(s, utf8Bytes("bc")), true);
  assert.equal(bytesHasPrefix(s, utf8Bytes("abcx")), false);
  assert.equal(bytesHasSuffix(s, utf8Bytes("xabc")), false);
  assert.deepEqual(bytesTrimPrefix(s, utf8Bytes("ab")), utf8Bytes("c"));
  assert.deepEqual(bytesTrimSuffix(s, utf8Bytes("bc")), utf8Bytes("a"));
  assert.deepEqual(bytesTrimSuffix(s, empty), s);
  assert.deepEqual(bytesTrimPrefix(s, utf8Bytes("x")), s);
  assert.deepEqual(bytesTrimPrefix(utf8Bytes("é"), Uint8Array.of(0xc3)), Uint8Array.of(0xa9));
});

test("all trim results share their input storage, including offset slices", () => {
  const s = utf8Bytes("_ abc _").subarray(1, 6);
  const space = utf8Bytes(" ");
  const views = [
    bytesTrimSpace(s), bytesTrim(s, " "), bytesTrimLeft(s, " "),
    bytesTrimRight(s, " "), bytesTrimPrefix(s, space), bytesTrimSuffix(s, space),
  ];
  for (const view of views) assert.equal(view.buffer, s.buffer);
  s[2] = 0x78;
  assert.deepEqual(views[0], utf8Bytes("axc"));
});

test("Repeat copies the pattern and checks counts before allocation", () => {
  const s = utf8Bytes("ab");
  assert.deepEqual(bytesRepeat(s, 3), utf8Bytes("ababab"));
  assert.deepEqual(bytesRepeat(s, 0), empty);
  assert.deepEqual(bytesRepeat(empty, 2 ** 32), empty);
  assert.throws(() => bytesRepeat(empty, -1), {
    name: PortError.name, code: "Error", message: "bytes: negative Repeat count",
  });
  assert.throws(() => bytesRepeat(s, 2 ** 30 + 1), {
    name: PortError.name, code: "Error", message: "bytes: Repeat count causes overflow",
  });
});

test("Join separates even empty parts", () => {
  const sep = utf8Bytes("-");
  assert.deepEqual(bytesJoin([utf8Bytes("a"), utf8Bytes("b")], sep), utf8Bytes("a-b"));
  assert.deepEqual(bytesJoin([], sep), empty);
  assert.deepEqual(bytesJoin([empty, utf8Bytes("x"), empty], sep), utf8Bytes("-x-"));
});

test("Replace respects limits and inserts at each UTF-8 boundary", () => {
  const vectors: Array<[string, string, string, number, string]> = [
    ["aaa", "a", "b", 2, "bba"],
    ["aaa", "aa", "x", -1, "xa"],
    ["abcabc", "bc", "", 5, "aa"],
    ["", "", "x", -1, "x"],
    ["aé€😀", "", "-", -1, "-a-é-€-😀-"],
    ["é😀", "", "-", 2, "-é-😀"],
  ];
  for (const [s, old, replacement, n, want] of vectors) {
    assert.deepEqual(bytesReplace(utf8Bytes(s), utf8Bytes(old), utf8Bytes(replacement), n), utf8Bytes(want));
  }
  assert.deepEqual(
    bytesReplace(Uint8Array.of(0xe2, 0x82), empty, Uint8Array.of(0), -1),
    Uint8Array.of(0, 0xe2, 0, 0x82, 0),
  );
});

test("case conversion uses simple mappings and expands invalid bytes to U+FFFD", () => {
  assert.deepEqual(bytesToUpper(utf8Bytes("aßz")), utf8Bytes("AßZ"));
  assert.deepEqual(bytesToLower(utf8Bytes("AßK\u212a")), utf8Bytes("aßkk"));
  assert.deepEqual(bytesToLower(utf8Bytes("İΟΣ")), utf8Bytes("iοσ"));
  assert.deepEqual(bytesToUpper(utf8Bytes("ﬃᾀᾳ𐐨")), utf8Bytes("ﬃᾈᾼ𐐀"));
  const mixed = Uint8Array.of(0xff, 0x61, 0x42, 0xf0, 0x90);
  const replacement = [0xef, 0xbf, 0xbd];
  assert.deepEqual(
    bytesToUpper(mixed),
    Uint8Array.of(...replacement, 0x41, 0x42, ...replacement, ...replacement),
  );
  assert.deepEqual(
    bytesToLower(mixed),
    Uint8Array.of(...replacement, 0x61, 0x62, ...replacement, ...replacement),
  );
  assert.deepEqual(
    bytesToUpper(Uint8Array.of(0xe2, 0x82)),
    Uint8Array.of(...replacement, ...replacement),
  );
});

test("copying operations allocate fresh arrays even for unchanged output", () => {
  const s = utf8Bytes("123");
  for (const out of [
    bytesRepeat(s, 1), bytesJoin([s], empty), bytesReplace(s, s, empty, 0),
    bytesReplace(s, utf8Bytes("x"), empty, -1), bytesToUpper(s), bytesToLower(s),
  ]) {
    assert.deepEqual(out, s);
    assert.notEqual(out.buffer, s.buffer);
  }
});
