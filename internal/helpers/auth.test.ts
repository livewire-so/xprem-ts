import assert from "node:assert/strict";
import { test } from "node:test";
import { getAuth, getBearerToken, getExpoAuth, maskKeyPath, maskSecret } from "./auth.ts";

function requestWith(headers: Record<string, string>): Request {
  return new Request("http://localhost/", { headers });
}

test("TestGetExpoAuthReadsAccessTokenHeader", () => {
  const req = requestWith({
    Authorization: "Bearer dashboard-token",
    "X-Expo-Access-Token": "expo-token",
  });
  const auth = getExpoAuth(req);
  assert.equal(auth.token, "expo-token");
  assert.equal(auth.sessionSecret, null);
});

test("TestGetExpoAuthIgnoresExpoSession", () => {
  const req = requestWith({
    Authorization: "Bearer dashboard-token",
    "expo-session": "session-secret",
  });
  const auth = getExpoAuth(req);
  assert.equal(auth.token, null);
  assert.equal(auth.sessionSecret, null);
});

test("TestGetExpoAuthIgnoresDashboardAuthorization", () => {
  const req = requestWith({ Authorization: "Bearer dashboard-token" });
  const auth = getExpoAuth(req);
  assert.equal(auth.token, null);
  assert.equal(auth.sessionSecret, null);
});

test("getAuth prefers bearer token, then expo-session", () => {
  assert.deepEqual(
    getAuth(requestWith({ Authorization: "Bearer abc", "expo-session": "s" })),
    { token: "abc", sessionSecret: null },
  );
  assert.deepEqual(
    getAuth(requestWith({ "expo-session": "s" })),
    { token: null, sessionSecret: "s" },
  );
  assert.deepEqual(getAuth(requestWith({})), { token: null, sessionSecret: null });
  // Empty bearer token falls through to the session secret.
  assert.deepEqual(
    getAuth(requestWith({ Authorization: "Bearer ", "expo-session": "s" })),
    { token: null, sessionSecret: "s" },
  );
});

test("getBearerToken preserves strings.Split semantics", () => {
  const cases: [string, string][] = [
    ["Bearer abc", "abc"],
    ["Bearer Bearer abc", ""],
    ["xBearer y", "y"],
    ["Bearer ", ""],
    ["bearer abc", ""],
    ["Bearer", ""],
    ["", ""],
  ];
  for (const [header, want] of cases) {
    assert.equal(getBearerToken(requestWith({ Authorization: header })), want, header);
  }
  assert.equal(getBearerToken(requestWith({})), "");
});

test("maskSecret", () => {
  assert.equal(maskSecret(""), "***");
  assert.equal(maskSecret("abcd"), "***");
  assert.equal(maskSecret("abcde"), "***abcde");
  assert.equal(maskSecret("abcdefghij"), "***abcde");
});

test("maskKeyPath", () => {
  assert.equal(maskKeyPath(""), "");
  assert.equal(maskKeyPath("   "), "");
  assert.equal(maskKeyPath("/"), ".../[Configured File]");
  assert.equal(maskKeyPath("."), ".../[Configured File]");
  assert.equal(maskKeyPath("/keys/private.pem"), ".../private.pem");
  assert.equal(maskKeyPath("  /x/y.pem  "), ".../y.pem");
  assert.equal(maskKeyPath("relative/key.pem"), ".../key.pem");
});
