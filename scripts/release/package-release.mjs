// Server release-tag logic. There is one release line:
//
//   server  vX.Y.Z  -> release.yml
//
// Versioning follows the tracked upstream release exactly
// (owner decision 2027-01-02): the tag, Docker image tag, Helm
// chart version, and runtime version string are the upstream
// version with no fork suffix. Any suffix (-ts.N, -N, -beta1,
// ...) is rejected. Fork-only fixes do not get their own
// version; they ship with the next upstream release sync
// (docs/porting/version-compatibility.md).
//
// This repo publishes no npm packages: the eoas CLI and
// control-center are consumed from upstream npm at the tracked
// upstream release, so there are no package tag namespaces.
//
// Usage:
//   node scripts/release/package-release.mjs validate-server-tag \
//     --tag v3.2.10

import { fileURLToPath } from "node:url";

export const RELEASE_LINES = {
  server: { prefix: "v", workflow: ".github/workflows/release.yml" },
};

// Version shape create-tag.yml accepts: exactly the tracked
// upstream X.Y.Z, nothing after it. Keep in sync with
// .github/workflows/create-tag.yml.
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseVersion(version) {
  const m = VERSION_RE.exec(version ?? "");
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    raw: version,
  };
}

// parseReleaseTag returns { line: "server", version } or null.
export function parseReleaseTag(tag) {
  if (!tag.startsWith(RELEASE_LINES.server.prefix)) return null;
  const version = tag.slice(RELEASE_LINES.server.prefix.length);
  return parseVersion(version) ? { line: "server", version } : null;
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

function main(argv) {
  const [command] = argv;
  if (command === "validate-server-tag") {
    const tag = argValue(argv, "--tag") ?? "";
    const parsed = parseReleaseTag(tag);
    if (!parsed) {
      console.error(
        `::error::Tag must be exactly the tracked upstream version, e.g. v3.2.10 (no suffix), got: ${tag}`,
      );
      process.exit(1);
    }
    console.log(`server release tag ok: ${tag} (version ${parsed.version})`);
    return;
  }
  console.error(
    "usage: package-release.mjs validate-server-tag --tag <tag>",
  );
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
