import assert from "node:assert/strict";
import { test } from "node:test";
import { Sha256, sha256Hex, sha256HexOfString } from "./crypto_sha256.ts";
import { utf8Bytes } from "./strings.ts";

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
  hash.update(utf8Bytes("ab"));
  const midway = hash.hexDigest();
  assert.equal(midway, sha256HexOfString("ab"));
  hash.update(utf8Bytes("c"));
  assert.equal(hash.hexDigest(), sha256HexOfString("abc"));
  hash.reset();
  assert.equal(hash.hexDigest(), sha256HexOfString(""));
});

test("string helpers reject lone surrogates before hashing", () => {
  assert.throws(() => sha256HexOfString("\ud800"), TypeError);
});
