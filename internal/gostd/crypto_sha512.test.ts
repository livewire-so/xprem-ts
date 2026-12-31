import assert from "node:assert/strict";
import { test } from "node:test";
import { Sha512, sha512Hex, sha512HexOfString } from "./crypto_sha512.ts";
import { utf8Bytes } from "./strings.ts";

// Golden vectors produced by running Go crypto/sha512 Sum512.
test("SHA-512 golden vectors", () => {
  assert.equal(
    sha512HexOfString(""),
    "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e",
  );
  assert.equal(
    sha512HexOfString("abc"),
    "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
  );
  // NIST 112-byte vector: padding fits exactly one block.
  assert.equal(
    sha512HexOfString(
      "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
    ),
    "8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909",
  );
});

test("SHA-512 incremental equals one-shot at every split size", () => {
  const data = new Uint8Array(1000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;
  const expected = sha512Hex(data);
  for (const chunk of [1, 3, 111, 112, 113, 127, 128, 129, 999]) {
    const hash = new Sha512();
    for (let i = 0; i < data.length; i += chunk) {
      hash.update(data.subarray(i, i + chunk));
    }
    assert.equal(hash.hexDigest(), expected, `chunk ${chunk}`);
  }
  const hash = new Sha512();
  assert.equal(hash.size, 64);
  assert.equal(hash.blockSize, 128);
});

test("digest does not disturb state (Go Sum semantics)", () => {
  const hash = new Sha512();
  hash.update(utf8Bytes("ab"));
  assert.equal(hash.hexDigest(), sha512HexOfString("ab"));
  hash.update(utf8Bytes("c"));
  assert.equal(hash.hexDigest(), sha512HexOfString("abc"));
  hash.reset();
  assert.equal(hash.hexDigest(), sha512HexOfString(""));
});

test("string helpers reject lone surrogates before hashing", () => {
  assert.throws(() => sha512HexOfString("\ud800"), TypeError);
});
