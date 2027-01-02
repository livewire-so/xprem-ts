import assert from "node:assert/strict";
import test from "node:test";

import { parseReleaseTag, parseVersion } from "./package-release.mjs";

test("only server tags parse as release tags", () => {
  assert.deepEqual(parseReleaseTag("v0.1.0-alpha1"), {
    line: "server",
    version: "0.1.0-alpha1",
  });
  assert.deepEqual(parseReleaseTag("v3.2.10"), {
    line: "server",
    version: "3.2.10",
  });
  // No npm package lines exist in this repo; their old tag
  // namespaces must not parse as anything releasable.
  assert.equal(parseReleaseTag("eoas-v2.4.0"), null);
  assert.equal(parseReleaseTag("control-center-v0.2.0-beta2"), null);
  assert.equal(parseReleaseTag("v1.2.3-test"), null);
  assert.equal(parseReleaseTag("release/v1.2.3"), null);
});

test("prerelease shape is -alpha/-beta/-rc with optional number, no dot", () => {
  assert.equal(parseVersion("2.4.0-alpha1").preTag, "alpha");
  assert.equal(parseVersion("2.4.0-beta").preTag, "beta");
  assert.equal(parseVersion("2.4.0-rc3").preNum, 3);
  assert.equal(parseVersion("2.4.0").preTag, null);
  assert.equal(parseVersion("2.4"), null);
  assert.equal(parseVersion("2.4.0-alpha.1"), null);
});
