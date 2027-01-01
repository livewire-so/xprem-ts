import assert from "node:assert/strict";
import test from "node:test";

import {
  base64RawUrlDecode,
  base64RawUrlEncode,
} from "../gostd/encoding_base64.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { FakeClock } from "../types/clock.ts";
import { errorsIs } from "../types/errors.ts";
import {
  decodeAndExtractJWTToken,
  errTokenExpired,
  errTokenInvalidClaims,
  errTokenMalformed,
  errTokenNotValidYet,
  errTokenSignatureInvalid,
  errTokenUnverifiable,
  generateJWTToken,
} from "./jwt.ts";

const secret = "test-secret";
// Fixed fixture instant; all Go-produced tokens below were minted
// with exp around 1798726609 (2027-01-01), so verification runs
// against an injected clock, never the wall clock.
const nowSeconds = 1798723009;
const nowNs = BigInt(nowSeconds) * 1_000_000_000n;
const at = (seconds: number) => ({ nowNs: BigInt(seconds) * 1_000_000_000n });

test("minting matches Go MapClaims encoding byte-for-byte", async () => {
  // Go: jwt.MapClaims{"z":"<a>&","a":1,"exp":1798726609} marshals
  // sorted keys with HTML escaping; the token is deterministic.
  const token = await generateJWTToken(secret, {
    z: "<a>&",
    a: 1,
    exp: 1798726609,
  });
  assert.equal(
    token,
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
      "eyJhIjoxLCJleHAiOjE3OTg3MjY2MDksInoiOiJcdTAwM2NhXHUwMDNlXHUwMDI2In0." +
      "GVQ2XKWAuj_IiJu_F7FfzflPSGjN2U2_A3l7mAds4CY",
  );
  const decoded = await decodeAndExtractJWTToken(secret, token, { nowNs });
  assert.equal(decoded.valid, true);
  assert.deepEqual(decoded.header, { alg: "HS256", typ: "JWT" });
  assert.deepEqual(decoded.claims, { a: 1, exp: 1798726609, z: "<a>&" });
});

test("pre-marshaled string claims are used verbatim", async () => {
  const claimsJson = '{"sub":"u1","exp":1798726609,"type":"session"}';
  const token = await generateJWTToken(secret, claimsJson);
  const payload = stringFromUtf8(base64RawUrlDecode(token.split(".")[1]));
  assert.equal(payload, claimsJson);
  const decoded = await decodeAndExtractJWTToken(secret, token, { nowNs });
  assert.equal(decoded.claims["sub"], "u1");
  await assert.rejects(generateJWTToken(secret, "[1,2]"), /JSON object/);
  await assert.rejects(generateJWTToken(secret, { exp: Number.NaN }), {
    message: "json: unsupported value: NaN",
  });
});

test("Go-minted HS256 token verifies; wrong secret and tampering fail", async () => {
  const goToken =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
    "eyJleHAiOjE3OTg3MjY2MDksImlhdCI6MTc5ODcyMzAwOSwic3ViIjoidTEifQ." +
    "MGj4ypzppZAhlkHkLuoL7t4aM4dmyo_cbUFBzzwj3Sg";
  const decoded = await decodeAndExtractJWTToken(secret, goToken, { nowNs });
  assert.equal(decoded.claims["sub"], "u1");
  await assert.rejects(decodeAndExtractJWTToken("wrong", goToken, { nowNs }), {
    message: "token signature is invalid: signature is invalid",
  });
  await assert.rejects(decodeAndExtractJWTToken(secret, `${goToken}x`, { nowNs }), {
    message: "token signature is invalid: signature is invalid",
  });
});

test("recorded divergence: HS384 and exp-less tokens Go accepts are rejected", async () => {
  // Go ParseWithClaims accepts both; the port pins HS256 + exp
  // (PORTING.md section 9).
  const hs384 =
    "eyJhbGciOiJIUzM4NCIsInR5cCI6IkpXVCJ9.eyJleHAiOjE3OTg3MjY2MzF9." +
    "7Ao27EYf_IFwbEoELae5k30dgSofIcgmTbbbT0n6WGFMyxwwELXrJCzNYeLWCBoJ";
  await assert.rejects(decodeAndExtractJWTToken(secret, hs384, { nowNs }), {
    message: "token signature is invalid: signing method HS384 is invalid",
  });
  const noExp = await generateJWTToken(secret, { sub: "u1" });
  await assert.rejects(decodeAndExtractJWTToken(secret, noExp, { nowNs }), {
    message:
      "token has invalid claims: token is missing required claim: exp claim is required",
  });
});

test("exp/nbf boundaries match Go NumericDate semantics", async () => {
  const mint = (claims: Record<string, unknown>) => generateJWTToken(secret, claims);
  // exp == now is already expired in Go.
  await assert.rejects(
    decodeAndExtractJWTToken(secret, await mint({ exp: nowSeconds }), { nowNs }),
    { message: "token has invalid claims: token is expired" },
  );
  // Fractional exp truncates toward zero: now+0.9 is expired at now.
  await assert.rejects(
    decodeAndExtractJWTToken(secret, await mint({ exp: nowSeconds + 0.9 }), { nowNs }),
    { message: "token has invalid claims: token is expired" },
  );
  const future = await mint({ exp: nowSeconds + 3600, nbf: nowSeconds });
  await decodeAndExtractJWTToken(secret, future, { nowNs }); // nbf == now valid
  const notYet = await mint({ exp: nowSeconds + 3600, nbf: nowSeconds + 9999 });
  await assert.rejects(decodeAndExtractJWTToken(secret, notYet, { nowNs }), {
    message: "token has invalid claims: token is not valid yet",
  });
  // Future iat is accepted (parity: Go does not validate iat here).
  const futureIat = await mint({ exp: nowSeconds + 3600, iat: nowSeconds + 99999 });
  await decodeAndExtractJWTToken(secret, futureIat, { nowNs });
  // Non-numeric exp.
  const stringExp = await mint({ exp: "soon" });
  await assert.rejects(decodeAndExtractJWTToken(secret, stringExp, { nowNs }), {
    message: "token has invalid claims: invalid type for claim: exp is invalid",
  });
  // Injected Clock drives expiry.
  const clock = new FakeClock({ wallNs: nowNs, monotonicNs: 0n });
  const token = await mint({ exp: nowSeconds + 60 });
  await decodeAndExtractJWTToken(secret, token, { clock });
  clock.advance(61n * 1_000_000_000n);
  await assert.rejects(decodeAndExtractJWTToken(secret, token, { clock }), {
    message: "token has invalid claims: token is expired",
  });
  void at;
});

test("malformed tokens carry Go jwt/v5 message shapes", async () => {
  for (const bad of ["", "abc", "a.b", "a.b.c.d"]) {
    await assert.rejects(decodeAndExtractJWTToken(secret, bad, { nowNs }), {
      message: "token is malformed: token contains an invalid number of segments",
    });
  }
  await assert.rejects(decodeAndExtractJWTToken(secret, "e30.e30.e30", { nowNs }), {
    message: "token is unverifiable: signing method (alg) is unspecified",
  });
  const noneToken =
    "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjE3OTg3MjY2MDl9.";
  await assert.rejects(decodeAndExtractJWTToken(secret, noneToken, { nowNs }), {
    message:
      "token signature is invalid: 'none' signature type is not allowed",
  });
  await assert.rejects(
    decodeAndExtractJWTToken(secret, "!!!.e30.e30", { nowNs }),
    /token is malformed:/,
  );
});

test("lone surrogates: secret throws TypeError, claims JSON substitutes like Go", async () => {
  await assert.rejects(generateJWTToken("\ud800", { exp: 1 }), TypeError);
  // Go encoding/json replaces invalid UTF-8/lone surrogates with
  // U+FFFD when marshaling; the claims encoder keeps that parity
  // instead of throwing (the substitution is Go's, not implicit).
  const token = await generateJWTToken(secret, { exp: 1798726609, sub: "\ud800" });
  const decoded = await decodeAndExtractJWTToken(secret, token, { nowNs });
  assert.equal(decoded.claims["sub"], "�");
});

// Mint a token with an arbitrary header/claims JSON text, signed
// HS256 with the test secret, for shapes generateJWTToken cannot
// produce (crit, non-object claims, odd alg values).
async function signRawToken(
  headerJson: string,
  claimsJson: string,
): Promise<string> {
  const signingInput =
    `${base64RawUrlEncode(utf8Bytes(headerJson))}.` +
    base64RawUrlEncode(utf8Bytes(claimsJson));
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8Bytes(signingInput) as BufferSource,
  );
  return `${signingInput}.${base64RawUrlEncode(new Uint8Array(signature))}`;
}

const futureExp = nowSeconds + 3600;

test("empty secret is a PortError on mint and verify, never a raw WebCrypto error", async () => {
  await assert.rejects(generateJWTToken("", { exp: futureExp }), {
    message: "jwt: secret must not be empty",
  });
  const token = await generateJWTToken(secret, { exp: futureExp });
  await assert.rejects(decodeAndExtractJWTToken("", token, { nowNs }), {
    message: "jwt: secret must not be empty",
  });
});

test("crit headers are rejected, understood or not", async () => {
  const crit = await signRawToken(
    '{"alg":"HS256","typ":"JWT","crit":["exp2"],"exp2":true}',
    `{"exp":${futureExp}}`,
  );
  await assert.rejects(decodeAndExtractJWTToken(secret, crit, { nowNs }), {
    message:
      'token is unverifiable: critical header parameter "exp2" is not understood',
  });
  for (const header of [
    '{"alg":"HS256","crit":"exp2","exp2":true}',
    '{"alg":"HS256","crit":[]}',
    '{"alg":"HS256","crit":["missing"]}',
    '{"alg":"HS256","crit":["alg"]}',
    '{"alg":"HS256","crit":[42]}',
  ]) {
    const token = await signRawToken(header, `{"exp":${futureExp}}`);
    await assert.rejects(
      decodeAndExtractJWTToken(secret, token, { nowNs }),
      /critical header parameter is malformed/,
      header,
    );
  }
});

test("alg shapes carry Go jwt/v5 messages and sentinels", async () => {
  const cases: Array<[string, string]> = [
    ['{"typ":"JWT"}', "token is unverifiable: signing method (alg) is unspecified"],
    ['{"alg":123}', "token is unverifiable: signing method (alg) is unspecified"],
    ['{"alg":null}', "token is unverifiable: signing method (alg) is unspecified"],
    ['{"alg":""}', "token is unverifiable: signing method (alg) is unavailable"],
    ['{"alg":"HS999"}', "token is unverifiable: signing method (alg) is unavailable"],
    ["null", "token is unverifiable: signing method (alg) is unspecified"],
  ];
  for (const [header, message] of cases) {
    const token = await signRawToken(header, `{"exp":${futureExp}}`);
    await assert.rejects(
      decodeAndExtractJWTToken(secret, token, { nowNs }),
      (err: unknown) => {
        assert.equal((err as Error).message, message, header);
        assert.ok(errorsIs(err, errTokenUnverifiable), header);
        return true;
      },
    );
  }
});

test("segment decode failures carry Go messages and the malformed sentinel", async () => {
  const good = await signRawToken(
    '{"alg":"HS256","typ":"JWT"}',
    `{"exp":${futureExp}}`,
  );
  const [headerSegment, claimsSegment] = good.split(".");
  await assert.rejects(
    decodeAndExtractJWTToken(secret, `${headerSegment}.${claimsSegment}.!!!`, {
      nowNs,
    }),
    (err: unknown) => {
      assert.match(
        (err as Error).message,
        /^token is malformed: could not base64 decode signature: illegal base64 data/,
      );
      assert.ok(errorsIs(err, errTokenMalformed));
      return true;
    },
  );
  // Array claims and array header: Go UnmarshalTypeError shapes.
  const arrayClaims = await signRawToken('{"alg":"HS256"}', "[1,2]");
  await assert.rejects(decodeAndExtractJWTToken(secret, arrayClaims, { nowNs }), {
    message:
      "token is malformed: could not JSON decode claim: " +
      "json: cannot unmarshal array into Go value of type jwt.MapClaims",
  });
  const arrayHeader = await signRawToken("[1,2]", `{"exp":${futureExp}}`);
  await assert.rejects(decodeAndExtractJWTToken(secret, arrayHeader, { nowNs }), {
    message:
      "token is malformed: could not JSON decode header: " +
      "json: cannot unmarshal array into Go value of type map[string]interface {}",
  });
  const brokenClaims = await signRawToken('{"alg":"HS256"}', "{nope");
  await assert.rejects(
    decodeAndExtractJWTToken(secret, brokenClaims, { nowNs }),
    /token is malformed: could not JSON decode claim: /,
  );
  // Null claims decode to an empty map in Go, then exp is missing.
  const nullClaims = await signRawToken('{"alg":"HS256"}', "null");
  await assert.rejects(decodeAndExtractJWTToken(secret, nullClaims, { nowNs }), {
    message:
      "token has invalid claims: token is missing required claim: exp claim is required",
  });
});

test("claims validation joins failures and exposes sentinels", async () => {
  const both = await generateJWTToken(secret, {
    exp: nowSeconds - 10,
    nbf: nowSeconds + 9999,
  });
  await assert.rejects(
    decodeAndExtractJWTToken(secret, both, { nowNs }),
    (err: unknown) => {
      assert.equal(
        (err as Error).message,
        "token has invalid claims: token is expired\ntoken is not valid yet",
      );
      assert.ok(errorsIs(err, errTokenInvalidClaims));
      assert.ok(errorsIs(err, errTokenExpired));
      assert.ok(errorsIs(err, errTokenNotValidYet));
      return true;
    },
  );
  const expired = await generateJWTToken(secret, { exp: nowSeconds - 10 });
  await assert.rejects(
    decodeAndExtractJWTToken(secret, expired, { nowNs }),
    (err: unknown) => errorsIs(err, errTokenExpired),
  );
  const badSignature = await generateJWTToken("other-secret", {
    exp: futureExp,
  });
  await assert.rejects(
    decodeAndExtractJWTToken(secret, badSignature, { nowNs }),
    (err: unknown) => errorsIs(err, errTokenSignatureInvalid),
  );
});

test("NumericDate overflow and type rules match Go MapClaims, nbf fail-closed", async () => {
  // exp beyond int64 converts to the minimum int64 in Go: expired,
  // never far-future.
  for (const exp of [1e30, 9.3e18]) {
    const token = await signRawToken('{"alg":"HS256"}', `{"exp":${exp}}`);
    await assert.rejects(decodeAndExtractJWTToken(secret, token, { nowNs }), {
      message: "token has invalid claims: token is expired",
    });
  }
  // nbf beyond int64 must not wrap to already-satisfied: refused
  // as invalid (recorded divergence from Go, fail-closed).
  const nbfHuge = await signRawToken(
    '{"alg":"HS256"}',
    `{"exp":${futureExp},"nbf":1e30}`,
  );
  await assert.rejects(
    decodeAndExtractJWTToken(secret, nbfHuge, { nowNs }),
    /invalid type for claim: nbf is invalid/,
  );
  // Present-but-null exp/nbf are invalid type, not missing.
  for (const claims of ['{"exp":null}', `{"exp":${futureExp},"nbf":null}`]) {
    const token = await signRawToken('{"alg":"HS256"}', claims);
    await assert.rejects(
      decodeAndExtractJWTToken(secret, token, { nowNs }),
      /invalid type for claim: (exp|nbf) is invalid/,
      claims,
    );
  }
  // iat is not validated at all, not even its type (parity).
  const iatString = await generateJWTToken(secret, {
    exp: futureExp,
    iat: "soon",
  });
  await decodeAndExtractJWTToken(secret, iatString, { nowNs });
});

test("claims encoding: -0, Uint8Array base64, cycles", async () => {
  const negativeZero = await generateJWTToken(secret, {
    exp: futureExp,
    x: -0,
  });
  assert.ok(
    stringFromUtf8(base64RawUrlDecode(negativeZero.split(".")[1])).includes(
      '"x":-0',
    ),
  );
  // Go []byte claim values marshal as base64 standard strings.
  const bytesClaim = await generateJWTToken(secret, {
    exp: futureExp,
    blob: new Uint8Array([1, 2, 3]),
  });
  const decoded = await decodeAndExtractJWTToken(secret, bytesClaim, {
    nowNs,
  });
  assert.equal(decoded.claims["blob"], "AQID");
  // Cycles carry Go's unsupported-value form, naming the container.
  const cyclicMap: Record<string, unknown> = { exp: futureExp };
  cyclicMap["self"] = cyclicMap;
  await assert.rejects(generateJWTToken(secret, cyclicMap), {
    message:
      "json: unsupported value: encountered a cycle via map[string]interface {}",
  });
  const cyclicArray: unknown[] = [];
  cyclicArray.push(cyclicArray);
  await assert.rejects(
    generateJWTToken(secret, { exp: futureExp, list: cyclicArray }),
    {
      message:
        "json: unsupported value: encountered a cycle via []interface {}",
    },
  );
});
