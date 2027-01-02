import assert from "node:assert/strict";
import test from "node:test";

import { parseReleaseTag, parseVersion } from "./package-release.mjs";

test("only server tags parse as release tags", () => {
  assert.deepEqual(parseReleaseTag("v3.2.10-ts.1"), {
    line: "server",
    version: "3.2.10-ts.1",
  });
  assert.deepEqual(parseReleaseTag("v3.2.10-ts.2-beta1"), {
    line: "server",
    version: "3.2.10-ts.2-beta1",
  });
  // A bare upstream-shaped tag is never a fork release.
  assert.equal(parseReleaseTag("v3.2.10"), null);
  // No npm package lines exist in this repo; their old tag
  // namespaces must not parse as anything releasable.
  assert.equal(parseReleaseTag("eoas-v2.4.0"), null);
  assert.equal(parseReleaseTag("control-center-v0.2.0-beta2"), null);
  assert.equal(parseReleaseTag("v1.2.3-test"), null);
  assert.equal(parseReleaseTag("release/v1.2.3"), null);
});

test("version shape is X.Y.Z-ts.N plus optional -alpha/-beta/-rc, no dot", () => {
  assert.equal(parseVersion("3.2.10-ts.1").tsNum, 1);
  assert.equal(parseVersion("3.2.10-ts.1").preTag, null);
  assert.equal(parseVersion("3.2.10-ts.2-alpha1").preTag, "alpha");
  assert.equal(parseVersion("3.2.10-ts.2-beta").preTag, "beta");
  assert.equal(parseVersion("3.2.10-ts.2-rc3").preNum, 3);
  assert.equal(parseVersion("3.2.10"), null);
  assert.equal(parseVersion("3.2.10-ts"), null);
  assert.equal(parseVersion("3.2-ts.1"), null);
  assert.equal(parseVersion("3.2.10-ts.1-alpha.1"), null);
});
