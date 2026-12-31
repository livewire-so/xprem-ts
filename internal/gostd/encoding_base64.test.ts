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
  assert.throws(() => base64StdStrictDecode("QR=="), /input byte 2/);
  assert.deepEqual(base64StdStrictDecode("QQ=="), utf8Bytes("A"));
  assert.throws(() => base64RawUrlStrictDecode("QR"), /input byte 0/);
  assert.deepEqual(base64RawUrlStrictDecode("QQ"), utf8Bytes("A"));
});

test("raw standard encoding round-trips without padding", () => {
  assert.equal(base64RawStdEncode(utf8Bytes("f")), "Zg");
  assert.deepEqual(base64RawStdDecode("Zg"), utf8Bytes("f"));
  assert.throws(() => base64RawStdDecode("Zg=="), /input byte 2/);
});

// Golden offsets from Go encoding/base64 (run against the Go
// toolchain): a truncated final group is reported at the input
// length minus the group's data count, except a group already
// holding one '=', which is reported at the input length.
test("truncated final group offsets match Go", () => {
  const std: Array<[string, number]> = [
    ["Z", 0],
    ["Zg", 0],
    ["Zg=", 3],
    ["Zm8", 0],
    ["Zm9vZ", 4],
    ["Zm9vZg", 4],
    ["Zm9vZg=", 7],
    ["ZZZZZ", 4],
    ["ZZZZZZ", 4],
    ["Z\n", 1],
    ["Zg\n", 1],
    ["\nZg", 1],
    ["Zm8\n", 1],
    ["Zm9v\nZg", 5],
    ["Zm9v\n\nZg", 6],
    ["Zg=\n", 4],
    ["Zg=\n\n", 5],
    ["\nZg=", 4],
    ["Q===", 1],
    ["Z===", 1],
    ["====", 0],
    ["=", 0],
    ["Zm9v=", 4],
    ["QQ=Q", 2],
    ["QQ= ", 2],
    // Newlines after the first '=' are skipped before the
    // violating byte, which Go reports minus one.
    ["QQ=\nQ", 3],
    ["QQ=\n\nQ", 4],
  ];
  for (const [input, offset] of std) {
    assert.throws(
      () => base64StdDecode(input),
      new RegExp(`illegal base64 data at input byte ${offset}$`),
      JSON.stringify(input),
    );
  }
  const raw: Array<[string, number]> = [
    ["Z", 0],
    ["Z\n", 1],
    ["\n\nZ", 2],
    ["Zm9vZ", 4],
    ["ZZZZZ", 4],
  ];
  for (const [input, offset] of raw) {
    assert.throws(
      () => base64RawUrlDecode(input),
      new RegExp(`illegal base64 data at input byte ${offset}$`),
      JSON.stringify(input),
    );
  }
});

test("strict final-group offsets match Go", () => {
  // Padded strict reports si-2/si-1, where si is past the padding
  // and any newlines Go skips after it; raw strict reports
  // length-2 for a 2-character group, length-1 for 3 characters.
  assert.throws(() => base64StdStrictDecode("Q\nR=="), /input byte 3$/);
  assert.throws(() => base64StdStrictDecode("Zm9="), /input byte 3$/);
  assert.throws(() => base64StdStrictDecode("QR==\n"), /input byte 3$/);
  assert.throws(
    () => base64StdStrictDecode("QR==\n\n"),
    /input byte 4$/,
  );
  assert.throws(() => base64StdStrictDecode("Zm9=\n"), /input byte 4$/);
  assert.throws(() => base64StdStrictDecode("QR=\n="), /input byte 3$/);
  // The strict offset outranks trailing garbage after the padding;
  // with good trailing bits the garbage byte itself is reported.
  assert.throws(() => base64StdStrictDecode("QR==\nQ"), /input byte 3$/);
  assert.throws(() => base64StdStrictDecode("Zm9=\nQ"), /input byte 4$/);
  assert.throws(() => base64StdStrictDecode("QQ==\nQ"), /input byte 5$/);
  assert.deepEqual(base64StdDecode("QQ=\n="), utf8Bytes("A"));
  assert.throws(() => base64RawUrlStrictDecode("Zm"), /input byte 0$/);
  assert.throws(() => base64RawUrlStrictDecode("Z\nm"), /input byte 1$/);
  assert.throws(() => base64RawUrlStrictDecode("Zm9"), /input byte 2$/);
  assert.throws(() => base64RawUrlStrictDecode("Zm9\n"), /input byte 3$/);
  assert.throws(
    () => base64RawUrlStrictDecode("ZZZZZZ"),
    /input byte 4$/,
  );
  assert.throws(
    () => base64RawUrlStrictDecode("ZZZZZZZ"),
    /input byte 6$/,
  );
});
