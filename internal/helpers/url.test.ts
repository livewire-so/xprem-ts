import { test } from "node:test";
import assert from "node:assert/strict";
import { isValidUrl } from "./url.ts";

test("isValidUrl", () => {
  const cases: [string, boolean][] = [["https://example.com/path", true], ["http://host", true], ["example.com", false], ["//host/path", false], ["mailto:a@b.com", false], ["ftp://host/x", true], ["http://", false], ["://x", false], ["", false], ["https://exa mple.com", false], ["http://[::1]:8080/x", true]];
  for (const [value, expected] of cases) assert.equal(isValidUrl(value), expected, value);
});
