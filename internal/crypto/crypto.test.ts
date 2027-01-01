import assert from "node:assert/strict";
import test from "node:test";

import { base64StdDecode, base64StdEncode } from "../gostd/encoding_base64.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { errorsIs } from "../types/errors.ts";
import {
  convertSHA256HashToUUID,
  createHash,
  errKeyPairMismatch,
  generateApiKey,
  generateRSAKeyPair,
  generateSelfSignedCodeSigningCertificateFromPEM,
  getBase64UrlEncoding,
  hashPlaintextApiKey,
  parseRSAPrivateKeyPEM,
  parseRSAPublicKeyPEM,
  pemDecode,
  pemEncode,
  sealAESGCM,
  signRSASHA256,
  unsealAESGCM,
} from "./crypto.ts";
import { parseCertificate } from "./x509.ts";
import { generateKeyPairSync } from "node:crypto";

// Go-generated key pair and signature (deterministic PKCS#1 v1.5),
// the cross-verify golden for signRSASHA256.
const goPublicKeyPEM =
  "-----BEGIN PUBLIC KEY-----\n" +
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmOb7n9ODf0ySLKBf1LOv\n" +
  "uirP/uDIndVWgNUU/8lwW94cw0sd5nph93v9Ig/nCgsZboaM18EFZcbm4GX8ytxO\n" +
  "jyTgWF8lOdY3NPCxAO/qQ46CO7aYNOO7qheAdGOxEkVwrGJHXh6WLvr6uDFR/n7f\n" +
  "nqk21CAlyt9iRF1OTLL/WU60sEZdJCwQTP1u9j9HRYu5cZANuX5V8IkdIa9CYQLK\n" +
  "MGGnME2OA7RxT2dngW2kx8PmSQrRLmyqsiBKSALDkqI7tWQzA4eYXzEJY0vGAgyc\n" +
  "fFwuaWajvs33AbwKNJx1qt0mCe7kXDkQreqpqYzkkG99OHs8Y9odJh8hZoxyDCza\n" +
  "8QIDAQAB\n" +
  "-----END PUBLIC KEY-----\n";

const goPrivateKeyPEM =
  "-----BEGIN RSA PRIVATE KEY-----\n" +
  "MIIEowIBAAKCAQEAmOb7n9ODf0ySLKBf1LOvuirP/uDIndVWgNUU/8lwW94cw0sd\n" +
  "5nph93v9Ig/nCgsZboaM18EFZcbm4GX8ytxOjyTgWF8lOdY3NPCxAO/qQ46CO7aY\n" +
  "NOO7qheAdGOxEkVwrGJHXh6WLvr6uDFR/n7fnqk21CAlyt9iRF1OTLL/WU60sEZd\n" +
  "JCwQTP1u9j9HRYu5cZANuX5V8IkdIa9CYQLKMGGnME2OA7RxT2dngW2kx8PmSQrR\n" +
  "LmyqsiBKSALDkqI7tWQzA4eYXzEJY0vGAgycfFwuaWajvs33AbwKNJx1qt0mCe7k\n" +
  "XDkQreqpqYzkkG99OHs8Y9odJh8hZoxyDCza8QIDAQABAoIBAAwopg7GF5laYe9Z\n" +
  "i3VTGqC/wc1/W4Stj9Tr3OEgSCaOCZSAFy8aQUsYWX9Ja3JxgoK3AWEw0LiQshBb\n" +
  "G9iX30ljwdFVM5UfU0GK+FBeQ68+mF2ePglKqMQ0XTskKFMPIZAbupgh74hp3eEi\n" +
  "zuXhee/YfestaUPyMpLEJrNTspmL2LkcD0V0dsh8R2JsSnP57GEGluGIuYOwjVjh\n" +
  "3OvlHzWEH3d8HhuPTFGO9gPDl9KivUClQeIY7EyxxkeYbQI9pnITYs7maxDBTao5\n" +
  "rhcTGKdNsDtBGtqvqnW+iHAkfFaD6wmuXiX3tYAeKSTaAsKrBiHG5LrNeepMYist\n" +
  "sCYI5bcCgYEAwGc57Ib6RBTwHIijoJXwCXmmyz1NV2ruLao6V59wExwhL80Mb3/K\n" +
  "GjvzQwdsiAuTbDZMAn+tazDZtRnyLvEhPkWBllkpjpGSdkfFeCrgyCMcrFppbTWu\n" +
  "/DWdJ+1uTGJSBDrNWv+kxJfgz689LN9uVc3g9usbsGmtCEkQNo/89EMCgYEAy3FE\n" +
  "BwZ57ADihLgkack09J58YpSTSQUS6hdKML4VU2dNESjFND49gogUmKn3gS27bJ6S\n" +
  "LbEjlchA6Q/3pV+S++1/r4n1zYWWmKHhm0sp+ehMq8pl6Vm3mE/XjLLcGovzdwGu\n" +
  "rD8WpPTfhRgYq7Jj+RRXyMP22votc5hYxlFf+rsCgYEAkXo7qOUSPAIc32ZNWnGk\n" +
  "cnWiMRAj95IpjyukO3aZVkmxqiP/YBsepCFqOOdXH7KpAGw5orYJWQAxzKZWoTm/\n" +
  "agdCCX1XV64oMPjpjYfWOF2cI5GlH2c07QxYzMTQ3j6FRx9zAHhFjEROPpqAxfoW\n" +
  "whgOHoT8hbIRnC8qbCcJG2MCgYBfxZ6EwCO9Wl1IpXde5X2ser+LmO4NPfo9gWFH\n" +
  "uPRJIyRAo7TSd0p1nKI1jC4b/e9xnuSp5e4eoPsNvJqUm32SY6fsd0Hj0rOmfu66\n" +
  "MJQ+NYGCjfGT/MxVQ6Dxd3HufVvL9lrIc5qxZSWkfkd+7Kfrpgv9U2Nuir/C30FL\n" +
  "ext36QKBgGoK+NmVLoOafoSF47eV2A9BtZSedwFcSLMArXurj5Q0ixWxS3sg9oy9\n" +
  "izzP34Sfwg2Zg/TupLzFp8nKxE+HafCEeJzfQywCAdCRFBGtghNk9r/BRgTfLMjl\n" +
  "BQtLJ4gbtpiJbGo2EmSuxOrcRPnljlW6LybGvOWvEWxFaBIK4Qt2\n" +
  "-----END RSA PRIVATE KEY-----\n";

const goSignature =
  "MAIAhNV+Ytp97F1BTeO9Wpi9/VhzSW6UoOqYxWV41vPXUWzX5BENxO/pyCF0UPN2SRIuV/Zd+K1lOwyZimYpyPBzhwl9sI670+8gy9F9iyCQfJrNYQxCTf1vuJwIW3l+Qr21nxt3ctr/d3X3KVtq1PBpE78oJS34gIJUUhKa/TqYlBdZ9BBzbolNOT63LVjVTRHBMOwlvNfANNBdULxAutfFG/TrJmxs6RZyyi81DY2ettA1E6YF/BjVxl1GFSgr8XFF53l3hMw0UTiPVkbYlIO9w4lS29R9Vl1NgFPL6g+fOuqMxNThiHff67Rdvf1sm24ePpEQ2Nv3r53z1WWRUA==";

const ecPrivateKeyPEM =
  "-----BEGIN PRIVATE KEY-----\n" +
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgSyyJsTXPFzqciexC\n" +
  "S/1eqh5xoUSaDMJ5x5HMs/6t+iKhRANCAARtP7vWGPjb1wHe2YQr+k4JiCMjAp4T\n" +
  "qdMukZsWbJaattu+ooL/qB5hmqhrdKrQsLQA/6oiAa+47QMydPL9hfNl\n" +
  "-----END PRIVATE KEY-----\n";

const ecPublicKeyPEM =
  "-----BEGIN PUBLIC KEY-----\n" +
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEbT+71hj429cB3tmEK/pOCYgjIwKe\n" +
  "E6nTLpGbFmyWmrbbvqKC/6geYZqoa3Sq0LC0AP+qIgGvuO0DMnTy/YXzZQ==\n" +
  "-----END PUBLIC KEY-----\n";

test("createHash golden vectors and errors (Go TestCreateHash)", () => {
  const data = utf8Bytes("test data");
  const cases: Array<[string, string, string]> = [
    ["sha256", "hex", "916f0027a575074ce72a331777c3478d6513f786a591bd892da1a577bf2335f9"],
    ["sha256", "base64", "kW8AJ6V1B0znKjMXd8NHjWUT94alkb2JLaGld78jNfk="],
    [
      "sha512",
      "hex",
      "0e1e21ecf105ec853d24d728867ad70613c21663a4693074b2a3619c1bd39d66" +
        "b588c33723bb466c72424e80e3ca63c249078ab347bab9428500e7ee43059d0d",
    ],
    ["sha512", "base64", "Dh4h7PEF7IU9JNcohnrXBhPCFmOkaTB0sqNhnBvTnWa1iMM3I7tGbHJCToDjymPCSQeKs0e6uUKFAOfuQwWdDQ=="],
    ["md5", "hex", "eb733a00c0c9d336e65691a37ab54293"],
    ["md5", "base64", "63M6AMDJ0zbmVpGjerVCkw=="],
  ];
  for (const [algorithm, encoding, expected] of cases) {
    assert.equal(createHash(data, algorithm, encoding), expected, `${algorithm}/${encoding}`);
  }
  assert.throws(() => createHash(data, "sha1", "hex"), {
    message: "unsupported hashing algorithm: sha1",
  });
  assert.throws(() => createHash(data, "sha256", "binary"), {
    message: "unsupported encoding: binary",
  });
});

test("convertSHA256HashToUUID (Go tests, incl. version/variant sweep)", () => {
  assert.equal(
    convertSHA256HashToUUID("1234567890abcdef1234567890abcdef12345678"),
    "12345678-90ab-8def-9234-567890abcdef",
  );
  assert.equal(convertSHA256HashToUUID("short"), "");
  assert.equal(convertSHA256HashToUUID("zz34567890abcdef1234567890abcdef12345678"), "");
  assert.equal(
    convertSHA256HashToUUID("1234567890ABCDEF1234567890ABCDEF12345678"),
    "12345678-90ab-8def-9234-567890abcdef",
  );
  const hexDigits = "0123456789abcdef";
  for (const version of hexDigits) {
    for (let variantIndex = 0; variantIndex < 16; variantIndex++) {
      const variant = hexDigits[variantIndex];
      const input = `1234567890ab${version}def${variant}234567890abcdef12345678`;
      const result = convertSHA256HashToUUID(input);
      assert.equal(result[14], "8", input);
      assert.equal(result[19], hexDigits[(variantIndex & 0x3) | 0x8], input);
      assert.equal(result.slice(0, 14), "12345678-90ab-", input);
      assert.equal(result.slice(15, 18), "def", input);
      assert.equal(result.slice(20), "234-567890abcdef", input);
    }
  }
});

test("getBase64UrlEncoding (Go TestGetBase64URLEncoding)", () => {
  const input = base64StdEncode(utf8Bytes("test data"));
  assert.equal(getBase64UrlEncoding(input), "dGVzdCBkYXRh");
  assert.equal(getBase64UrlEncoding("ab+/cd=="), "ab-_cd");
  assert.equal(getBase64UrlEncoding(""), "");
});

test("signRSASHA256 matches the Go signature byte-for-byte", async () => {
  const signature = await signRSASHA256(utf8Bytes("test data"), goPrivateKeyPEM);
  assert.equal(signature, goSignature);
  // Binary body: arbitrary bytes, not a string (PORTING.md section 9).
  const binary = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x61]);
  const binarySignature = await signRSASHA256(binary, goPrivateKeyPEM);
  const publicKey = await parseRSAPublicKeyPEM(goPublicKeyPEM);
  const verified = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    publicKey.cryptoKey,
    base64StdDecode(binarySignature) as BufferSource,
    binary as BufferSource,
  );
  assert.equal(verified, true);
});

test("PEM label never gates parsing; leading text rules match Go", async () => {
  const data = utf8Bytes("test data");
  // PKCS#1 body under swapped and garbage labels signs identically.
  for (const label of ["PRIVATE KEY", "WAT"]) {
    const relabeled = goPrivateKeyPEM.split("RSA PRIVATE KEY").join(label);
    assert.equal(await signRSASHA256(data, relabeled), goSignature, label);
  }
  // Leading non-PEM text lines are skipped (Go pem.Decode).
  assert.equal(
    await signRSASHA256(data, `hello\n${goPrivateKeyPEM}`),
    goSignature,
  );
  assert.equal(
    await signRSASHA256(data, ` \n${goPrivateKeyPEM}`),
    goSignature,
  );
  // Leading whitespace on the BEGIN line: Go finds no block.
  await assert.rejects(signRSASHA256(data, `  ${goPrivateKeyPEM}`), {
    message: "invalid private key PEM format",
  });
  // CRLF line endings parse.
  assert.equal(
    await signRSASHA256(data, goPrivateKeyPEM.split("\n").join("\r\n")),
    goSignature,
  );
  // Headers after BEGIN are accepted and ignored for dispatch.
  const withHeaders = goPrivateKeyPEM.replace(
    "-----BEGIN RSA PRIVATE KEY-----\n",
    "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\n",
  );
  assert.equal(await signRSASHA256(data, withHeaders), goSignature);
  // Invalid base64 body and missing END are not PEM.
  await assert.rejects(
    signRSASHA256(data, "-----BEGIN PRIVATE KEY-----\ninvalid!\n-----END PRIVATE KEY-----"),
    { message: "invalid private key PEM format" },
  );
  await assert.rejects(signRSASHA256(data, "not a key"), {
    message: "invalid private key PEM format",
  });
});

test("EC keys are rejected as non-RSA under correct labels", async () => {
  await assert.rejects(parseRSAPrivateKeyPEM(ecPrivateKeyPEM), {
    message: "key is not an RSA private key",
  });
  await assert.rejects(parseRSAPublicKeyPEM(ecPublicKeyPEM), {
    message: "key is not an RSA public key",
  });
  await assert.rejects(signRSASHA256(utf8Bytes("x"), ecPrivateKeyPEM), {
    message: "key is not an RSA private key",
  });
});

test("parseRSAKeysPEM (Go TestParseRSAKeysPEM)", async () => {
  const [publicPEM, privatePEM] = await generateRSAKeyPair();
  assert.ok(publicPEM.startsWith("-----BEGIN PUBLIC KEY-----\n"));
  assert.ok(privatePEM.startsWith("-----BEGIN RSA PRIVATE KEY-----\n"));
  const publicKey = await parseRSAPublicKeyPEM(publicPEM);
  const privateKey = await parseRSAPrivateKeyPEM(privatePEM);
  assert.equal(privateKey.publicKey.equal(publicKey), true);
  assert.equal(publicKey.exponent, 65537n);

  for (const [name, value] of [
    ["private key", privatePEM],
    ["not PEM", "not a key"],
    ["base64-wrapped PEM", base64StdEncode(utf8Bytes(publicPEM))],
  ] as const) {
    await assert.rejects(parseRSAPublicKeyPEM(value), Error, name);
  }
  for (const [name, value] of [
    ["public key", publicPEM],
    ["not PEM", "not a key"],
    ["base64-wrapped PEM", base64StdEncode(utf8Bytes(privatePEM))],
  ] as const) {
    await assert.rejects(parseRSAPrivateKeyPEM(value), Error, name);
  }
  // Generated pair signs and verifies.
  const signature = await signRSASHA256(utf8Bytes("round trip"), privatePEM);
  const verified = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    publicKey.cryptoKey,
    base64StdDecode(signature) as BufferSource,
    utf8Bytes("round trip") as BufferSource,
  );
  assert.equal(verified, true);
});

test("seal/unseal AES-GCM (Go tests + Go-sealed cross vector)", async () => {
  const masterKey = utf8Bytes("0123456789abcdef0123456789abcdef");
  const aad = utf8Bytes("app-1|private");
  const plaintext = utf8Bytes(
    "-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----",
  );
  const sealed = await sealAESGCM(plaintext, masterKey, aad);
  assert.deepEqual(await unsealAESGCM(sealed, masterKey, aad), plaintext);

  // Go-sealed blob (SealAESGCM "secret", same master/aad) opens here.
  assert.deepEqual(
    await unsealAESGCM("abF+/5Ymf3k7fEqNYTLF0VJ01ymlhpxBtGLUaDqhaTAdqA==", masterKey, aad),
    utf8Bytes("secret"),
  );

  const sealedSecret = await sealAESGCM(utf8Bytes("app one private key"), masterKey, aad);
  for (const wrongAad of [utf8Bytes("app-2|private"), utf8Bytes("app-1|public"), null]) {
    await assert.rejects(unsealAESGCM(sealedSecret, masterKey, wrongAad));
  }
  const sealedNil = await sealAESGCM(utf8Bytes("unbound"), masterKey, null);
  assert.deepEqual(await unsealAESGCM(sealedNil, masterKey, null), utf8Bytes("unbound"));
  // Empty aad is equivalent to null, as Go nil vs empty slice.
  assert.deepEqual(
    await unsealAESGCM(sealedNil, masterKey, new Uint8Array(0)),
    utf8Bytes("unbound"),
  );
  await assert.rejects(
    unsealAESGCM(
      sealedSecret,
      utf8Bytes("fedcba9876543210fedcba9876543210"),
      aad,
    ),
  );

  // Exact Go error messages.
  const raw = base64StdDecode(sealedSecret);
  raw[raw.length - 1] ^= 1;
  await assert.rejects(unsealAESGCM(base64StdEncode(raw), masterKey, aad), {
    message:
      "failed to decrypt (key may be invalid, data was tampered with, or " +
      "the blob belongs to another context): cipher: message authentication failed",
  });
  await assert.rejects(unsealAESGCM("!!!", masterKey, null), {
    message: "failed to decode base64 ciphertext: illegal base64 data at input byte 0",
  });
  await assert.rejects(
    unsealAESGCM(base64StdEncode(new Uint8Array([1, 2, 3])), masterKey, null),
    { message: "ciphertext too short" },
  );
  await assert.rejects(sealAESGCM(plaintext, new Uint8Array(31), aad), {
    message: "master key must be exactly 32 bytes for AES-256",
  });
  await assert.rejects(unsealAESGCM(sealed, new Uint8Array(33), aad), {
    message: "master key must be exactly 32 bytes for AES-256",
  });

  // Injected nonce: deterministic sealing for the judge fixture.
  const fixedNonce = () => new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const first = await sealAESGCM(utf8Bytes("secret"), masterKey, aad, fixedNonce);
  const second = await sealAESGCM(utf8Bytes("secret"), masterKey, aad, fixedNonce);
  assert.equal(first, second);
  assert.deepEqual(base64StdDecode(first).subarray(0, 12), fixedNonce());
});

test("self-signed certificate from PEM (Go matching-pair test)", async () => {
  const notBeforeNs = BigInt(Date.UTC(2026, 0, 2, 3, 4, 5)) * 1_000_000n;
  const certificatePEM = await generateSelfSignedCodeSigningCertificateFromPEM(
    goPublicKeyPEM,
    goPrivateKeyPEM,
    "app",
    1n,
    notBeforeNs,
  );
  assert.ok(certificatePEM.startsWith("-----BEGIN CERTIFICATE-----\n"));
  const block = pemDecode(certificatePEM);
  assert.ok(block !== null);
  const cert = parseCertificate(block.bytes);
  assert.equal(cert.subjectCommonName, "app");
  assert.equal(cert.serialNumber, 1n);
  assert.equal(cert.notBeforeNs, notBeforeNs);
  assert.equal(cert.notAfterNs, BigInt(Date.UTC(2036, 0, 2, 3, 4, 5)) * 1_000_000n);
  const publicKey = await parseRSAPublicKeyPEM(goPublicKeyPEM);
  const verified = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    publicKey.cryptoKey,
    cert.signature as BufferSource,
    cert.rawTbsCertificate as BufferSource,
  );
  assert.equal(verified, true);

  // Mismatched pair: sentinel identity, not message matching.
  const [otherPublicPEM] = await generateRSAKeyPair();
  await assert.rejects(
    generateSelfSignedCodeSigningCertificateFromPEM(
      otherPublicPEM,
      goPrivateKeyPEM,
      "app",
      1n,
      notBeforeNs,
    ),
    (err: unknown) => errorsIs(err, errKeyPairMismatch),
  );
  // Serial bounds wrap with Go's prefix.
  await assert.rejects(
    generateSelfSignedCodeSigningCertificateFromPEM(
      goPublicKeyPEM,
      goPrivateKeyPEM,
      "app",
      0n,
      notBeforeNs,
    ),
    {
      message:
        "failed to sign and create x509 certificate: x509: serial number must be positive",
    },
  );
  // AddDate normalization: 2024-02-29 + 10 years = 2034-03-01.
  const leapPEM = await generateSelfSignedCodeSigningCertificateFromPEM(
    goPublicKeyPEM,
    goPrivateKeyPEM,
    "app",
    2n,
    BigInt(Date.UTC(2024, 1, 29, 12, 0, 0)) * 1_000_000n,
  );
  const leapBlock = pemDecode(leapPEM);
  assert.ok(leapBlock !== null);
  assert.equal(
    parseCertificate(leapBlock.bytes).notAfterNs,
    BigInt(Date.UTC(2034, 2, 1, 12, 0, 0)) * 1_000_000n,
  );
});

test("generateApiKey and hashPlaintextApiKey", () => {
  const key = generateApiKey((length) =>
    Uint8Array.from({ length }, (_, i) => i),
  );
  assert.equal(key, "eoo_000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  assert.match(generateApiKey(), /^eoo_[0-9a-f]{64}$/);
  const hash = hashPlaintextApiKey(key);
  // Go HashPlaintextAPIKey golden for the same key.
  assert.equal(
    hash,
    "1a9e45e3c95708169a06549b8e96676115b1a441189ba73f3a2f4959a1498348",
  );
  assert.notEqual(hashPlaintextApiKey(`${key}x`), hash);
  assert.throws(() => hashPlaintextApiKey("\ud800"), TypeError);
});

test("pemEncode/pemDecode round-trip with headers and 64-column wrap", () => {
  const bytes = new Uint8Array(100);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i;
  const encoded = pemEncode({
    type: "WAT",
    headers: { "X-Test": "1", "A-Test": "2" },
    bytes,
  });
  const lines = encoded.split("\n");
  assert.equal(lines[0], "-----BEGIN WAT-----");
  assert.equal(lines[1], "A-Test: 2");
  assert.equal(lines[2], "X-Test: 1");
  assert.equal(lines[3], "");
  for (const line of lines.slice(4, -2)) assert.ok(line.length <= 64);
  const decoded = pemDecode(encoded);
  assert.ok(decoded !== null);
  assert.equal(decoded.type, "WAT");
  assert.deepEqual(decoded.headers, { "A-Test": "2", "X-Test": "1" });
  assert.deepEqual(decoded.bytes, bytes);
  assert.equal(pemDecode("no pem here"), null);
  assert.equal(pemDecode(""), null);
});

// --- DER mutation helpers for key-validation tests ---

function derSplit(der: Uint8Array): Uint8Array[] {
  // Split a SEQUENCE's content into raw child TLVs.
  let cursor = 1;
  const firstLength = der[cursor++];
  let length = firstLength;
  if (firstLength >= 0x80) {
    length = 0;
    for (let i = 0; i < (firstLength & 0x7f); i++) {
      length = length * 256 + der[cursor++];
    }
  }
  const content = der.subarray(cursor, cursor + length);
  const children: Uint8Array[] = [];
  let offset = 0;
  while (offset < content.length) {
    let end = offset + 1;
    const childLength = content[end++];
    let bodyLength = childLength;
    if (childLength >= 0x80) {
      bodyLength = 0;
      for (let i = 0; i < (childLength & 0x7f); i++) {
        bodyLength = bodyLength * 256 + content[end++];
      }
    }
    end += bodyLength;
    children.push(content.subarray(offset, end));
    offset = end;
  }
  return children;
}

function derJoin(tag: number, parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const lengthBytes: number[] = [];
  if (length < 0x80) {
    lengthBytes.push(length);
  } else {
    const encoded: number[] = [];
    let remaining = length;
    while (remaining > 0) {
      encoded.unshift(remaining & 0xff);
      remaining >>= 8;
    }
    lengthBytes.push(0x80 | encoded.length, ...encoded);
  }
  const out = new Uint8Array(1 + lengthBytes.length + length);
  out[0] = tag;
  out.set(lengthBytes, 1);
  let offset = 1 + lengthBytes.length;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function derInt(value: bigint): Uint8Array {
  const magnitude: number[] = [];
  let remaining = value;
  while (remaining > 0n) {
    magnitude.unshift(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  if (magnitude.length === 0) magnitude.push(0);
  if ((magnitude[0] & 0x80) !== 0) magnitude.unshift(0);
  return derJoin(0x02, [new Uint8Array(magnitude)]);
}

function derIntValue(tlv: Uint8Array): bigint {
  let cursor = 1;
  const firstLength = tlv[cursor++];
  let length = firstLength;
  if (firstLength >= 0x80) {
    length = 0;
    for (let i = 0; i < (firstLength & 0x7f); i++) {
      length = length * 256 + tlv[cursor++];
    }
  }
  let value = 0n;
  for (let i = 0; i < length; i++) {
    value = (value << 8n) | BigInt(tlv[cursor + i]);
  }
  return value;
}

function privateKeyDer(): Uint8Array {
  const block = pemDecode(goPrivateKeyPEM);
  assert.ok(block !== null);
  return block.bytes;
}

function privateKeyPemWith(fields: Uint8Array[]): string {
  return pemEncode({
    type: "RSA PRIVATE KEY",
    headers: {},
    bytes: derJoin(0x30, fields),
  });
}

test("RSA private key validation rejects bad exponent/modulus/CRT in-port", async () => {
  const fields = derSplit(privateKeyDer());
  const values = fields.map(derIntValue);
  const withField = (index: number, value: bigint) =>
    privateKeyPemWith(
      fields.map((field, i) => (i === index ? derInt(value) : field)),
    );
  const data = utf8Bytes("test data");
  // e = 1 and even e never reach WebCrypto import.
  await assert.rejects(signRSASHA256(data, withField(2, 1n)), {
    message:
      "failed to parse private key: crypto/rsa: public exponent too small",
  });
  await assert.rejects(signRSASHA256(data, withField(2, 65538n)), {
    message: "failed to parse private key: crypto/rsa: invalid exponents",
  });
  await assert.rejects(signRSASHA256(data, withField(2, 3n)), /invalid exponents/);
  // Damaged CRT values are rejected, not silently recomputed.
  for (const index of [6, 7, 8]) {
    await assert.rejects(
      signRSASHA256(data, withField(index, values[index] + 1n)),
      {
        message:
          "failed to parse private key: crypto/rsa: invalid CRT parameters",
      },
      `CRT field ${index}`,
    );
  }
  // n != p*q, d*e != 1 (mod lcm), composite prime factor.
  await assert.rejects(signRSASHA256(data, withField(1, values[1] + 2n)), {
    message: "failed to parse private key: crypto/rsa: invalid modulus",
  });
  await assert.rejects(signRSASHA256(data, withField(3, values[3] + 1n)), {
    message: "failed to parse private key: crypto/rsa: invalid exponents",
  });
  await assert.rejects(signRSASHA256(data, withField(4, values[4] + 1n)), {
    message:
      "failed to parse private key: crypto/rsa: prime factor is composite",
  });
  // Version above 1 and zero/negative values, Go x509 forms.
  await assert.rejects(signRSASHA256(data, withField(0, 2n)), {
    message:
      "failed to parse private key: x509: unsupported private key version",
  });
  await assert.rejects(signRSASHA256(data, withField(3, 0n)), {
    message:
      "failed to parse private key: x509: private key contains zero or negative value",
  });
});

test("Go-accepted RSA encodings sign identically (partial CRT, trailing fields, PKCS#8 variants)", async () => {
  const fields = derSplit(privateKeyDer());
  const data = utf8Bytes("test data");
  // Partial key: no CRT fields, or only dP. Go completes it via
  // Precompute; the canonical re-encode does the same here.
  assert.equal(
    await signRSASHA256(data, privateKeyPemWith(fields.slice(0, 6))),
    goSignature,
  );
  assert.equal(
    await signRSASHA256(data, privateKeyPemWith(fields.slice(0, 7))),
    goSignature,
  );
  // Trailing elements past the struct are ignored unparsed,
  // including a deeply nested one and a multi-byte-tag element.
  let nested = derJoin(0x30, []);
  for (let i = 0; i < 100; i++) nested = derJoin(0x30, [nested]);
  assert.equal(
    await signRSASHA256(
      data,
      privateKeyPemWith([...fields, derInt(42n), nested]),
    ),
    goSignature,
  );
  assert.equal(
    await signRSASHA256(
      data,
      privateKeyPemWith([
        ...fields,
        new Uint8Array([0x1f, 0x81, 0x00, 0x02, 0xaa, 0xbb]),
      ]),
    ),
    goSignature,
  );
  // PKCS#8: version unchecked, parameters absent, attributes and
  // trailing fields ignored (Go's pkcs8 struct shape).
  const rsaOid = new Uint8Array([
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  ]);
  const pkcs8 = derJoin(0x30, [
    derInt(1n),
    derJoin(0x30, [rsaOid]),
    derJoin(0x04, [privateKeyDer()]),
    derJoin(0xa0, [derInt(7n)]),
  ]);
  assert.equal(
    await signRSASHA256(
      data,
      pemEncode({ type: "PRIVATE KEY", headers: {}, bytes: pkcs8 }),
    ),
    goSignature,
  );
  // Non-minimal INTEGER inside PKCS#8 is rejected (Go asn1).
  const nonMinimalE = new Uint8Array([0x02, 0x04, 0x00, 0x01, 0x00, 0x01]);
  const badInner = derJoin(0x30, [
    ...fields.slice(0, 2),
    nonMinimalE,
    ...fields.slice(3),
  ]);
  const badPkcs8 = derJoin(0x30, [
    derInt(0n),
    derJoin(0x30, [rsaOid, new Uint8Array([0x05, 0x00])]),
    derJoin(0x04, [badInner]),
  ]);
  await assert.rejects(
    signRSASHA256(
      data,
      pemEncode({ type: "PRIVATE KEY", headers: {}, bytes: badPkcs8 }),
    ),
    /integer not minimally encoded/,
  );
});

test("SPKI parameters and public exponent validation", async () => {
  const publicBlock = pemDecode(goPublicKeyPEM);
  assert.ok(publicBlock !== null);
  const [algorithm, bitString] = derSplit(publicBlock.bytes);
  const [oid] = derSplit(algorithm);
  const spkiPem = (parts: Uint8Array[]) =>
    pemEncode({
      type: "PUBLIC KEY",
      headers: {},
      bytes: derJoin(0x30, parts),
    });
  // Absent parameters and trailing fields are accepted.
  const absentParams = await parseRSAPublicKeyPEM(
    spkiPem([derJoin(0x30, [oid]), bitString, derInt(9n)]),
  );
  assert.equal(absentParams.exponent, 65537n);
  // Non-NULL parameters are rejected in Go's form.
  await assert.rejects(
    parseRSAPublicKeyPEM(
      spkiPem([derJoin(0x30, [oid, derInt(5n)]), bitString]),
    ),
    {
      message:
        "failed to parse public key: x509: RSA public key parameters must be NULL",
    },
  );
  // e = 1 / even e public keys are rejected (recorded divergence
  // from Go's parser, which accepts them).
  const privateFields = derSplit(privateKeyDer());
  const modulus = derIntValue(privateFields[1]);
  for (const [exponent, message] of [
    [1n, "crypto/rsa: public exponent too small"],
    [65538n, "crypto/rsa: invalid exponents"],
  ] as const) {
    const pkcs1Public = derJoin(0x30, [derInt(modulus), derInt(exponent)]);
    const spki = derJoin(0x30, [
      derJoin(0x30, [oid, new Uint8Array([0x05, 0x00])]),
      derJoin(0x03, [new Uint8Array([0]), pkcs1Public]),
    ]);
    await assert.rejects(
      parseRSAPublicKeyPEM(
        pemEncode({ type: "PUBLIC KEY", headers: {}, bytes: spki }),
      ),
      { message: `failed to parse public key: ${message}` },
    );
  }
  // PKCS#1 public key with a trailing field parses.
  const pkcs1Public = derJoin(0x30, [
    derInt(modulus),
    derInt(65537n),
    derInt(1n),
  ]);
  const parsed = await parseRSAPublicKeyPEM(
    pemEncode({ type: "RSA PUBLIC KEY", headers: {}, bytes: pkcs1Public }),
  );
  assert.equal(parsed.modulus, modulus);
});

test("pemDecode selects the same block Go does", async () => {
  const data = utf8Bytes("test data");
  // Broken first block, valid second block: Go skips past the
  // broken block's END line.
  const brokenFirst =
    "-----BEGIN RSA PRIVATE KEY-----\n!!!\n-----END RSA PRIVATE KEY-----\n" +
    goPrivateKeyPEM;
  assert.equal(await signRSASHA256(data, brokenFirst), goSignature);
  // END label mismatch, then a valid block.
  const mismatchedEnd =
    "-----BEGIN FOO-----\nQUJD\n-----END BAR-----\n" + goPrivateKeyPEM;
  assert.equal(await signRSASHA256(data, mismatchedEnd), goSignature);
  // Repeated BEGIN without END: the last BEGIN before the END wins.
  assert.equal(
    await signRSASHA256(data, "-----BEGIN FOO-----\n" + goPrivateKeyPEM),
    goSignature,
  );
  // Indented first block is skipped for the valid second block.
  assert.equal(
    await signRSASHA256(data, "  " + goPrivateKeyPEM + goPrivateKeyPEM),
    goSignature,
  );
  // Labels with dashes, spaces, and the empty label.
  for (const label of ["A-B", "A B", ""]) {
    const relabeled = goPrivateKeyPEM.split("RSA PRIVATE KEY").join(label);
    assert.equal(await signRSASHA256(data, relabeled), goSignature, label);
    const block = pemDecode(relabeled);
    assert.equal(block?.type, label);
  }
  // Headers with no blank line before the body, and header keys
  // containing spaces/underscores.
  const headerNoBlank = goPrivateKeyPEM.replace(
    "-----BEGIN RSA PRIVATE KEY-----\n",
    "-----BEGIN RSA PRIVATE KEY-----\nX Test_1: value\n",
  );
  assert.equal(await signRSASHA256(data, headerNoBlank), goSignature);
  assert.equal(pemDecode(headerNoBlank)?.headers["X Test_1"], "value");
  // Spaces/tabs inside the base64 body and trailing whitespace on
  // the BEGIN/END lines.
  const spacedBody = goPrivateKeyPEM
    .replace("-----BEGIN RSA PRIVATE KEY-----\n", "-----BEGIN RSA PRIVATE KEY----- \t\n")
    .replace("MIIEowIBAAKCAQEA", "MIIE owIB\tAAKCAQEA")
    .replace("-----END RSA PRIVATE KEY-----\n", "-----END RSA PRIVATE KEY-----  \t\n");
  assert.equal(await signRSASHA256(data, spacedBody), goSignature);
  // A block whose body is not base64 at all, with nothing after
  // it, is not PEM.
  assert.equal(
    pemDecode("-----BEGIN X-----\n!!!\n-----END X-----\n"),
    null,
  );
  // Empty body is a valid empty block.
  const empty = pemDecode("-----BEGIN X-----\n-----END X-----\n");
  assert.equal(empty?.type, "X");
  assert.equal(empty?.bytes.length, 0);
});

test("pemEncode writes Proc-Type first and rejects colon header keys", () => {
  const encoded = pemEncode({
    type: "X",
    headers: { "Z-Test": "1", "Proc-Type": "4,ENCRYPTED", "A-Test": "2" },
    bytes: new Uint8Array([1, 2, 3]),
  });
  const lines = encoded.split("\n");
  assert.equal(lines[1], "Proc-Type: 4,ENCRYPTED");
  assert.equal(lines[2], "A-Test: 2");
  assert.equal(lines[3], "Z-Test: 1");
  assert.throws(
    () =>
      pemEncode({
        type: "X",
        headers: { "Bad:Key": "1" },
        bytes: new Uint8Array(0),
      }),
    { message: "pem: cannot encode a header key that contains a colon" },
  );
});

test("signRSASHA256 refuses an RSA key below Go's 1024-bit floor", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 768 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  await assert.rejects(
    signRSASHA256(utf8Bytes("test data"), pem),
    /modulus must be at least 1024 bits/,
  );
  await assert.rejects(
    parseRSAPrivateKeyPEM(pem),
    /modulus must be at least 1024 bits/,
  );
});
