// Tests for upstream-diff.mjs against a synthetic git repository:
// mapping lookup, function/caller/test expansion, ee path+stats-only
// reporting (ee content must never appear), and exit codes.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "upstream-diff.mjs");

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "upstream-diff-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  const write = (p, content) => {
    mkdirSync(join(root, dirname(p)), { recursive: true });
    writeFileSync(join(root, p), content);
  };
  write("internal/bucket/bucket.go",
    "package bucket\n\nfunc ComputeBucket(id string) int {\n\treturn len(id) % 100\n}\n");
  write("internal/bucket/bucket.ts", "export function computeBucket(id: string) { return id.length % 100; }\n");
  write("internal/bucket/bucket.test.ts", "import { computeBucket } from './bucket.ts';\ncomputeBucket('x');\n");
  write("internal/handlers/handler.ts", "import { computeBucket } from '../bucket/bucket.ts';\nexport const h = () => computeBucket('y');\n");
  write("ee/secret/feature.go", "package secret\n\nconst marker = \"EE-CONTENT-MUST-NOT-LEAK\"\n");
  write("MAPPING.tsv", [
    "go_path\tts_path\tstatus\tlicense\tdifficulty\tdivergence\tlast_synced_sha\tnotes",
    "internal/bucket/bucket.go\tinternal/bucket/bucket.ts\tported\tmit\tD2\t\tPIN\t",
    "ee/secret/feature.go\t\texcluded\tee\tD0\t\tPIN\t",
    "",
  ].join("\n"));
  git("add", "-A");
  git("commit", "-qm", "pin");
  const pin = git("rev-parse", "HEAD");
  write("UPSTREAM.md", `# Upstream\n\n- Last synchronized upstream commit: \`${pin}\`\n`);
  git("add", "-A");
  git("commit", "-qm", "pin record");
  const pinRecord = git("rev-parse", "HEAD");
  return { root, git, write, pin, pinRecord };
}

function run(root, ...extra) {
  return spawnSync("node", [script, "--root", root, ...extra], { encoding: "utf8" });
}

test("no changes: exit 0 and empty report", (t) => {
  const { root, pin, pinRecord } = makeRepo(t);
  const r = run(root, "--from", pinRecord, "--to", pinRecord);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /New commits: 0/);
  assert.match(r.stdout, /Nothing to synchronize/);
  void pin;
});

test("change: mapping, function/caller/test expansion, ee stats only", (t) => {
  const { root, git, write, pinRecord } = makeRepo(t);
  write("internal/bucket/bucket.go",
    "package bucket\n\nfunc ComputeBucket(id string) int {\n\treturn len(id) % 1000\n}\n");
  write("ee/secret/feature.go", "package secret\n\nconst marker = \"EE-CONTENT-MUST-NOT-LEAK-V2\"\n");
  git("add", "-A");
  git("commit", "-qm", "fix: bucketing modulus and security token handling");
  const r = run(root, "--from", pinRecord, "--to", "HEAD");
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /New commits: 1 \(security-flagged: 1\)/);
  assert.match(r.stdout, /internal\/bucket\/bucket\.ts/);
  assert.match(r.stdout, /must-apply candidate/);
  assert.match(r.stdout, /Changed functions: `ComputeBucket`/);
  assert.match(r.stdout, /internal\/handlers\/handler\.ts/);
  assert.match(r.stdout, /Related tests:.*bucket\.test\.ts/);
  assert.match(r.stdout, /clean-room boundary/);
  assert.match(r.stdout, /ee\/secret\/feature\.go/);
  assert.doesNotMatch(r.stdout, /EE-CONTENT-MUST-NOT-LEAK/);
});

test("json format and unmapped new file manual flag", (t) => {
  const { root, git, write, pinRecord } = makeRepo(t);
  write("internal/newpkg/new.go", "package newpkg\n\nfunc Hello() {}\n");
  git("add", "-A");
  git("commit", "-qm", "feat: new package");
  const r = run(root, "--from", pinRecord, "--to", "HEAD", "--format", "json");
  assert.equal(r.status, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.newCommits, 1);
  assert.equal(report.files[0].status, "unmapped");
  assert.ok(report.manualReview.some((m) => m.includes("fingerprint-anchor")));
});
