import assert from "node:assert/strict";
import { test } from "node:test";
import { Sha1, sha1, sha1Hex, sha1HexOfString } from "./crypto_sha1.ts";

test("SHA-1 golden vectors, including two-block padding", () => {
  assert.equal(sha1HexOfString(""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
  assert.equal(sha1HexOfString("abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
  assert.equal(
    sha1HexOfString("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
  );
  assert.equal(sha1Hex(new Uint8Array(1_000_000).fill(97)), "34aa973cd4c4daa4f61eeb2bdbad27316534016f");
  assert.throws(() => sha1HexOfString("\ud800"), TypeError);
});

test("SHA-1 odd chunks, non-destructive digest and reset", () => {
  const data = Uint8Array.from({ length: 517 }, (_, i) => i * 37);
  const hash = new Sha1();
  for (const size of [1, 13, 55, 63, 65, 129]) {
    for (let i = 0; i < data.length; i += size) {
      hash.update(data.subarray(i, i + size));
      assert.deepEqual(hash.digest(), sha1(data.subarray(0, i + size)));
    }
    assert.equal(hash.hexDigest(), sha1Hex(data));
    hash.reset();
    assert.equal(hash.hexDigest(), sha1HexOfString(""));
  }
});
