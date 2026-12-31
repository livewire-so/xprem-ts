import assert from "node:assert/strict";
import test from "node:test";

import {
  hashPassword,
  passwordPolicyDescription,
  validatePasswordPolicy,
  verifyPassword,
} from "./password.ts";

test("validatePasswordPolicy accepted (Go TestValidatePasswordPolicyAccepted)", () => {
  validatePasswordPolicy("Sup3rSecret!");
  validatePasswordPolicy("aB3!aB3!");
  // Multibyte runes count once each, and accented letters keep
  // their case class.
  validatePasswordPolicy("Änapé-Sec3t");
  // Arabic-Indic digit is Nd, so it satisfies the digit rule (Go
  // unicode.IsDigit).
  validatePasswordPolicy("١bcdefA!");
  assert.equal(
    passwordPolicyDescription,
    "at least 8 characters, an uppercase letter, a lowercase letter, " +
      "a digit and a special character",
  );
});

test("validatePasswordPolicy rejected (Go table)", () => {
  const cases: Array<[string, string, string]> = [
    ["too short", "aB3!x", "at least 8 characters"],
    // 8 UTF-8 bytes but only 4 characters; a byte count would let
    // it through.
    ["multibyte shorter than it looks", "Ää１!", "at least 8 characters"],
    ["no uppercase", "sup3rsecret!", "an uppercase letter"],
    ["no lowercase", "SUP3RSECRET!", "a lowercase letter"],
    ["no digit", "SuperSecret!", "a digit"],
    ["no special character", "Sup3rSecret", "a special character"],
    ["empty", "", "at least 8 characters"],
    // Titlecase (Lt) is not Lu in Go; it counts as special.
    ["titlecase is not uppercase", "ǅbcdef1!", "an uppercase letter"],
    // Superscript two (No) is not Nd; it counts as special.
    ["other number is not a digit", "²bcdefA!", "a digit"],
  ];
  for (const [name, password, missing] of cases) {
    assert.throws(
      () => validatePasswordPolicy(password),
      (err: unknown) =>
        err instanceof Error && err.message.includes(missing),
      name,
    );
  }
});

test("validatePasswordPolicy lists all failures at once (Go test)", () => {
  assert.throws(
    () => validatePasswordPolicy("abc"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      for (const expected of [
        "at least 8 characters",
        "an uppercase letter",
        "a digit",
        "a special character",
      ]) {
        assert.ok(err.message.includes(expected), expected);
      }
      assert.ok(!err.message.includes("a lowercase letter"));
      return true;
    },
  );
});

test("hash and verify password (Go TestHashAndVerifyPassword)", async () => {
  const hash = await hashPassword("Sup3rSecret!");
  assert.ok(hash.startsWith("$2a$10$"), `expected a bcrypt hash, got ${hash}`);
  assert.equal(hash.length, 60);
  assert.equal(await verifyPassword(hash, "Sup3rSecret!"), true);
  assert.equal(await verifyPassword(hash, "wrong-password"), false);
  assert.equal(await verifyPassword("not-a-hash", "Sup3rSecret!"), false);
  // Go-produced hash verifies here (cross-verify direction 1).
  assert.equal(
    await verifyPassword(
      "$2a$10$1Hx3SCJ0JEMgjV.KwJ7WvOzWrhn2FNlTSpAUGhwpB9W3EKc5ya/wS",
      "Sup3rSecret!",
    ),
    true,
  );
});

test("passwords over 72 bytes are rejected, never truncated", async () => {
  await assert.rejects(hashPassword("a".repeat(73)), {
    message:
      "failed to hash password: bcrypt: password length exceeds 72 bytes",
  });
  const hash72 = await hashPassword("a".repeat(72));
  assert.equal(await verifyPassword(hash72, "a".repeat(72)), true);
  // Verification does not reject >72-byte candidates: Go compares
  // successfully because key bytes past the first 72 stream bytes
  // are unused (pinned by cross-verify vector).
  assert.equal(await verifyPassword(hash72, "a".repeat(73)), true);
  await assert.rejects(hashPassword("\ud800"), TypeError);
});

test("password policy uses Go's Unicode 15.0 categories, not the runtime's", () => {
  // U+1C89 is Lu in Unicode 16+ but unassigned in 15.0: Go counts
  // it as special, so it cannot satisfy the uppercase rule.
  assert.throws(() => validatePasswordPolicy("\u{1c89}bcdef1!"), {
    message:
      "password does not meet the policy, it needs an uppercase letter",
  });
  // U+10D70 is Ll in Unicode 16+ only.
  assert.throws(() => validatePasswordPolicy("A\u{10d70}BCDE1!"), {
    message:
      "password does not meet the policy, it needs a lowercase letter",
  });
  // U+10D40 is Nd in Unicode 16+ only.
  assert.throws(() => validatePasswordPolicy("Abcdef\u{10d40}!"), {
    message: "password does not meet the policy, it needs a digit",
  });
  // U+0295 is Ll in Unicode 15.0 (reclassified later): Go counts
  // it as lowercase.
  validatePasswordPolicy("A\u{295}BCDE1!");
});

test("lone surrogates fail consistently across policy, hash, and verify", async () => {
  assert.throws(() => validatePasswordPolicy("Abcdef1!\ud800"), TypeError);
  const hash = await hashPassword("Sup3rSecret!");
  await assert.rejects(verifyPassword(hash, "Sup3rSecret!\ud800"), TypeError);
  await assert.rejects(verifyPassword("\ud800", "Sup3rSecret!"), TypeError);
  // A stored hash above the verification cost cap reports false
  // without burning the CPU its cost field demands.
  const planted =
    "$2a$31$" + hash.slice(7);
  assert.equal(await verifyPassword(planted, "Sup3rSecret!"), false);
});
