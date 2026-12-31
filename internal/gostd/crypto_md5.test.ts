import assert from "node:assert/strict";
import { test } from "node:test";
import { Md5, md5Hex, md5HexOfString } from "./crypto_md5.ts";

test("MD5 golden vectors and incremental equality", () => {
  assert.equal(md5HexOfString(""), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(md5HexOfString("abc"), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(
    md5HexOfString("The quick brown fox jumps over the lazy dog"),
    "9e107d9d372bb6826bd81d3542a419d6",
  );
  const data = new Uint8Array(500);
  for (let i = 0; i < data.length; i++) data[i] = (i * 17 + 3) & 0xff;
  const expected = md5Hex(data);
  for (const chunk of [1, 55, 56, 64, 65]) {
    const hash = new Md5();
    for (let i = 0; i < data.length; i += chunk) {
      hash.update(data.subarray(i, i + chunk));
    }
    assert.equal(hash.hexDigest(), expected, `chunk ${chunk}`);
  }
});

test("string helpers reject lone surrogates before hashing", () => {
  assert.throws(() => md5HexOfString("\udc00"), TypeError);
});
