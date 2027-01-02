import assert from "node:assert/strict";
import test from "node:test";

import { parseReleaseTag, parseVersion } from "./package-release.mjs";

test("only bare upstream-version server tags parse as release tags", () => {
  assert.deepEqual(parseReleaseTag("v3.2.10"), {
    line: "server",
    version: "3.2.10",
  });
  // Any fork/prerelease suffix is rejected: versioning follows
  // the tracked upstream release exactly.
  assert.equal(parseReleaseTag("v3.2.10-ts.1"), null);
  assert.equal(parseReleaseTag("v3.2.10-1"), null);
  assert.equal(parseReleaseTag("v3.2.10-beta1"), null);
  // No npm package lines exist in this repo; their old tag
  // namespaces must not parse as anything releasable.
  assert.equal(parseReleaseTag("eoas-v2.4.0"), null);
  assert.equal(parseReleaseTag("control-center-v0.2.0-beta2"), null);
  assert.equal(parseReleaseTag("v1.2.3-test"), null);
  assert.equal(parseReleaseTag("release/v1.2.3"), null);
});

test("version shape is exactly X.Y.Z", () => {
  assert.deepEqual(parseVersion("3.2.10").core, [3, 2, 10]);
  assert.equal(parseVersion("3.2.10-ts.1"), null);
  assert.equal(parseVersion("3.2.10-1"), null);
  assert.equal(parseVersion("3.2"), null);
  assert.equal(parseVersion("3.2.10.1"), null);
});
