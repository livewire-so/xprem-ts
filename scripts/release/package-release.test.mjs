import assert from "node:assert/strict";
import test from "node:test";

import {
  compareVersions,
  distTagFor,
  guardAgainstRegistry,
  parseRegistryVersion,
  parseReleaseTag,
  parseVersion,
  validatePackageRelease,
} from "./package-release.mjs";

test("tag namespaces are disjoint across release lines", () => {
  assert.deepEqual(parseReleaseTag("v0.1.0-alpha1"), {
    line: "server",
    version: "0.1.0-alpha1",
  });
  assert.deepEqual(parseReleaseTag("eoas-v2.4.0"), {
    line: "eoas",
    version: "2.4.0",
  });
  assert.deepEqual(parseReleaseTag("control-center-v0.2.0-beta2"), {
    line: "control-center",
    version: "0.2.0-beta2",
  });
  // A package tag must never be readable as a server tag and the
  // reverse: that disjointness is what keeps a server tag from
  // publishing npm packages ever again.
  assert.equal(parseReleaseTag("eoas-v2.4.0").line === "server", false);
  assert.equal(parseReleaseTag("v2.4.0").line === "eoas", false);
  assert.equal(parseReleaseTag("v1.2.3-test"), null);
  assert.equal(parseReleaseTag("eoas-2.4.0"), null);
  assert.equal(parseReleaseTag("release/v1.2.3"), null);
});

test("package release requires tag version == package.json version", () => {
  const pkg = { name: "eoas", version: "2.3.0" };
  assert.deepEqual(
    validatePackageRelease({ line: "eoas", tag: "eoas-v2.3.0", packageJson: pkg }),
    { line: "eoas", name: "eoas", version: "2.3.0", distTag: "latest" },
  );
  // The historical failure mode: a server tag reaching the package.
  assert.throws(
    () => validatePackageRelease({ line: "eoas", tag: "v0.1.0-alpha1", packageJson: pkg }),
    /not a eoas release tag/,
  );
  // Tag ahead of or behind package.json: both refuse, the workflow
  // never rewrites the version to make them agree.
  assert.throws(
    () => validatePackageRelease({ line: "eoas", tag: "eoas-v2.4.0", packageJson: pkg }),
    /does not equal/,
  );
  assert.throws(
    () => validatePackageRelease({ line: "eoas", tag: "eoas-v2.2.0", packageJson: pkg }),
    /does not equal/,
  );
  // The other package's tag does not release this package.
  assert.throws(
    () =>
      validatePackageRelease({
        line: "eoas",
        tag: "control-center-v2.3.0",
        packageJson: pkg,
      }),
    /not a eoas release tag/,
  );
});

test("prerelease versions route to their dist-tag, stable to latest", () => {
  assert.equal(distTagFor("2.4.0-alpha1"), "alpha");
  assert.equal(distTagFor("2.4.0-beta"), "beta");
  assert.equal(distTagFor("2.4.0-rc3"), "rc");
  assert.equal(distTagFor("2.4.0"), "latest");
  assert.equal(distTagFor("2.4"), null);
  assert.equal(parseVersion("2.4.0-alpha.1"), null); // dotted form is not a tag shape here
});

test("registry guard refuses duplicates and dist-tag downgrades", () => {
  const base = { name: "eoas", version: "2.3.0", distTag: "latest" };
  assert.throws(
    () => guardAgainstRegistry({ ...base, distTags: { latest: "2.3.0" }, versionExists: true }),
    /already exists/,
  );
  assert.throws(
    () => guardAgainstRegistry({ ...base, distTags: { latest: "3.2.10" }, versionExists: false }),
    /move the latest dist-tag backwards/,
  );
  assert.throws(
    () => guardAgainstRegistry({ ...base, distTags: { latest: "2.3.0" }, versionExists: false }),
    /backwards/,
  );
  assert.deepEqual(
    guardAgainstRegistry({ ...base, version: "3.3.0", distTags: { latest: "3.2.10" }, versionExists: false }),
    { firstPublish: false, current: "3.2.10" },
  );
  assert.deepEqual(
    guardAgainstRegistry({ ...base, distTags: null, versionExists: false }),
    { firstPublish: true, current: null },
  );
  // Prerelease line: only its own dist-tag is compared.
  assert.throws(
    () =>
      guardAgainstRegistry({
        name: "eoas",
        version: "2.9.0-alpha1",
        distTag: "alpha",
        distTags: { latest: "3.2.10", alpha: "3.0.0-alpha.1" },
        versionExists: false,
      }),
    /backwards/,
  );
});

test("version comparison handles dotted registry prereleases", () => {
  const cmp = (a, b) =>
    compareVersions(parseRegistryVersion(a), parseRegistryVersion(b));
  assert.ok(cmp("3.2.10", "2.3.0") > 0);
  assert.ok(cmp("1.0.0", "1.0.0-rc1") > 0);
  assert.ok(cmp("1.0.0-alpha.2", "1.0.0-alpha.10") < 0);
  assert.equal(cmp("1.0.0+build", "1.0.0"), 0);
});
