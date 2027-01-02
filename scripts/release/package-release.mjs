// Server release-tag logic. There is one release line:
//
//   server  vX.Y.Z[-(alpha|beta|rc)N]  -> release.yml
//
// This repo publishes no npm packages: the eoas CLI and
// control-center are consumed from upstream npm at the tracked
// upstream release (docs/porting/version-compatibility.md), so
// there are no package tag namespaces to keep disjoint.
//
// Usage:
//   node scripts/release/package-release.mjs validate-server-tag \
//     --tag v0.1.0-alpha1

import { fileURLToPath } from "node:url";

export const RELEASE_LINES = {
  server: { prefix: "v", workflow: ".github/workflows/release.yml" },
};

// Prerelease shape create-tag.yml accepts: -alpha / -beta / -rc
// with an optional number and no dot (v1.2.3-beta1). Anything else
// would be routed to a stable GitHub release by mistake.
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
        `::error::Tag must look like v1.2.3, v1.2.3-beta1, v1.2.3-alpha2 or v1.2.3-rc1, got: ${tag}`,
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
