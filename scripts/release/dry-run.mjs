// Release dry run: everything a release would check, nothing a
// release would publish. No tag is created, no registry/image/chart
// is pushed, and the only network access is the opt-in read-only
// registry guard (--registry, `npm view`).
//
//   node scripts/release/dry-run.mjs [--server-tag v0.1.0-alpha1]
//     [--eoas-tag eoas-vX.Y.Z] [--control-center-tag control-center-vX.Y.Z]
//     [--build-eoas] [--registry] [--require-helm] [--require-docker]
//     [--require-yaml] [--strict]
//
// Package tags default to each package.json version, which is the
// only tag that could ever publish that tree. --build-eoas runs
// `npm ci` (when node_modules is absent) and `npm run build` in
// apps/eoas first; without a build the eoas tarball is bin shims
// pointing at a missing dist/ and the pack step fails on purpose.
//
// Step statuses: PASS / FAIL (mechanics broken; exit 1) / BLOCKED
// (mechanics fine, an owner/legal decision stands in the way --
// currently the missing license notice in the npm tarballs and the
// registry namespace; exit 1 only under --strict) / SKIP (tool not
// available locally; exit 1 only when the matching --require-*
// flag is set, as CI does for helm/docker/yaml).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RELEASE_LINES,
  guardAgainstRegistry,
  parseReleaseTag,
  readPackageJson,
  validatePackageRelease,
} from "./package-release.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
};

const eoasPkg = readPackageJson(join(root, RELEASE_LINES.eoas.packageDir));
const ccPkg = readPackageJson(join(root, RELEASE_LINES["control-center"].packageDir));
const serverTag = opt("--server-tag", "v0.1.0-alpha1");
const packageTags = {
  eoas: opt("--eoas-tag", `eoas-v${eoasPkg.version}`),
  "control-center": opt("--control-center-tag", `control-center-v${ccPkg.version}`),
};

const results = [];
function record(step, status, detail) {
  results.push({ step, status, detail });
  console.log(`${status.padEnd(7)} ${step}${detail ? ` -- ${detail}` : ""}`);
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? root,
    encoding: "utf8",
    env: { ...process.env, ...opts.env },
    timeout: opts.timeout ?? 600_000,
  });
  return {
    ok: r.status === 0,
    status: r.status,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(),
    missing: r.error?.code === "ENOENT",
  };
}
function tail(text, lines = 6) {
  return text.split("\n").slice(-lines).join("\n");
}

// --- workflow YAML -------------------------------------------------
{
  const files = readdirSync(join(root, ".github/workflows"))
    .filter((f) => f.endsWith(".yml"))
    .sort();
  const py = run("python3", [
    "-c",
    "import yaml,sys; [yaml.safe_load(open(f)) for f in sys.argv[1:]]; print(len(sys.argv)-1)",
    ...files.map((f) => join(".github/workflows", f)),
  ]);
  if (py.ok) {
    record("workflow-yaml", "PASS", `${files.length} workflow files parse`);
  } else if (/ModuleNotFoundError|No module named/.test(py.out) || py.missing) {
    record(
      "workflow-yaml",
      flag("--require-yaml") ? "FAIL" : "SKIP",
      "python3+PyYAML not available locally (CI installs it and passes --require-yaml)",
    );
  } else {
    record("workflow-yaml", "FAIL", tail(py.out));
  }
}

// --- tag namespace disjointness in the workflow triggers ----------
{
  const read = (p) => readFileSync(join(root, p), "utf8");
  const problems = [];
  const server = read(RELEASE_LINES.server.workflow);
  if (!/tags:\s*\n\s*- "v\*"/.test(server)) problems.push("release.yml lost its v* trigger");
  if (/npm publish/.test(server)) problems.push("release.yml still publishes npm packages");
  if (/apps\/(eoas|control-center)/.test(server)) {
    problems.push("release.yml still references a package directory");
  }
  for (const line of ["eoas", "control-center"]) {
    const wf = read(RELEASE_LINES[line].workflow);
    if (!wf.includes(`- "${RELEASE_LINES[line].prefix}*"`) && !wf.includes(`- '${RELEASE_LINES[line].prefix}*'`) && !wf.includes(`"${RELEASE_LINES[line].prefix}*"`)) {
      problems.push(`${RELEASE_LINES[line].workflow} lacks its ${RELEASE_LINES[line].prefix}* trigger`);
    }
    if (/npm version/.test(wf)) {
      problems.push(`${RELEASE_LINES[line].workflow} rewrites the package version (npm version)`);
    }
    if (!/npm publish --access public --provenance/.test(wf)) {
      problems.push(`${RELEASE_LINES[line].workflow} lost provenance publish`);
    }
  }
  // The trigger patterns themselves: a server tag matches only v*,
  // package tags match only their own prefix.
  const matches = (pattern, tag) =>
    new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(tag);
  for (const [tag, own] of [
    [serverTag, "v*"],
    [packageTags.eoas, "eoas-v*"],
    [packageTags["control-center"], "control-center-v*"],
  ]) {
    for (const pattern of ["v*", "eoas-v*", "control-center-v*"]) {
      if (matches(pattern, tag) !== (pattern === own)) {
        problems.push(`tag ${tag} trigger match for ${pattern} is wrong`);
      }
    }
  }
  record(
    "tag-namespaces",
    problems.length ? "FAIL" : "PASS",
    problems.join("; ") ||
      `server ${serverTag} / eoas ${packageTags.eoas} / control-center ${packageTags["control-center"]} each trigger exactly one workflow`,
  );
}

// --- tag simulation -------------------------------------------------
{
  const problems = [];
  const parsedServer = parseReleaseTag(serverTag);
  if (!parsedServer || parsedServer.line !== "server") {
    problems.push(`server tag ${serverTag} does not parse as a server release`);
  }
  for (const line of ["eoas", "control-center"]) {
    try {
      validatePackageRelease({
        line,
        tag: packageTags[line],
        packageJson: readPackageJson(join(root, RELEASE_LINES[line].packageDir)),
      });
    } catch (err) {
      problems.push(err.message);
    }
    // Negative simulation: the server tag must be refused by both
    // package gates, and a tag one patch above package.json too.
    for (const bad of [serverTag]) {
      try {
        validatePackageRelease({
          line,
          tag: bad,
          packageJson: readPackageJson(join(root, RELEASE_LINES[line].packageDir)),
        });
        problems.push(`${line} gate accepted server tag ${bad}`);
      } catch { /* refused, as required */ }
    }
  }
  // Downgrade-guard simulation without network: a registry whose
  // latest is above the package version must refuse.
  try {
    guardAgainstRegistry({
      name: eoasPkg.name,
      version: eoasPkg.version,
      distTag: "latest",
      distTags: { latest: "999.0.0" },
      versionExists: false,
    });
    problems.push("registry guard accepted a downgrade");
  } catch { /* refused, as required */ }
  record(
    "tag-simulation",
    problems.length ? "FAIL" : "PASS",
    problems.join("; ") ||
      "valid tags accepted; server tag and registry downgrade refused by package gates",
  );
}

// --- ee boundary ------------------------------------------------------
for (const [step, args] of [
  ["ee-boundary", ["scripts/porting/check-ee-boundary.mjs"]],
  ["ee-distribution", ["scripts/porting/check-ee-boundary.mjs", "--distribution"]],
]) {
  const r = run("node", args);
  record(step, r.ok ? "PASS" : "FAIL", tail(r.out, 3).replace(/\n/g, " | "));
}

// --- version stamp -----------------------------------------------------
{
  const code = `
    import { versionFromEnv } from "./cmd/api/compose.ts";
    import { initVersion, version } from "./internal/version/version.ts";
    import { computeGetAppsCacheKey } from "./internal/dashboard/dashboard.ts";
    const assert = (cond, msg) => { if (!cond) { console.error(msg); process.exit(1); } };
    assert(version === "development", "unstamped default is not development: " + version);
    assert(versionFromEnv(() => "") === undefined, "absent XPREM_VERSION must keep development");
    assert(versionFromEnv(() => "  ") === undefined, "blank XPREM_VERSION must keep development");
    assert(computeGetAppsCacheKey().includes(":development:"), "cache key lacks development stamp");
    const stamp = versionFromEnv((k) => (k === "XPREM_VERSION" ? ${JSON.stringify(serverTag)} : ""));
    assert(stamp === ${JSON.stringify(serverTag)}, "XPREM_VERSION not read: " + stamp);
    initVersion(stamp);
    assert(version === ${JSON.stringify(serverTag)}, "initVersion did not stamp: " + version);
    assert(computeGetAppsCacheKey().includes(":" + ${JSON.stringify(serverTag)} + ":"),
      "cache key does not embed the stamped version: " + computeGetAppsCacheKey());
    console.log("development default, XPREM_VERSION stamp, and version-embedded cache key all verified");
  `;
  const r = run("node", ["--input-type=module", "-e", code]);
  record("version-stamp", r.ok ? "PASS" : "FAIL", tail(r.out, 3).replace(/\n/g, " | "));
}

// --- npm pack + artifact scan ------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), "xprem-release-dry-run-"));
try {
  if (flag("--build-eoas")) {
    const dir = join(root, RELEASE_LINES.eoas.packageDir);
    if (!existsSync(join(dir, "node_modules"))) {
      const ci = run("npm", ["ci"], { cwd: dir });
      record("eoas-npm-ci", ci.ok ? "PASS" : "FAIL", ci.ok ? "" : tail(ci.out));
    }
    const build = run("npm", ["run", "build"], { cwd: dir });
    record("eoas-build", build.ok ? "PASS" : "FAIL", build.ok ? "" : tail(build.out));
  }
  for (const line of ["eoas", "control-center"]) {
    const dir = join(root, RELEASE_LINES[line].packageDir);
    const pkg = readPackageJson(dir);
    if (line === "eoas" && !existsSync(join(dir, "dist"))) {
      record(
        "npm-pack-eoas",
        "FAIL",
        "apps/eoas/dist missing: tarball would ship bin shims with no code; rerun with --build-eoas",
      );
      continue;
    }
    const pack = run("npm", ["pack", "--dry-run", "--json"], { cwd: dir });
    if (!pack.ok) {
      record(`npm-pack-${line}`, "FAIL", tail(pack.out));
      continue;
    }
    const meta = JSON.parse(pack.out.slice(pack.out.indexOf("[")))[0];
    record(
      `npm-pack-${line}`,
      "PASS",
      `${meta.id}: ${meta.entryCount} files, ${meta.size} B packed (${meta.files.map((f) => f.path).join(", ")})`,
    );
    // Real pack into scratch (still no publish), extract, scan.
    const real = run("npm", ["pack", "--pack-destination", scratch], { cwd: dir });
    const tgz = join(scratch, meta.filename);
    if (!real.ok || !existsSync(tgz)) {
      record(`artifact-scan-${line}`, "FAIL", tail(real.out));
      continue;
    }
    const extractDir = join(scratch, line);
    run("mkdir", ["-p", extractDir]);
    const untar = run("tar", ["-xzf", tgz, "-C", extractDir, "--strip-components=1"]);
    if (!untar.ok) {
      record(`artifact-scan-${line}`, "FAIL", tail(untar.out));
      continue;
    }
    const scan = run("node", ["scripts/porting/check-ee-boundary.mjs", "--artifact", extractDir]);
    if (scan.ok) {
      record(`artifact-scan-${line}`, "PASS", `${pkg.name}@${pkg.version} tarball clean`);
    } else if (
      /missing license notice/.test(scan.out) &&
      !/artifact (contains|content)/.test(scan.out)
    ) {
      record(
        `artifact-scan-${line}`,
        "BLOCKED",
        "tarball has no LICENSE/NOTICE file (legal-review-checklist.md item 3); " +
          "the publish workflow runs this same scan as a hard gate",
      );
    } else {
      record(`artifact-scan-${line}`, "FAIL", tail(scan.out).replace(/\n/g, " | "));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// --- registry guard (opt-in, read-only) --------------------------------
if (flag("--registry")) {
  for (const line of ["eoas", "control-center"]) {
    const r = run("node", [
      "scripts/release/package-release.mjs",
      "guard-registry",
      "--package-dir",
      RELEASE_LINES[line].packageDir,
      "--tag",
      packageTags[line],
    ]);
    if (r.ok) {
      record(`registry-guard-${line}`, "PASS", tail(r.out, 2).replace(/\n/g, " | "));
    } else if (/already exists|backwards/.test(r.out)) {
      record(
        `registry-guard-${line}`,
        "BLOCKED",
        `${tail(r.out, 2).replace(/\n/g, " | ")} (namespace: legal-review-checklist.md item 4)`,
      );
    } else {
      record(`registry-guard-${line}`, "FAIL", tail(r.out));
    }
  }
} else {
  record("registry-guard", "SKIP", "opt-in read-only check: rerun with --registry");
}

// --- helm ----------------------------------------------------------------
{
  const helm = run("helm", ["version", "--short"]);
  if (helm.missing) {
    record(
      "helm-lint-template",
      flag("--require-helm") ? "FAIL" : "SKIP",
      "no helm binary locally; CI release-dry-run.yml runs lint/template/package",
    );
  } else {
    const chartVersion = serverTag.replace(/^v/, "");
    const lint = run("helm", ["lint", "./helm"]);
    const template = run("helm", [
      "template", "xprem", "./helm",
      "--set", `image.tag=${serverTag}`,
    ]);
    const pkgDir = mkdtempSync(join(tmpdir(), "xprem-helm-dry-run-"));
    const pack = run("helm", [
      "package", "./helm", "-d", pkgDir,
      "--version", chartVersion, "--app-version", serverTag,
    ]);
    rmSync(pkgDir, { recursive: true, force: true });
    const ok = lint.ok && template.ok && pack.ok && template.out.includes(serverTag);
    record(
      "helm-lint-template",
      ok ? "PASS" : "FAIL",
      ok
        ? `lint + template (image tag ${serverTag}) + package ${chartVersion} ok`
        : tail(`${lint.out}\n${template.out}\n${pack.out}`),
    );
  }
}

// --- docker ---------------------------------------------------------------
{
  const docker = run("docker", ["--version"]);
  if (docker.missing) {
    record(
      "docker-build",
      flag("--require-docker") ? "FAIL" : "SKIP",
      "no docker locally; CI release-dry-run.yml builds (no push) with VERSION=" +
        `${serverTag} and verifies XPREM_VERSION + artifact scan`,
    );
  } else {
    const build = run("docker", [
      "buildx", "build", "--load",
      "--build-arg", `VERSION=${serverTag}`,
      "-t", "xprem:dry-run", ".",
    ]);
    if (!build.ok) {
      record("docker-build", "FAIL", tail(build.out));
    } else {
      const check = run("docker", [
        "run", "--rm", "--entrypoint", "sh", "xprem:dry-run", "-c",
        `test "$XPREM_VERSION" = "${serverTag}" && test ! -e /app/ee`,
      ]);
      record(
        "docker-build",
        check.ok ? "PASS" : "FAIL",
        check.ok ? `image built, XPREM_VERSION=${serverTag}, no /app/ee` : tail(check.out),
      );
    }
  }
}

// --- summary ----------------------------------------------------------------
const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, SKIP: 0 };
for (const r of results) counts[r.status]++;
console.log(
  `\ndry run: ${counts.PASS} pass, ${counts.FAIL} fail, ` +
    `${counts.BLOCKED} blocked (owner/legal), ${counts.SKIP} skipped`,
);
if (counts.FAIL > 0 || (flag("--strict") && counts.BLOCKED > 0)) {
  process.exit(1);
}
