// Tests for check-mapping.mjs against a synthetic git repository:
// reverse orphans, fictional ts_path, excluded-without-counterpart,
// consolidated-test sharing, and divergence completeness.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-mapping.mjs");
const SHA = "6c8db842db761fffe1c755247623b8df1b59048c";
const HEADER = "go_path\tts_path\tstatus\tlicense\tdifficulty\tdivergence\tlast_synced_sha\tnotes";

function makeRepo(t, rows, files) {
  const root = mkdtempSync(join(tmpdir(), "check-mapping-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  for (const p of files) {
    mkdirSync(join(root, dirname(p)), { recursive: true });
    writeFileSync(join(root, p), "x\n");
  }
  writeFileSync(join(root, "MAPPING.tsv"),
    [HEADER, ...rows.map((r) => r.join("\t")), ""].join("\n"));
  git("add", "-A");
  git("commit", "-qm", "fixture");
  return root;
}
const run = (root) => spawnSync("node", [script, "--root", root], { encoding: "utf8" });
const row = (go, ts, status, divergence = "", license = "mit") =>
  [go, ts, status, license, "D0", divergence, SHA, "note"];

test("complete ledger passes, including excluded without counterpart", (t) => {
  const root = makeRepo(t, [
    row("", "MAPPING.tsv", "ts-only", "port-only artifact; no upstream counterpart"),
    row("internal/a/a.go", "internal/a/a.ts", "ported"),
    row("internal/a/a_test.go", "internal/a/suite.test.ts", "ported",
      "test consolidated into internal/a/suite.test.ts; no 1:1 test file"),
    row("internal/a/b_test.go", "internal/a/suite.test.ts", "ported",
      "test consolidated into internal/a/suite.test.ts; no 1:1 test file"),
    row("", "internal/a/suite.test.ts", "ts-only",
      "port-only artifact; no upstream counterpart"),
    row("internal/observe/observe.go", "", "excluded",
      "Observe implementation excluded from parity guarantee"),
  ], ["internal/a/a.go", "internal/a/a.ts", "internal/a/a_test.go",
    "internal/a/b_test.go", "internal/a/suite.test.ts",
    "internal/observe/observe.go"]);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 orphans, 0 fictional ts_path/);
});

test("orphan tracked file fails", (t) => {
  const root = makeRepo(t, [
    row("", "MAPPING.tsv", "ts-only", "port-only artifact; no upstream counterpart"),
  ], ["scripts/tool.mjs"]);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /orphan tracked file.*scripts\/tool\.mjs/);
});

test("fictional ts_path fails", (t) => {
  const root = makeRepo(t, [
    row("", "MAPPING.tsv", "ts-only", "port-only artifact; no upstream counterpart"),
    row("internal/a/a_test.go", "internal/a/a.test.ts", "ported"),
  ], ["internal/a/a_test.go"]);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ts_path internal\/a\/a\.test\.ts does not exist/);
});

test("unrecorded ts_path sharing fails", (t) => {
  const root = makeRepo(t, [
    row("", "MAPPING.tsv", "ts-only", "port-only artifact; no upstream counterpart"),
    row("internal/a/a.go", "internal/a/a.ts", "ported"),
    row("internal/a/b.go", "internal/a/a.ts", "ported"),
  ], ["internal/a/a.go", "internal/a/b.go", "internal/a/a.ts"]);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /shared by 2 rows/);
});

test("non-ported row without divergence fails", (t) => {
  const root = makeRepo(t, [
    row("", "MAPPING.tsv", "ts-only", ""),
  ], []);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /requires a divergence entry/);
});
