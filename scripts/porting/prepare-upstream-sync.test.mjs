// Tests for prepare-upstream-sync.mjs: no-op path writes nothing; changed
// path writes report + PR body and appends pending ledger rows exactly once.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "prepare-upstream-sync.mjs");

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "prepare-upstream-sync-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  const write = (p, content) => {
    mkdirSync(join(root, dirname(p)), { recursive: true });
    writeFileSync(join(root, p), content);
  };
  write("internal/bucket/bucket.go", "package bucket\n\nfunc ComputeBucket(id string) int {\n\treturn len(id) % 100\n}\n");
  write("internal/bucket/bucket.ts", "export function computeBucket(id: string) { return id.length % 100; }\n");
  write("MAPPING.tsv", [
    "go_path\tts_path\tstatus\tlicense\tdifficulty\tdivergence\tlast_synced_sha\tnotes",
    "internal/bucket/bucket.go\tinternal/bucket/bucket.ts\tported\tmit\tD2\t\tPIN\t",
    "",
  ].join("\n"));
  git("add", "-A");
  git("commit", "-qm", "pin");
  const pin = git("rev-parse", "HEAD");
  write("UPSTREAM.md", `# Upstream\n\n- Tracked upstream release: \`v1.0.0\`\n- Last synchronized upstream commit: \`${pin}\`\n`);
  write("SYNC_LEDGER.tsv", `upstream_sha\tdecision\treason\tpr\n${pin}\tapplied\tinitial pin\t\n`);
  git("add", "-A");
  git("commit", "-qm", "pin record");
  return { root, git, write, pin };
}

function run(root, ...extra) {
  return spawnSync("node", [script, "--root", root, ...extra], { encoding: "utf8" });
}

test("no changes: changed=false and nothing written", (t) => {
  const { root, pin } = makeRepo(t);
  const r = run(root, "--to", pin, "--release-tag", "v1.0.0", "--report-out", "report.md", "--body-out", "body.md");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^changed=false$/m);
  assert.equal(existsSync(join(root, "report.md")), false);
  assert.equal(existsSync(join(root, "body.md")), false);
  assert.doesNotMatch(readFileSync(join(root, "SYNC_LEDGER.tsv"), "utf8"), /pending/);
});

test("changes: report, body flags, pending ledger row appended once", (t) => {
  const { root, git, write, pin } = makeRepo(t);
  write("internal/database/postgres/migrations/0001.sql", "CREATE TABLE t (id int);\n");
  git("add", "-A");
  git("commit", "-qm", "security: fix token signing");
  const head = git("rev-parse", "HEAD");

  const r = run(root, "--to", head, "--release-tag", "v1.1.0", "--report-out", "report.md", "--body-out", "body.md");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^changed=true$/m);
  assert.match(r.stdout, /^security_commits=1$/m);
  assert.match(r.stdout, /^sql_changed_files=1$/m);
  assert.match(readFileSync(join(root, "report.md"), "utf8"), /security-flagged/);
  const body = readFileSync(join(root, "body.md"), "utf8");
  assert.match(body, /Draft — do not merge as-is/);
  assert.match(body, /SQL \/ migration changes — stop condition/);
  assert.match(body, /Manual porting checklist/);
  const ledger = readFileSync(join(root, "SYNC_LEDGER.tsv"), "utf8");
  assert.match(ledger, new RegExp(`${head}\\tpending\\tdraft: awaiting classification \\(auto-generated\\); security-flagged\\t`));
  void pin;

  // Re-running must not duplicate the draft row.
  const r2 = run(root, "--to", head, "--release-tag", "v1.1.0", "--report-out", "report.md", "--body-out", "body.md");
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(readFileSync(join(root, "SYNC_LEDGER.tsv"), "utf8"), ledger);
});

test("main commits without a new release: changed=false, nothing written", (t) => {
  const { root, git, write } = makeRepo(t);
  write("internal/bucket/bucket.go", "package bucket\n\nfunc ComputeBucket(id string) int {\n\treturn len(id) % 50\n}\n");
  git("add", "-A");
  git("commit", "-qm", "security: fix on main, not yet released");
  const head = git("rev-parse", "HEAD");
  // Same release tag as tracked: main moved, but no new release.
  const r = run(root, "--to", head, "--release-tag", "v1.0.0", "--report-out", "report.md", "--body-out", "body.md");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^changed=false$/m);
  assert.match(r.stdout, /^release_changed=false$/m);
  assert.equal(existsSync(join(root, "report.md")), false);
  assert.doesNotMatch(readFileSync(join(root, "SYNC_LEDGER.tsv"), "utf8"), /pending/);
});

test("new release tag: release_changed=true and body names the release", (t) => {
  const { root, git, write } = makeRepo(t);
  write("internal/bucket/bucket.go", "package bucket\n\nfunc ComputeBucket(id string) int {\n\treturn len(id) % 50\n}\n");
  git("add", "-A");
  git("commit", "-qm", "feat: released change");
  const head = git("rev-parse", "HEAD");
  const r = run(root, "--to", head, "--release-tag", "v1.1.0", "--report-out", "report.md", "--body-out", "body.md");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^changed=true$/m);
  assert.match(r.stdout, /^release_changed=true$/m);
  assert.match(r.stdout, /^tracked_release=v1\.0\.0$/m);
  const body = readFileSync(join(root, "body.md"), "utf8");
  assert.match(body, /new stable release/);
  assert.match(body, /v1\.1\.0/);
});
