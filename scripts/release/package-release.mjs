// Shared release-tag logic for the three independent release lines:
//
//   server          vX.Y.Z[-(alpha|beta|rc)N]              -> release.yml
//   eoas            eoas-vX.Y.Z[-(alpha|beta|rc)N]         -> release-eoas.yml
//   control-center  control-center-vX.Y.Z[-(alpha|beta|rc)N]
//                                                          -> release-control-center.yml
//
// The namespaces are disjoint by construction: a server tag never
// matches a package workflow trigger and a package tag never matches
// the server `v*` trigger, so no release line can overwrite another
// line's version. A package release additionally requires the tag
// version to equal the package.json version exactly -- the tag is a
// trigger and a confirmation, never a version source that rewrites
// the package (the old server-tag matrix ran `npm version` from the
// server tag, which would have downgraded eoas below its lineage).
//
// Usage:
//   node scripts/release/package-release.mjs validate \
//     --package-dir apps/eoas --tag eoas-v2.3.0 [--github-output]
//   node scripts/release/package-release.mjs guard-registry \
//     --package-dir apps/eoas --tag eoas-v2.3.0
//   node scripts/release/package-release.mjs validate-server-tag \
//     --tag v0.1.0-alpha1
//
// guard-registry is read-only (`npm view`) and fail-closed: it
// refuses when the version already exists on the registry or would
// move the target dist-tag backwards. A 404 (never published) is
// the only registry answer that passes without a comparison.

import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_LINES = {
  server: { prefix: "v", workflow: ".github/workflows/release.yml" },
  eoas: {
    prefix: "eoas-v",
    workflow: ".github/workflows/release-eoas.yml",
    packageDir: "apps/eoas",
  },
  "control-center": {
    prefix: "control-center-v",
    workflow: ".github/workflows/release-control-center.yml",
    packageDir: "apps/control-center",
  },
};

// Same prerelease shape create-tag.yml has always accepted for the
// server line: -alpha / -beta / -rc with an optional number and no
// dot (v1.2.3-beta1). Anything else would be routed to the npm
// `latest` dist-tag and a stable GitHub release by mistake.
const VERSION_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(\d*))?$/;

export function parseVersion(version) {
  const m = VERSION_RE.exec(version ?? "");
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    preTag: m[4] ?? null,
    preNum: m[5] === undefined || m[5] === "" ? null : Number(m[5]),
    raw: version,
  };
}

// Registry versions may use dotted prereleases (3.0.0-alpha.1) even
// though our tags do not, so comparison accepts the wider semver
// prerelease shape.
const REGISTRY_VERSION_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseRegistryVersion(version) {
  const m = REGISTRY_VERSION_RE.exec(version ?? "");
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : null,
    raw: version,
  };
}

export function compareVersions(a, b) {
  const pa = a.pre !== undefined ? a : toRegistryShape(a);
  const pb = b.pre !== undefined ? b : toRegistryShape(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    if (xn) return -1;
    if (yn) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function toRegistryShape(parsed) {
  if (!parsed.preTag) return { core: parsed.core, pre: null, raw: parsed.raw };
  const pre = [parsed.preTag];
  if (parsed.preNum !== null) pre.push(String(parsed.preNum));
  return { core: parsed.core, pre, raw: parsed.raw };
}

export function distTagFor(version) {
  const parsed = parseVersion(version);
  if (!parsed) return null;
  return parsed.preTag ?? "latest";
}

// parseReleaseTag returns { line, version } or null. The server
// prefix "v" is checked last so package tags can never be read as
// server tags (they do not start with "v" anyway; the order makes
// the disjointness explicit rather than incidental).
export function parseReleaseTag(tag) {
  for (const line of ["eoas", "control-center", "server"]) {
    const { prefix } = RELEASE_LINES[line];
    if (tag.startsWith(prefix)) {
      const version = tag.slice(prefix.length);
      if (parseVersion(version)) return { line, version };
      return null;
    }
  }
  return null;
}

export function readPackageJson(packageDir) {
  return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
}

// validatePackageRelease is the gate both package workflows run
// before install/build/publish. Throws with a ::error::-ready
// message on any mismatch; returns the release facts on success.
export function validatePackageRelease({ line, tag, packageJson }) {
  const expected = RELEASE_LINES[line];
  if (!expected?.packageDir) throw new Error(`unknown package line: ${line}`);
  const parsedTag = parseReleaseTag(tag);
  if (!parsedTag || parsedTag.line !== line) {
    throw new Error(
      `Tag ${tag} is not a ${line} release tag ` +
        `(${expected.prefix}X.Y.Z, optionally -(alpha|beta|rc)N). ` +
        `Server tags (vX.Y.Z) release the server only and never publish npm packages.`,
    );
  }
  if (!parseVersion(packageJson.version)) {
    throw new Error(
      `${packageJson.name} package.json version ${packageJson.version} ` +
        `is not a releasable X.Y.Z[-(alpha|beta|rc)N] version.`,
    );
  }
  if (parsedTag.version !== packageJson.version) {
    throw new Error(
      `Tag version ${parsedTag.version} does not equal ${packageJson.name}@` +
        `${packageJson.version} in package.json. Bump package.json in a ` +
        `reviewed commit first, then tag ${expected.prefix}${packageJson.version}; ` +
        `the workflow never rewrites the package version from a tag.`,
    );
  }
  return {
    line,
    name: packageJson.name,
    version: packageJson.version,
    distTag: distTagFor(packageJson.version),
  };
}

// guardAgainstRegistry decides from already-fetched registry facts
// so it is unit-testable without network. `distTags` is the
// registry's dist-tags map, or null when the package has never been
// published. `versionExists` is whether name@version is taken.
export function guardAgainstRegistry({ name, version, distTag, distTags, versionExists }) {
  if (versionExists) {
    throw new Error(
      `${name}@${version} already exists on the registry; npm versions are ` +
        `immutable. Bump package.json and tag the new version instead.`,
    );
  }
  if (distTags === null) return { firstPublish: true, current: null };
  const current = distTags[distTag];
  if (current === undefined) return { firstPublish: false, current: null };
  const currentParsed = parseRegistryVersion(current);
  const nextParsed = parseRegistryVersion(version);
  if (!currentParsed || !nextParsed) {
    throw new Error(
      `Cannot semver-compare ${name}@${version} against registry ` +
        `${distTag}=${current}; refusing to publish.`,
    );
  }
  if (compareVersions(nextParsed, currentParsed) <= 0) {
    throw new Error(
      `Publishing ${name}@${version} would move the ${distTag} dist-tag ` +
        `backwards from ${current}. This is the downgrade the split ` +
        `release lines exist to prevent; bump above ${current}, or resolve ` +
        `the namespace question (docs/porting/legal-review-checklist.md) ` +
        `before publishing under this name.`,
    );
  }
  return { firstPublish: false, current };
}

function npmView(args) {
  try {
    const out = execFileSync("npm", ["view", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, value: JSON.parse(out) };
  } catch (err) {
    const stderr = String(err.stderr ?? "");
    if (/E404|404 Not Found/.test(stderr)) return { ok: false, notFound: true };
    throw new Error(`npm view ${args.join(" ")} failed: ${stderr.trim() || err.message}`);
  }
}

export function fetchRegistryGuard(release) {
  const tags = npmView([release.name, "dist-tags"]);
  const exists = npmView([`${release.name}@${release.version}`, "version"]);
  return guardAgainstRegistry({
    ...release,
    distTags: tags.ok ? tags.value : null,
    versionExists: exists.ok,
  });
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

function lineForPackageDir(packageDir) {
  for (const [line, cfg] of Object.entries(RELEASE_LINES)) {
    if (cfg.packageDir === packageDir) return line;
  }
  throw new Error(`no release line owns package dir ${packageDir}`);
}

function main(argv) {
  const [command] = argv;
  if (command === "validate-server-tag") {
    const tag = argValue(argv, "--tag") ?? "";
    const parsed = parseReleaseTag(tag);
    if (!parsed || parsed.line !== "server") {
      console.error(
        `::error::Tag must look like v1.2.3, v1.2.3-beta1, v1.2.3-alpha2 or v1.2.3-rc1, got: ${tag}`,
      );
      process.exit(1);
    }
    console.log(`server release tag ok: ${tag} (version ${parsed.version})`);
    return;
  }
  if (command === "validate" || command === "guard-registry") {
    const packageDir = argValue(argv, "--package-dir");
    const tag = argValue(argv, "--tag") ?? "";
    if (!packageDir) {
      console.error("::error::--package-dir is required");
      process.exit(1);
    }
    const line = lineForPackageDir(packageDir);
    let release;
    try {
      release = validatePackageRelease({
        line,
        tag,
        packageJson: readPackageJson(packageDir),
      });
    } catch (err) {
      console.error(`::error::${err.message}`);
      process.exit(1);
    }
    console.log(
      `package release ok: ${release.name}@${release.version} ` +
        `(tag ${tag}, dist-tag ${release.distTag})`,
    );
    if (argv.includes("--github-output") && process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `name=${release.name}\nversion=${release.version}\ndist_tag=${release.distTag}\n`,
      );
    }
    if (command === "guard-registry") {
      try {
        const guard = fetchRegistryGuard(release);
        console.log(
          guard.firstPublish
            ? `registry guard ok: ${release.name} has never been published`
            : `registry guard ok: ${release.distTag} moves ` +
                `${guard.current ?? "(unset)"} -> ${release.version}`,
        );
      } catch (err) {
        console.error(`::error::${err.message}`);
        process.exit(1);
      }
    }
    return;
  }
  console.error(
    "usage: package-release.mjs validate|guard-registry --package-dir <dir> --tag <tag> [--github-output]\n" +
      "       package-release.mjs validate-server-tag --tag <tag>",
  );
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
