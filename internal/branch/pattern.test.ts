import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { matchPattern, collapseWildcards } from "./pattern.ts";

test("TestMatchPattern", async (t: TestContext) => {
  const cases: [string, string, boolean][] = [
    ["production", "production", true], ["production", "Production", false], ["production", "production-eu", false],
    ["*", "anything", true], ["*", "", true], ["pr-*", "pr-482", true], ["pr-*", "pr-", true], ["pr-*", "pr", false], ["pr-*", "release-pr-482", false],
    ["*-staging", "eu-staging", true], ["*-staging", "staging", false], ["pr-*-eu", "pr-482-eu", true], ["pr-*-eu", "pr-eu", false],
    ["ab*ba", "aba", false], ["ab*ba", "abba", true], ["a*b*c", "azzbzzc", true], ["a*b*c", "azzc", false], ["beta[eu]", "beta[eu]", true],
  ];
  for (const [pattern, name, want] of cases) await t.test(`${pattern}/${name}`, () => assert.equal(matchPattern(pattern, name), want));
});
test("TestCollapseWildcards", () => {
  const cases = [["**", "*"], ["****", "*"], ["pr-**", "pr-*"], ["pr-***-eu", "pr-*-eu"], ["production", "production"]];
  for (const [pattern, want] of cases) assert.equal(collapseWildcards(pattern), want);
});
test("TestEmptyPatternMatchesNothing", () => {
  for (const name of ["production", "pr-482", "*", "a", ""]) assert.equal(matchPattern("", name), false, name);
});
test("TestEmptyPatternMatchesTheEmptyNameEither", () => assert.equal(matchPattern("", ""), false));
