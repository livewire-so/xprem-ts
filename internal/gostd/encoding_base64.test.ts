import assert from "node:assert/strict";
import { test } from "node:test";
import {
  base64RawStdDecode,
  base64RawStdEncode,
  base64RawUrlDecode,
  base64RawUrlStrictDecode,
  base64StdStrictDecode,
  base64RawUrlEncode,
  base64StdDecode,
  base64StdEncode,
  base64UrlDecode,
  base64UrlEncode,
} from "./encoding_base64.ts";
import { utf8Bytes } from "./strings.ts";

test("RFC 4648 vectors, standard encoding", () => {
  const vectors: Array<[string, string]> = [
    ["", ""],
    ["f", "Zg=="],
    ["fo", "Zm8="],
    ["foo", "Zm9v"],
    ["foob", "Zm9vYg=="],
    ["fooba", "Zm9vYmE="],
    ["foobar", "Zm9vYmFy"],
  ];
  for (const [plain, encoded] of vectors) {
    assert.equal(base64StdEncode(utf8Bytes(plain)), encoded, plain);
    assert.deepEqual(base64StdDecode(encoded), utf8Bytes(plain), encoded);
  }
});

test("raw URL encoding: URL alphabet, no padding", () => {
  assert.equal(base64RawUrlEncode(utf8Bytes("f")), "Zg");
  assert.equal(base64RawUrlEncode(utf8Bytes("fo")), "Zm8");
  assert.equal(base64RawUrlEncode(new Uint8Array([0xfb, 0xff])), "-_8");
  assert.equal(base64StdEncode(new Uint8Array([0xfb, 0xff])), "+/8=");
  assert.deepEqual(
    base64RawUrlDecode("-_8"),
    new Uint8Array([0xfb, 0xff]),
  );
  assert.equal(base64UrlEncode(new Uint8Array([0xfb, 0xff])), "-_8=");
  assert.deepEqual(base64UrlDecode("-_8="), new Uint8Array([0xfb, 0xff]));
});

test("raw decode rejects padding, ignores newlines, reports offsets", () => {
  assert.throws(
    () => base64RawUrlDecode("Zg=="),
    /illegal base64 data at input byte 2/,
  );
  assert.deepEqual(base64RawUrlDecode("Zm9v\n"), utf8Bytes("foo"));
  assert.deepEqual(base64RawUrlDecode("Zm\r\n9v"), utf8Bytes("foo"));
  assert.throws(
    () => base64RawUrlDecode("Zm9!"),
    /illegal base64 data at input byte 3/,
  );
  // A single dangling character can never form a byte.
  assert.throws(() => base64RawUrlDecode("Z"), /illegal base64 data/);
  assert.throws(() => base64StdDecode("Zg"), /illegal base64 data/);
});


test("data after closing padding is rejected at its offset", () => {
  assert.throws(() => base64StdDecode("QQ==QQ=="), /input byte 4/);
  assert.throws(() => base64StdDecode("QQ==\nQQ=="), /input byte 5/);
  assert.deepEqual(base64StdDecode("QQ==\n"), utf8Bytes("A"));
});

test("strict decoding rejects non-zero trailing bits", () => {
  assert.deepEqual(base64StdDecode("QR=="), utf8Bytes("A"));
  assert.throws(() => base64StdStrictDecode("QR=="), /input byte 1/);
  assert.deepEqual(base64StdStrictDecode("QQ=="), utf8Bytes("A"));
  assert.throws(() => base64RawUrlStrictDecode("QR"), /input byte 1/);
  assert.deepEqual(base64RawUrlStrictDecode("QQ"), utf8Bytes("A"));
});

test("raw standard encoding round-trips without padding", () => {
  assert.equal(base64RawStdEncode(utf8Bytes("f")), "Zg");
  assert.deepEqual(base64RawStdDecode("Zg"), utf8Bytes("f"));
  assert.throws(() => base64RawStdDecode("Zg=="), /input byte 2/);
});
