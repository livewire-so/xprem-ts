// Tests for check-floating-promises.mjs against a synthetic
// tsconfig project: floating statements (plain, logical, chained
// without a rejection handler), the sanctioned forms (await,
// return, assignment, void, .catch, .then with two handlers), and
// misused async callbacks. The checker loads typescript from this
// repository's node_modules, so the fixture needs no install.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-floating-promises.mjs",
);

function makeProject(t, source) {
  const root = mkdtempSync(join(tmpdir(), "check-floating-promises-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "internal"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
    include: ["internal/**/*.ts"],
  }));
  writeFileSync(join(root, "internal", "a.ts"), source);
  return root;
}
const run = (root) =>
  spawnSync("node", [script, "--root", root], { encoding: "utf8" });

const PRELUDE = `
declare function work(): Promise<void>;
declare function onEvent(cb: () => void): void;
declare function onEventAsync(cb: () => Promise<void>): void;
`;

test("sanctioned forms pass", (t) => {
  const root = makeProject(t, PRELUDE + `
export async function f(flag: boolean): Promise<void> {
  await work();
  const stored = work();
  void work();
  work().catch(() => undefined);
  work().then(() => undefined, () => undefined);
  if (flag) void work();
  onEvent(() => undefined);
  onEventAsync(async () => undefined);
  await stored;
}
export function g(): Promise<void> {
  return work();
}
`);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /floating-promise gate passed/);
});

test("floating promise statements fail, including logical leaves", (t) => {
  const root = makeProject(t, PRELUDE + `
export function f(flag: boolean): void {
  work();
  flag && work();
  work().then(() => undefined);
}
`);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.equal((r.stderr.match(/floating promise/g) ?? []).length, 3, r.stderr);
});

test("async callback where void is expected fails as misused", (t) => {
  const root = makeProject(t, PRELUDE + `
export function f(): void {
  onEvent(async () => undefined);
}
`);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /misused promise/);
});

test("test files are out of scope", (t) => {
  const root = makeProject(t, "export const x = 1;\n");
  writeFileSync(join(root, "internal", "a.test.ts"), PRELUDE + `
work();
onEvent(async () => undefined);
`);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
});
