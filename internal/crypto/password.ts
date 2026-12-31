// Port of password.go. Hashing/verification are async because
// bcrypt yields to the event loop (D-11); Go's synchronous
// signatures become Promise-returning here, and every caller must
// await them (D-22 async-coloring inventory extension recorded at
// integration).

import { utf8Bytes } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";
import {
  compareHashAndPassword,
  type CompareHashOptions,
  defaultCost,
  generateFromPassword,
  type RandomBytes,
} from "./bcrypt.ts";
import {
  isUnicode15Digit,
  isUnicode15Lower,
  isUnicode15Upper,
} from "./unicode15.ts";

// PasswordPolicyMinLength is the minimum length accepted for a
// dashboard user password. The policy below is mirrored in the
// dashboard (apps/dashboard/src/lib/password-policy.ts) so the UI
// can give per-rule feedback before the server is ever hit, keep
// both in sync.
export const passwordPolicyMinLength = 8;

// PasswordPolicyDescription spells out every rule at once, for
// messages that must state the full policy up front, e.g. the seed
// migration's fail-fast, where the operator has no UI checklist to
// look at.
export const passwordPolicyDescription =
  `at least ${passwordPolicyMinLength} characters, an uppercase letter, ` +
  "a lowercase letter, a digit and a special character";

// Go unicode.IsUpper/IsLower/IsDigit are the Lu/Ll/Nd categories of
// Go's Unicode 15.0.0 tables; titlecase (Lt) and other numbers (No)
// count as special, matching Go. The categories come from the
// pinned 15.0.0 ranges in unicode15.ts, never from the runtime's
// Unicode property escapes, whose newer Unicode would classify
// post-15.0 code points as letters/digits where Go counts them as
// special (and would miss U+0295, Ll in 15.0, reclassified since).

// ValidatePasswordPolicy rejects passwords that miss any of the
// policy rules: minimum length, one uppercase letter, one lowercase
// letter, one digit and one special (non-alphanumeric) character.
// The error lists every failing rule at once so the user does not
// discover them one 400 at a time.
export function validatePasswordPolicy(password: string): void {
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  let hasSpecial = false;
  let runeCount = 0;
  // Count runes (code points), not bytes or UTF-16 units: "Ääää" is
  // 8 bytes but only 4 characters, and the dashboard mirror counts
  // characters too. A lone surrogate has no Go byte representation:
  // reject it with TypeError here exactly as hashPassword's UTF-8
  // encoding does, so a password cannot pass the policy and then
  // fail (or hash differently) at hashing time.
  for (const rune of password) {
    const codePoint = rune.codePointAt(0) as number;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      throw new TypeError(
        "password contains a lone surrogate and cannot be encoded as UTF-8",
      );
    }
    runeCount++;
    if (isUnicode15Upper(codePoint)) {
      hasUpper = true;
    } else if (isUnicode15Lower(codePoint)) {
      hasLower = true;
    } else if (isUnicode15Digit(codePoint)) {
      hasDigit = true;
    } else {
      hasSpecial = true;
    }
  }

  const missing: string[] = [];
  if (runeCount < passwordPolicyMinLength) {
    missing.push(`at least ${passwordPolicyMinLength} characters`);
  }
  if (!hasUpper) missing.push("an uppercase letter");
  if (!hasLower) missing.push("a lowercase letter");
  if (!hasDigit) missing.push("a digit");
  if (!hasSpecial) missing.push("a special character");
  if (missing.length > 0) {
    throw new PortError(
      `password does not meet the policy, it needs ${missing.join(", ")}`,
    );
  }
}

// HashPassword hashes a user password with bcrypt. This is
// deliberately not HashPlaintextAPIKey: API keys carry 32 bytes of
// entropy so a fast SHA-256 is fine, but user passwords are
// low-entropy and need a slow, salted KDF. Passwords over 72 bytes
// are rejected with Go's wrapped error, never truncated.
export async function hashPassword(
  password: string,
  randomBytes?: RandomBytes,
): Promise<string> {
  // utf8Bytes rejects lone surrogates with TypeError before hashing
  // (PORTING.md section 3); that is not a bcrypt failure and is not
  // wrapped.
  const passwordBytes = utf8Bytes(password);
  try {
    return await generateFromPassword(passwordBytes, defaultCost, randomBytes);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`failed to hash password: ${detail}`, { causes: [err] });
  }
}

// VerifyPassword reports whether password matches the stored bcrypt
// hash. A malformed stored hash reports false, as in Go. A lone
// surrogate in either argument throws TypeError instead of silently
// hashing substituted bytes or reporting a mismatch. The optional
// verification cost cap (bcrypt.ts) applies here too: a stored hash
// above the cap reports false without burning the CPU its cost
// field demands.
export async function verifyPassword(
  hashedPassword: string,
  password: string,
  options?: CompareHashOptions,
): Promise<boolean> {
  const passwordBytes = utf8Bytes(password);
  try {
    await compareHashAndPassword(hashedPassword, passwordBytes, options);
    return true;
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return false;
  }
}
