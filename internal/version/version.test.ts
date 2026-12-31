import { test } from "node:test";
import assert from "node:assert/strict";
import { initVersion, version } from "./version.ts";
import * as versionModule from "./version.ts";

test("default is development, composition stamps through initVersion", () => {
  assert.equal(version, "development");
  try {
    initVersion("1.2.3");
    // The imported binding is live: readers at call time see the stamp
    // without re-importing.
    assert.equal(version, "1.2.3");
    assert.equal(versionModule.version, "1.2.3");
  } finally {
    initVersion("development");
  }
  assert.equal(version, "development");
});
