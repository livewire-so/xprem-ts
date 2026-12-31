import { test } from "node:test";
import assert from "node:assert/strict";
import { stringInSlice, stringOrNil } from "./string.ts";

test("stringInSlice", () => {
  const cases: [string, string[], boolean][] = [["x", ["a", "x"], true], ["x", ["a"], false], ["x", [], false]];
  for (const [value, list, expected] of cases) assert.equal(stringInSlice(value, list), expected);
  // Go nil slice: contains nothing, does not throw.
  assert.equal(stringInSlice("x", null), false);
  assert.equal(stringInSlice("x", undefined), false);
});
test("stringOrNil", () => {
  for (const [value, expected] of [["", null], ["x", "x"]] as const) assert.equal(stringOrNil(value), expected);
});
