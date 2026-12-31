// Port of internal/providers/expo/expo_cache_test.go.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appNameCacheKey,
  channelMappingCacheKey,
  credentialFingerprint,
  initExpoProvider,
  selfUsernameCacheKey,
  userAccountSessionCacheKey,
  userAccountTokenCacheKey,
} from "./expo_cache.ts";

// Serialized-payload cache keys must embed the release version, see the
// matching test in internal/services.
test("provider cache keys embed release version", () => {
  initExpoProvider({ version: "v9.9.9-test" });
  const keys: Record<string, string> = {
    userAccountToken: userAccountTokenCacheKey("token"),
    userAccountSession: userAccountSessionCacheKey("secret"),
    selfUsername: selfUsernameCacheKey("token"),
    appName: appNameCacheKey("app", "token"),
    channelMapping: channelMappingCacheKey("app", "channel"),
  };
  for (const [name, key] of Object.entries(keys)) {
    assert.ok(key.includes("v9.9.9-test"), `${name} cache key ${key}`);
  }
  // Tokens are hashed, never stored in the key.
  assert.ok(!keys.userAccountToken.includes(":token:token"));
  assert.match(
    keys.userAccountToken,
    /^expo-provider:user-account:v9\.9\.9-test:token:[0-9a-f]{64}$/,
  );
});

test("credentialFingerprint", () => {
  assert.equal(credentialFingerprint({ token: null, sessionSecret: null }), "");
  assert.equal(credentialFingerprint({ token: "", sessionSecret: "" }), "");
  assert.match(
    credentialFingerprint({ token: "t", sessionSecret: "s" }),
    /^token:[0-9a-f]{64}$/,
  );
  assert.match(
    credentialFingerprint({ token: null, sessionSecret: "s" }),
    /^session:[0-9a-f]{64}$/,
  );
});
