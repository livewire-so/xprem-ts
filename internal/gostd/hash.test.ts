import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Md5,
  md5Hex,
  md5HexOfString,
  Sha256,
  sha256Hex,
  sha256HexOfString,
} from "./hash.ts";
import { goUtf8Bytes } from "./strings.ts";

test("SHA-256 golden vectors", () => {
  assert.equal(
    sha256HexOfString(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    sha256HexOfString("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  // NIST 56-byte vector: padding spills into a second block.
  assert.equal(
    sha256HexOfString(
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    ),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  );
});

test("SHA-256 incremental equals one-shot at every split size", () => {
  const data = new Uint8Array(1000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;
  const expected = sha256Hex(data);
  for (const chunk of [1, 3, 55, 56, 63, 64, 65, 128, 999]) {
    const hash = new Sha256();
    for (let i = 0; i < data.length; i += chunk) {
      hash.update(data.subarray(i, i + chunk));
    }
    assert.equal(hash.hexDigest(), expected, `chunk ${chunk}`);
  }
});

test("digest does not disturb state (Go Sum semantics)", () => {
  const hash = new Sha256();
  hash.update(goUtf8Bytes("ab"));
  const midway = hash.hexDigest();
  assert.equal(midway, sha256HexOfString("ab"));
  hash.update(goUtf8Bytes("c"));
  assert.equal(hash.hexDigest(), sha256HexOfString("abc"));
  hash.reset();
  assert.equal(hash.hexDigest(), sha256HexOfString(""));
});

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
  assert.throws(() => sha256HexOfString("\ud800"), TypeError);
  assert.throws(() => md5HexOfString("\udc00"), TypeError);
});
