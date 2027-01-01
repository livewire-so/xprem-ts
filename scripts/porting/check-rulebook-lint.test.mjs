// Tests for check-rulebook-lint.mjs against a synthetic git
// repository: forbidden APIs in mirrored code, comment/string false
// positives, baseline ratchet (new/increase/shrink), platform
// isolation, and the TODO(port) cap via MAPPING.tsv status.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-rulebook-lint.mjs");
const SHA = "6c8db842db761fffe1c755247623b8df1b59048c";

function makeRepo(t, files, { baseline = "", mappingRows = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "check-rulebook-lint-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  const write = (p, content) => {
    mkdirSync(join(root, dirname(p)), { recursive: true });
    writeFileSync(join(root, p), content);
  };
  write("internal/types/errors.ts",
    "export class PortError extends Error { readonly code = 'Error'; }\n");
  for (const [p, content] of Object.entries(files)) write(p, content);
  write("scripts/porting/rulebook-lint-baseline.tsv",
    "rule\tpath\tcount\tnote\n" + baseline);
  write("MAPPING.tsv", [
    "go_path\tts_path\tstatus\tlicense\tdifficulty\tdivergence\tlast_synced_sha\tnotes",
    ...mappingRows.map((r) => r.join("\t")),
    "",
  ].join("\n"));
  git("add", "-A");
  git("commit", "-qm", "fixture");
  return root;
}
const run = (root) => spawnSync("node", [script, "--root", root], { encoding: "utf8" });

test("clean mirrored code passes; comments and strings do not fire", (t) => {
  const root = makeRepo(t, {
    "internal/a/a.ts": [
      "// process.exit and Buffer and Date.now are forbidden here",
      "export const s = 'node:fs process.env Math.random()';",
      "export function f(x: string) { return x.length; }",
      "",
    ].join("\n"),
  });
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /rulebook lint passed/);
});

test("node import and process global in mirrored code fail", (t) => {
  const root = makeRepo(t, {
    "internal/a/a.ts": "import { readFileSync } from 'node:fs';\nexport const x = process.env.Y;\n",
  });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /node-import count 1/);
  assert.match(r.stderr, /process-global count 1/);
});

test("explicit any needs a baseline entry; increase and shrink both fail", (t) => {
  const files = { "internal/a/a.ts": "export function f(x: any) { return x; }\n" };
  let r = run(makeRepo(t, files));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /explicit-any internal\/a\/a\.ts: count 1 not in baseline/);

  r = run(makeRepo(t, files, {
    baseline: "explicit-any\tinternal/a/a.ts\t1\tjustified boundary\n",
  }));
  assert.equal(r.status, 0, r.stderr);

  r = run(makeRepo(t, files, {
    baseline: "explicit-any\tinternal/a/a.ts\t2\tstale\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /below frozen baseline 2/);
});

test("platform isolation: Bun global in platform/node fails", (t) => {
  const root = makeRepo(t, {
    "platform/node/x.ts": "export const x = Bun.file('y');\n",
  });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bun-global count 1/);
});

test("throw plain Error and throw string are forbidden outright", (t) => {
  let r = run(makeRepo(t, {
    "internal/a/a.ts": "export function f() { throw new Error('x'); }\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /throw-plain-error count 1, cap 0/);
  assert.match(r.stderr, /plain-error-construction count 1, cap 0/);

  r = run(makeRepo(t, {
    "internal/a/a.ts": "export function f() { throw 'x'; }\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /throw-non-error count 1/);
});

test("TODO(port) in a ported file fails the cap", (t) => {
  const root = makeRepo(t, {
    "internal/a/a.ts": "// TODO(port): finish this (gap G-01)\nexport const x = 1;\n",
  }, {
    mappingRows: [["internal/a/a.go", "internal/a/a.ts", "ported", "mit",
      "D1", "", SHA, "note"]],
  });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /todo-port count 1, per-file cap 0/);
});

test("stage-12 rules: plain Error construction, Result<T,E>, radix, cause identity", (t) => {
  let r = run(makeRepo(t, {
    "internal/a/a.ts": "export const e = new Error('x');\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /plain-error-construction count 1/);

  r = run(makeRepo(t, {
    "internal/a/a.ts": "export type R = Result<number, string>;\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /result-type count 1/);

  // A bare mirrored Go struct named Result is not the convention.
  r = run(makeRepo(t, {
    "internal/a/a.ts": "export class Result { ok = true; }\n",
  }));
  assert.equal(r.status, 0, r.stderr);

  r = run(makeRepo(t, {
    "internal/a/a.ts": "export const n = parseInt('42');\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /parse-int-radix count 1/);

  r = run(makeRepo(t, {
    "internal/a/a.ts": "export const n = parseInt('42', 10);\n",
  }));
  assert.equal(r.status, 0, r.stderr);

  r = run(makeRepo(t, {
    "internal/a/a.ts":
      "export function f(err: Error, sentinel: Error) { return err.cause === sentinel; }\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cause-identity-match count 1/);

  // Existence checks in the helpers themselves are not identity.
  r = run(makeRepo(t, {
    "internal/a/a.ts":
      "export function f(err: Error) { return err.cause !== undefined; }\n",
  }));
  assert.equal(r.status, 0, r.stderr);
});

test("stage-12 rules: charCodeAt and clock reads are zero, tests included", (t) => {
  let r = run(makeRepo(t, {
    "internal/a/a.test.ts": "export const n = 'x'.charCodeAt(0);\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /char-code-at count 1/);

  r = run(makeRepo(t, {
    "internal/a/a.ts": "export const now = new Date();\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /date-construction count 1/);
});

test("platform isolation: cross-runtime imports fail, shared dirs pass", (t) => {
  let r = run(makeRepo(t, {
    "platform/bun/x.ts": "import { y } from '../node/y.ts';\nexport const z = y;\n",
    "platform/node/y.ts": "export const y = 1;\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /platform-cross-import count 1/);

  r = run(makeRepo(t, {
    "platform/bun/x.ts":
      "import { y } from '../node-compat/y.ts';\nexport const z = y;\n",
    "platform/node-compat/y.ts": "export const y = 1;\n",
    "cmd/api/bun.ts":
      "import { y } from '../../platform/bun/x.ts';\nexport const w = y;\n",
  }));
  assert.equal(r.status, 0, r.stderr);

  r = run(makeRepo(t, {
    "cmd/api/bun.ts":
      "import { y } from '../../platform/node/y.ts';\nexport const w = y;\n",
    "platform/node/y.ts": "export const y = 1;\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /platform-cross-import count 1/);

  // The shared surface itself must stay runtime-neutral.
  r = run(makeRepo(t, {
    "platform/node-compat/y.ts": "export const y = Bun.file('x');\n",
  }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bun-global count 1/);
});
