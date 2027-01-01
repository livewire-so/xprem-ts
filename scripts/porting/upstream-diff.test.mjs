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

// Stage-11 shard B: acronym-bearing Go names rename mechanically
// (PORTING.md section 1 closed table), so caller expansion must search
// the TS spelling -- searching only the Go name and its
// first-letter-lowercased form silently missed these call sites.
test("acronym function names expand to TS callers", (t) => {
  const { root, git, write, pinRecord } = makeRepo(t);
  write("internal/bucket/bucket.go", [
    "package bucket",
    "",
    "func URLValue(id string) string { return id }",
    "func UserID(id string) string { return id }",
    "func GetDBURL() string { return \"\" }",
    "func ServeHTTP() {}",
    "func ConvertHashToUUID() string { return \"\" }",
    "func HideIPAddressInLogs() {}",
    "",
  ].join("\n"));
  write("internal/bucket/bucket.ts", [
    "export function urlValue(id: string) { return id; }",
    "export function userId(id: string) { return id; }",
    "export function getDbUrl() { return ''; }",
    "export function serveHttp() {}",
    "export function convertHashToUUID() { return ''; }",
    "export function hideIpAddressInLogs() {}",
    "",
  ].join("\n"));
  write("internal/handlers/handler.ts", [
    "import { urlValue, userId, getDbUrl, serveHttp, convertHashToUUID, hideIpAddressInLogs } from '../bucket/bucket.ts';",
    "export const h = () => [urlValue('a'), userId('b'), getDbUrl(), serveHttp(), convertHashToUUID(), hideIpAddressInLogs()];",
    "",
  ].join("\n"));
  git("add", "-A");
  git("commit", "-qm", "feat: acronym surface");
  const r = run(root, "--from", pinRecord, "--to", "HEAD", "--format", "json");
  assert.equal(r.status, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  const file = report.files.find((f) => f.path === "internal/bucket/bucket.go");
  for (const [sym, mechanical] of [
    ["URLValue", "urlValue"], ["UserID", "userId"], ["GetDBURL", "getDbUrl"],
    ["ServeHTTP", "serveHttp"], ["ConvertHashToUUID", "convertHashToUUID"],
    ["HideIPAddressInLogs", "hideIpAddressInLogs"],
  ]) {
    assert.equal(file.callerInfo[sym].mechanical, mechanical, sym);
    assert.ok(file.callers[sym].includes("internal/handlers/handler.ts"),
      `${sym} must expand to the TS caller, got ${JSON.stringify(file.callers[sym])}`);
    assert.equal(file.callerInfo[sym].manual, false, sym);
  }
});

test("zero references and unknown acronyms are manual-flagged, never silent", (t) => {
  const { root, git, write, pinRecord } = makeRepo(t);
  write("internal/bucket/bucket.go", [
    "package bucket",
    "",
    "func ComputeBucket(id string) int { return len(id) % 1000 }",
    "func ParseXMLConfig() {}",
    "func VanishedHelper() {}",
    "",
  ].join("\n"));
  write("internal/handlers/handler.ts",
    "export const h = () => parseXmlConfig();\ndeclare function parseXmlConfig(): void;\n");
  git("add", "-A");
  git("commit", "-qm", "feat: xml config");
  const r = run(root, "--from", pinRecord, "--to", "HEAD");
  assert.equal(r.status, 2, r.stderr);
  // Unknown acronym (XML is outside the closed table): both spellings
  // searched, caller found, but flagged for manual rename verification.
  assert.match(r.stdout, /TS references to `ParseXMLConfig`.*handler\.ts.*\[manual review\]/);
  assert.match(r.stdout, /acronym outside the PORTING\.md section 1 table/);
  // Zero references: explicitly reported with the searched variants.
  assert.match(r.stdout, /TS references to `VanishedHelper`: none found \(searched variants/);
  assert.match(r.stdout, /symbol VanishedHelper: no TS references found/);
});

test("caller expansion cap truncates with total, marker, and manual flag", (t) => {
  const { root, git, write, pinRecord } = makeRepo(t);
  write("internal/bucket/bucket.go",
    "package bucket\n\nfunc ComputeBucket(id string) int {\n\treturn len(id) % 1000\n}\n");
  for (let i = 0; i < 25; i++) {
    write(`internal/callers/c${String(i).padStart(2, "0")}.ts`,
      "import { computeBucket } from '../bucket/bucket.ts';\nexport const v = computeBucket('x');\n");
  }
  write("internal/callers/zz.test.ts",
    "import { computeBucket } from '../bucket/bucket.ts';\ncomputeBucket('t');\n");
  git("add", "-A");
  git("commit", "-qm", "fix: bucketing modulus");
  const r = run(root, "--from", pinRecord, "--to", "HEAD", "--format", "json");
  assert.equal(r.status, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  const file = report.files.find((f) => f.path === "internal/bucket/bucket.go");
  const info = file.callerInfo.ComputeBucket;
  assert.equal(info.total, 28); // 25 callers + handler + 2 tests, counterpart excluded
  assert.equal(info.shown, 20);
  assert.equal(info.truncated, true);
  assert.equal(info.manual, true);
  assert.equal(file.callers.ComputeBucket.length, 20);
  assert.ok(report.manualReview.some((m) => m.includes("truncated to 20")));
  // Test discovery uses the full hit list: the test sorts past the cap
  // but must still be reported as a related test.
  assert.ok(file.tests.includes("internal/callers/zz.test.ts"));
  const md = run(root, "--from", pinRecord, "--to", "HEAD");
  assert.match(md.stdout, /\+8 more, total 28 — truncated\) \*\*\[manual review\]\*\*/);
});

test("generic TS names are flagged low-precision", (t) => {
  const { root, git, write, pinRecord } = makeRepo(t);
  write("internal/bucket/bucket.go",
    "package bucket\n\nfunc ID() string { return \"\" }\n");
  git("add", "-A");
  git("commit", "-qm", "feat: id accessor");
  const r = run(root, "--from", pinRecord, "--to", "HEAD", "--format", "json");
  assert.equal(r.status, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  const file = report.files.find((f) => f.path === "internal/bucket/bucket.go");
  assert.equal(file.callerInfo.ID.mechanical, "id");
  assert.equal(file.callerInfo.ID.generic, true);
  assert.equal(file.callerInfo.ID.manual, true);
  assert.ok(report.manualReview.some((m) => m.includes("generic TS name")));
});
