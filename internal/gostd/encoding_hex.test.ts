// Go encoding/hex golden vectors (PORTING.md sections 3 and 5).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PortError } from "../types/errors.ts";
import { hexDecode, hexDecodeString, hexEncode, hexEncodeToString } from "./encoding_hex.ts";
import { utf8Bytes } from "./strings.ts";

test("Encode emits lowercase ASCII and Decode accepts mixed case", () => {
  const bytes = Uint8Array.of(0, 255, 171);
  assert.equal(hexEncodeToString(bytes), "00ffab");
  assert.deepEqual(hexEncode(bytes), utf8Bytes("00ffab"));
  assert.deepEqual(hexDecodeString("00ffAB"), bytes);
  assert.deepEqual(hexDecode(utf8Bytes("00FfaB")), bytes);
  assert.deepEqual(hexDecodeString(""), new Uint8Array(0));
  assert.equal(hexEncodeToString(new Uint8Array(0)), "");
});

test("both hex APIs round-trip every byte", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const expected = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(hexEncodeToString(bytes), expected);
  assert.deepEqual(hexEncode(bytes), utf8Bytes(expected));
  assert.deepEqual(hexDecodeString(expected.toUpperCase()), bytes);
  assert.deepEqual(hexDecode(hexEncode(bytes)), bytes);
});

test("Decode reports the first invalid byte before checking odd length", () => {
  const odd = "encoding/hex: odd length hex string";
  const badG = "encoding/hex: invalid byte: U+0067 'g'";
  const vectors = [
    ["0", odd],
    ["abc", odd],
    ["g", badG],
    ["abg", badG],
    ["0g", badG],
    ["0gx", badG],
    ["0\n", "encoding/hex: invalid byte: U+000A"],
    ["é", "encoding/hex: invalid byte: U+00C3 'Ã'"],
    ["ab ", "encoding/hex: invalid byte: U+0020 ' '"],
    ["0'", "encoding/hex: invalid byte: U+0027 '''"],
  ];
  for (const [input, message] of vectors) {
    for (const decode of [() => hexDecodeString(input), () => hexDecode(utf8Bytes(input))]) {
      assert.throws(decode, (err: unknown) => {
        assert.ok(err instanceof PortError);
        assert.equal(err.code, "Error");
        assert.equal(err.message, message);
        return true;
      });
    }
  }
});

test("invalid raw bytes use IsPrint and string input rejects lone surrogates", () => {
  assert.throws(() => hexDecode(Uint8Array.of(0xa0)), {
    message: "encoding/hex: invalid byte: U+00A0",
  });
  assert.throws(() => hexDecode(Uint8Array.of(0xff)), {
    message: "encoding/hex: invalid byte: U+00FF 'ÿ'",
  });
  assert.throws(() => hexDecodeString("\ud800"), TypeError);
});
