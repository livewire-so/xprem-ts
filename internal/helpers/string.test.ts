import { test } from "node:test";
import assert from "node:assert/strict";
import { stringInSlice, stringOrNil } from "./string.ts";

test("stringInSlice", () => {
  const cases: [string, string[], boolean][] = [["x", ["a", "x"], true], ["x", ["a"], false], ["x", [], false]];
  for (const [value, list, expected] of cases) assert.equal(stringInSlice(value, list), expected);
});
test("stringOrNil", () => {
  for (const [value, expected] of [["", null], ["x", "x"]] as const) assert.equal(stringOrNil(value), expected);
});
