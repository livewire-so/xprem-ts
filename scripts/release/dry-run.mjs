// Release dry run: everything a server release would check,
// nothing a release would publish. No tag is created and no
// image/chart is pushed. This repo publishes no npm packages
// (eoas/control-center come from upstream npm), so there is no
// npm pack or registry guard here.
//
//   node scripts/release/dry-run.mjs [--server-tag v3.2.10-ts.1]
//     [--require-helm] [--require-docker] [--require-yaml] [--strict]
//
// Step statuses: PASS / FAIL (mechanics broken; exit 1) / BLOCKED
// (mechanics fine, an owner/legal decision stands in the way;
// exit 1 only under --strict) / SKIP (tool not available locally;
// exit 1 only when the matching --require-* flag is set, as CI
// does for helm/docker/yaml).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { RELEASE_LINES, parseReleaseTag } from "./package-release.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
};

const serverTag = opt("--server-tag", "v3.2.10-ts.1");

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

// --- tag namespace in the workflow triggers ------------------------
{
  const read = (p) => readFileSync(join(root, p), "utf8");
  const problems = [];
  const server = read(RELEASE_LINES.server.workflow);
  if (!/tags:\s*\n\s*- "v\*"/.test(server)) problems.push("release.yml lost its v* trigger");
  if (/npm publish/.test(server)) problems.push("release.yml publishes npm packages");
  if (/apps\/(eoas|control-center)/.test(server)) {
    problems.push("release.yml references a removed package directory");
  }
  record(
    "tag-namespaces",
    problems.length ? "FAIL" : "PASS",
    problems.join("; ") ||
      `server ${serverTag} triggers release.yml only; no npm publish path exists`,
  );
}

// --- tag simulation -------------------------------------------------
{
  const problems = [];
  const parsedServer = parseReleaseTag(serverTag);
  if (!parsedServer || parsedServer.line !== "server") {
    problems.push(`server tag ${serverTag} does not parse as a server release`);
  }
  for (const bad of ["eoas-v2.4.0", "control-center-v0.2.0", "v3.2.10", "v3.2.10-ts.1-test"]) {
    if (parseReleaseTag(bad)) problems.push(`non-server tag ${bad} parsed as releasable`);
  }
  record(
    "tag-simulation",
    problems.length ? "FAIL" : "PASS",
    problems.join("; ") ||
      "server tag parses; old npm package tag namespaces refused",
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
