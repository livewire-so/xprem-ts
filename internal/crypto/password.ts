// Port of password.go. Hashing/verification are async because
// bcrypt yields to the event loop (D-11); Go's synchronous
// signatures become Promise-returning here, and every caller must
// await them (D-22 async-coloring inventory extension recorded at
// integration).

import { utf8Bytes } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";
import {
  compareHashAndPassword,
  defaultCost,
  generateFromPassword,
  type RandomBytes,
} from "./bcrypt.ts";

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

// Go unicode.IsUpper/IsLower/IsDigit are the Lu/Ll/Nd categories;
// titlecase (Lt) and other numbers (No) count as special, matching
// Go. Unicode property escapes carry the same categories (the
// Unicode version may differ from Go's table at the margins).
const upperPattern = /\p{Lu}/u;
const lowerPattern = /\p{Ll}/u;
const digitPattern = /\p{Nd}/u;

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
  // characters too.
  for (const rune of password) {
    runeCount++;
    if (upperPattern.test(rune)) {
      hasUpper = true;
    } else if (lowerPattern.test(rune)) {
      hasLower = true;
    } else if (digitPattern.test(rune)) {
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
// surrogate in the candidate password throws TypeError instead of
// silently hashing substituted bytes.
export async function verifyPassword(
  hashedPassword: string,
  password: string,
): Promise<boolean> {
  const passwordBytes = utf8Bytes(password);
  try {
    await compareHashAndPassword(hashedPassword, passwordBytes);
    return true;
  } catch {
    return false;
  }
}
