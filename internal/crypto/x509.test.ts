import assert from "node:assert/strict";
import test from "node:test";

import { base64StdDecode } from "../gostd/encoding_base64.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import {
  createSelfSignedCertificate,
  parseCertificate,
  serialNumberFromPublicKeyPEM,
} from "./x509.ts";

// Go-minted reference pair/certificate (serial 1, CN "app",
// notBefore 2026-01-02T03:04:05Z, notAfter +10 years), produced by
// GenerateSelfSignedCodeSigningCertificateFromPEM. Parsed fields in
// Go: version 3, SHA256-RSA, issuer=subject CN=app, keyUsage
// digitalSignature, extKeyUsage [codeSigning],
// BasicConstraintsValid=false, no SKI/AKI.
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

const goCertificateDer = base64StdDecode(
  "MIICwTCCAamgAwIBAgIBATANBgkqhkiG9w0BAQsFADAOMQwwCgYDVQQDEwNhcHAw" +
    "HhcNMjYwMTAyMDMwNDA1WhcNMzYwMTAyMDMwNDA1WjAOMQwwCgYDVQQDEwNhcHAw" +
    "ggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCY5vuf04N/TJIsoF/Us6+6" +
    "Ks/+4Mid1VaA1RT/yXBb3hzDSx3memH3e/0iD+cKCxluhozXwQVlxubgZfzK3E6P" +
    "JOBYXyU51jc08LEA7+pDjoI7tpg047uqF4B0Y7ESRXCsYkdeHpYu+vq4MVH+ft+e" +
    "qTbUICXK32JEXU5Msv9ZTrSwRl0kLBBM/W72P0dFi7lxkA25flXwiR0hr0JhAsow" +
    "YacwTY4DtHFPZ2eBbaTHw+ZJCtEubKqyIEpIAsOSoju1ZDMDh5hfMQljS8YCDJx8" +
    "XC5pZqO+zfcBvAo0nHWq3SYJ7uRcORCt6qmpjOSQb304ezxj2h0mHyFmjHIMLNrx" +
    "AgMBAAGjKjAoMA4GA1UdDwEB/wQEAwIHgDAWBgNVHSUBAf8EDDAKBggrBgEFBQcD" +
    "AzANBgkqhkiG9w0BAQsFAAOCAQEAU2trbglE+j8Jl+3GGsEKB5G1zzf2pUyM/WJo" +
    "/U3MJ/VGVobGAm5NyeHWNj9kUeinhiIkRofddmZKFxjnWZsew4FmaiXubeZrG/eD" +
    "d+ZDQ7Gadsesps7hxHmc63NovO27xDanrBZV3eva9ZEbzKX6CdndqAALN6u7f7iO" +
    "+ScDdHWm6IikVeRbOfpY08OG7BuWpL7wd4LErlDzOAt4PGybIiBXzmpkHW2MhDu5" +
    "gpdR1ZsOOqe9o5YvE5+PcpO3yyHZVwpfYkJh03selqgXQmxnPTuh3i91bD4etHzW" +
    "7lwnadxNIszfkZVYS5Axs7yFjkYYvqpaYdPsWPZx70R5nF9oTw==",
);

const notBeforeNs = BigInt(Date.UTC(2026, 0, 2, 3, 4, 5)) * 1_000_000n;
const notAfterNs = BigInt(Date.UTC(2036, 0, 2, 3, 4, 5)) * 1_000_000n;

function pemBodyDer(pem: string): Uint8Array {
  const body = pem
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("-----"))
    .join("");
  return base64StdDecode(body);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function generateKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
}

test("parseCertificate reads every field of the Go-minted certificate", () => {
  const cert = parseCertificate(goCertificateDer);
  assert.equal(cert.version, 3);
  assert.equal(cert.serialNumber, 1n);
  assert.equal(cert.signatureAlgorithmOid, "1.2.840.113549.1.1.11");
  assert.equal(cert.issuerCommonName, "app");
  assert.equal(cert.subjectCommonName, "app");
  assert.equal(cert.notBeforeNs, notBeforeNs);
  assert.equal(cert.notAfterNs, notAfterNs);
  assert.deepEqual(cert.publicKeySpkiDer, pemBodyDer(goPublicKeyPEM));
  assert.equal(cert.extensions.length, 2);
  assert.equal(cert.extensions[0].oid, "2.5.29.15");
  assert.equal(cert.extensions[0].critical, true);
  assert.equal(hex(cert.extensions[0].value), "03020780");
  assert.equal(cert.extensions[1].oid, "2.5.29.37");
  assert.equal(cert.extensions[1].critical, true);
  assert.equal(hex(cert.extensions[1].value), "300a06082b06010505070303");
  assert.equal(cert.signature.length, 256);
});

test("serialNumberFromPublicKeyPEM matches the Go derivation golden", () => {
  // SHA-256 of the PEM string starts b3866bd94010d43e...; the serial
  // is those 8 bytes big-endian (big.Int SetBytes in Go).
  assert.equal(serialNumberFromPublicKeyPEM(goPublicKeyPEM), 12936145560495248446n);
  assert.throws(() => serialNumberFromPublicKeyPEM("\ud800"), TypeError);
});

test("minted certificate parses back with identical fields and verifies", async () => {
  const keyPair = await generateKeyPair();
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
  const der = await createSelfSignedCertificate(
    {
      serialNumber: 1n,
      commonName: "app",
      notBeforeNs,
      notAfterNs,
      publicKeySpkiDer: spki,
    },
    keyPair.privateKey,
  );
  const cert = parseCertificate(der);
  assert.equal(cert.version, 3);
  assert.equal(cert.serialNumber, 1n);
  assert.equal(cert.signatureAlgorithmOid, "1.2.840.113549.1.1.11");
  assert.equal(cert.issuerCommonName, "app");
  assert.equal(cert.subjectCommonName, "app");
  assert.equal(cert.notBeforeNs, notBeforeNs);
  assert.equal(cert.notAfterNs, notAfterNs);
  assert.deepEqual(cert.publicKeySpkiDer, spki);
  assert.deepEqual(
    cert.extensions.map((e) => [e.oid, e.critical, hex(e.value)]),
    [
      ["2.5.29.15", true, "03020780"],
      ["2.5.29.37", true, "300a06082b06010505070303"],
    ],
  );
  // Subject Name raw bytes match Go's RawSubject for CN=app.
  assert.ok(hex(der).includes("300e310c300a06035504031303617070"));
  const verified = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    keyPair.publicKey,
    cert.signature as BufferSource,
    cert.rawTbsCertificate as BufferSource,
  );
  assert.equal(verified, true);
});

test("serial must be positive and at most 20 octets", async () => {
  const keyPair = await generateKeyPair();
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
  const mint = (serialNumber: bigint) =>
    createSelfSignedCertificate(
      { serialNumber, commonName: "app", notBeforeNs, notAfterNs, publicKeySpkiDer: spki },
      keyPair.privateKey,
    );
  await assert.rejects(mint(0n), /x509: serial number must be positive/);
  await assert.rejects(mint(-1n), /x509: serial number must be positive/);
  await assert.rejects(mint(1n << 160n), /no more than 20 octets/);
  // 20-octet magnitudes succeed, including the high-bit-set form
  // whose DER content gains a leading zero byte.
  for (const serial of [1n << 159n, (1n << 160n) - 1n]) {
    const cert = parseCertificate(await mint(serial));
    assert.equal(cert.serialNumber, serial);
  }
});

test("validity encoding switches UTCTime/GeneralizedTime at 2050 and handles pre-1970", async () => {
  const keyPair = await generateKeyPair();
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
  const mint = (before: bigint, after: bigint) =>
    createSelfSignedCertificate(
      {
        serialNumber: 7n,
        commonName: "app",
        notBeforeNs: before,
        notAfterNs: after,
        publicKeySpkiDer: spki,
      },
      keyPair.privateKey,
    );
  const ns = (ms: number) => BigInt(ms) * 1_000_000n;
  const der2049 = await mint(ns(Date.UTC(2049, 11, 31, 23, 59, 59)), ns(Date.UTC(2050, 0, 1)));
  assert.ok(hex(der2049).includes(hex(utf8Bytes("491231235959Z"))));
  assert.ok(hex(der2049).includes(hex(utf8Bytes("20500101000000Z"))));
  const parsed = parseCertificate(der2049);
  assert.equal(parsed.notBeforeNs, ns(Date.UTC(2049, 11, 31, 23, 59, 59)));
  assert.equal(parsed.notAfterNs, ns(Date.UTC(2050, 0, 1)));

  const der1960 = await mint(ns(Date.UTC(1960, 5, 15, 12, 0, 0)), ns(Date.UTC(1970, 0, 1)));
  assert.equal(parseCertificate(der1960).notBeforeNs, ns(Date.UTC(1960, 5, 15, 12, 0, 0)));
});

test("empty and non-ASCII common names round-trip", async () => {
  const keyPair = await generateKeyPair();
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
  for (const [commonName, expected] of [
    ["", null],
    ["앱 이름", "앱 이름"],
  ] as const) {
    const der = await createSelfSignedCertificate(
      { serialNumber: 3n, commonName, notBeforeNs, notAfterNs, publicKeySpkiDer: spki },
      keyPair.privateKey,
    );
    const cert = parseCertificate(der);
    assert.equal(cert.subjectCommonName, expected);
    assert.equal(cert.issuerCommonName, expected);
  }
  await assert.rejects(
    createSelfSignedCertificate(
      {
        serialNumber: 3n,
        commonName: "\ud800",
        notBeforeNs,
        notAfterNs,
        publicKeySpkiDer: spki,
      },
      keyPair.privateKey,
    ),
    TypeError,
  );
});

test("parseCertificate rejects malformed DER", () => {
  assert.throws(() => parseCertificate(goCertificateDer.subarray(0, 100)), /malformed/);
  const trailing = new Uint8Array(goCertificateDer.length + 1);
  trailing.set(goCertificateDer);
  assert.throws(() => parseCertificate(trailing), /trailing data/);
  // Indefinite length form is not DER.
  assert.throws(
    () => parseCertificate(new Uint8Array([0x30, 0x80, 0x02, 0x01, 0x01, 0x00, 0x00])),
    /indefinite length/,
  );
  assert.throws(() => parseCertificate(new Uint8Array(0)), /malformed/);
});

// --- DER mutation helpers ---

function derSplit(der: Uint8Array): Uint8Array[] {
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

function withExtensions(
  extraExtensions: Uint8Array[],
): Uint8Array {
  const [tbs, algorithm, signature] = derSplit(goCertificateDer);
  const tbsFields = derSplit(tbs);
  const extensionsWrapper = tbsFields[tbsFields.length - 1];
  const [extensionsSequence] = derSplit(extensionsWrapper);
  const extensions = derSplit(extensionsSequence);
  const newTbs = derJoin(0x30, [
    ...tbsFields.slice(0, -1),
    derJoin(0xa3, [
      derJoin(0x30, [...extensions, ...extraExtensions]),
    ]),
  ]);
  return derJoin(0x30, [newTbs, algorithm, signature]);
}

function extension(
  oidBytes: number[],
  critical: boolean,
  value: Uint8Array,
): Uint8Array {
  const parts = [derJoin(0x06, [new Uint8Array(oidBytes)])];
  if (critical) parts.push(new Uint8Array([0x01, 0x01, 0xff]));
  parts.push(derJoin(0x04, [value]));
  return derJoin(0x30, parts);
}

test("parseCertificate rejects out-of-range validity times", () => {
  // Byte-patch the notBefore UTCTime "260102030405Z" in place.
  const needle = utf8Bytes("260102030405Z");
  const index = goCertificateDer.findIndex((_, i) =>
    needle.every((byte, j) => goCertificateDer[i + j] === byte),
  );
  assert.ok(index > 0);
  for (const replacement of [
    "261302030405Z", // month 13
    "260230030405Z", // February 30
    "260102240405Z", // hour 24
    "260102036005Z", // minute 60
    "260102030460Z", // second 60
    "260002030405Z", // day 0
  ]) {
    const mutated = new Uint8Array(goCertificateDer);
    mutated.set(utf8Bytes(replacement), index);
    assert.throws(
      () => parseCertificate(mutated),
      /validity time out of range/,
      replacement,
    );
  }
  // February 29 on a leap year is in range.
  const leap = new Uint8Array(goCertificateDer);
  leap.set(utf8Bytes("280229030405Z"), index);
  assert.equal(
    parseCertificate(leap).notBeforeNs,
    BigInt(Date.UTC(2028, 1, 29, 3, 4, 5)) * 1_000_000n,
  );
});

test("parseCertificate rejects outer/TBS signature algorithm mismatch", () => {
  // sha256WithRSAEncryption OID content ends ...01 01 0b; it
  // appears in the TBS first, then in the outer algorithm.
  const oidTail = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
  const occurrences: number[] = [];
  for (let i = 0; i + oidTail.length <= goCertificateDer.length; i++) {
    if (oidTail.every((byte, j) => goCertificateDer[i + j] === byte)) {
      occurrences.push(i + oidTail.length - 1);
    }
  }
  assert.equal(occurrences.length, 2);
  for (const position of occurrences) {
    const mutated = new Uint8Array(goCertificateDer);
    mutated[position] = 0x0c; // sha384WithRSAEncryption
    assert.throws(() => parseCertificate(mutated), {
      message: "x509: certificate signature algorithm mismatch",
    });
  }
});

test("duplicate extensions rejected; unknown critical extensions reported, not trusted", () => {
  const keyUsageOid = [0x55, 0x1d, 0x0f];
  const duplicate = withExtensions([
    extension(keyUsageOid, true, new Uint8Array([0x03, 0x02, 0x07, 0x80])),
  ]);
  assert.throws(() => parseCertificate(duplicate), {
    message:
      'x509: certificate contains duplicate extension with OID "2.5.29.15"',
  });
  // Critical basicConstraints: parsed, but listed as unhandled so
  // a trust decision must reject it.
  const basicConstraintsOid = [0x55, 0x1d, 0x13];
  const withCritical = withExtensions([
    extension(basicConstraintsOid, true, derJoin(0x30, [])),
  ]);
  const parsed = parseCertificate(withCritical);
  assert.deepEqual(parsed.unhandledCriticalExtensions, ["2.5.29.19"]);
  const withNonCritical = withExtensions([
    extension(basicConstraintsOid, false, derJoin(0x30, [])),
  ]);
  assert.deepEqual(
    parseCertificate(withNonCritical).unhandledCriticalExtensions,
    [],
  );
  // The template's own critical extensions are handled.
  assert.deepEqual(
    parseCertificate(goCertificateDer).unhandledCriticalExtensions,
    [],
  );
});

test("deeply nested DER is a PortError, never a RangeError", () => {
  let nested = derJoin(0x30, []);
  for (let i = 0; i < 10000; i++) nested = derJoin(0x30, [nested]);
  assert.throws(
    () => parseCertificate(nested),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!(err instanceof RangeError));
      assert.match(err.message, /malformed certificate/);
      return true;
    },
  );
});

test("minting refuses validity years outside GeneralizedTime range", async () => {
  const keyPair = await generateKeyPair();
  const spki = new Uint8Array(
    await crypto.subtle.exportKey("spki", keyPair.publicKey),
  );
  const year10000Ns =
    (BigInt(Date.UTC(9999, 11, 31)) + 86_400_000n) * 1_000_000n;
  await assert.rejects(
    createSelfSignedCertificate(
      {
        serialNumber: 1n,
        commonName: "app",
        notBeforeNs,
        notAfterNs: year10000Ns,
        publicKeySpkiDer: spki,
      },
      keyPair.privateKey,
    ),
    /year out of range/,
  );
});
