// Port of internal/providers/expo/auth_test.go.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasCredential } from "./expo.ts";

test("hasCredential", () => {
  assert.equal(
    hasCredential({ token: null, sessionSecret: null }),
    false,
    "empty auth must not count as a credential",
  );
  assert.equal(
    hasCredential({ token: "  ", sessionSecret: null }),
    false,
    "whitespace-only token must not count as a credential",
  );
  assert.equal(
    hasCredential({ token: "token", sessionSecret: null }),
    true,
    "non-blank token must count as a credential",
  );
  assert.equal(
    hasCredential({ token: null, sessionSecret: "session-secret" }),
    true,
    "expo-cli session must count as a credential",
  );
});
