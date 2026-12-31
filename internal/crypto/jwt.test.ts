import assert from "node:assert/strict";
import test from "node:test";

import { base64RawUrlDecode } from "../gostd/encoding_base64.ts";
import { stringFromUtf8 } from "../gostd/strings.ts";
import { FakeClock } from "../types/clock.ts";
import { decodeAndExtractJWTToken, generateJWTToken } from "./jwt.ts";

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
      "token signature is invalid: token is unverifiable: 'none' signature type is not allowed",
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
