import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTimestamp, normalizeTimestampToDuration } from "./time.ts";

test("normalizeTimestamp", () => {
  const cases: [bigint, bigint][] = [[0n, 0n], [-42n, -42000000n], [9999999999999n, 9999999999999000000n], [10000000000000n, 1000000000000000000n], [17000000000001n, 1700000000000000000n]];
  for (const [value, expected] of cases) assert.equal(normalizeTimestamp(value), expected);
});
test("normalizeTimestampToDuration", () => {
  assert.equal(normalizeTimestampToDuration(17000000000001n), 1700000000000000000n);
  assert.equal(normalizeTimestampToDuration(9999999999999n), 9223372036854775807n);
});
