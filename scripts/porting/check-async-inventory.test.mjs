import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-async-inventory.mjs", import.meta.url));

function fixture(t, sources) {
  const root = mkdtempSync(join(tmpdir(), "async-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(file, text) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const [file, text] of Object.entries(sources)) put(file, text);
  function run(status, ...args) {
    const result = spawnSync(process.execPath, [script, ...args, root], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  const inventory = () => readFileSync(join(root, "scripts/porting/async-inventory.tsv"), "utf8");
  return { put, run, inventory };
}

test("bare local call, aliased and namespace imports; unresolved member calls pass", t => {
  const { run } = fixture(t, {
    "internal/source.ts": `export async function read<T>() {}
export default async () => 1;
class Service { async run() {} }
const object = { save: async () => {} };`,
    "cmd/use.ts": `import load, { read as get } from "../internal/source.ts";
import * as api from "../internal/source.ts";
const local = async (x: number) => x;
local(1);
if (ready) get<number>();
api.read();
worker?.run();
worker["save"]();
load();`,
  });
  run(1, "--write");
  const out = run(1);
  for (const [i, name] of ["local", "get", "read"].entries()) {
    assert.ok(out.includes(`cmd/use.ts:${4 + i}: floating promise: ${name}()`), out);
  }
  assert.ok(out.includes("cmd/use.ts:9: floating promise: load()"), out);
  // worker?.run() / worker["save"]() are unresolved member calls: a bare
  // method name collides across types, so they are not flagged.
  assert.doesNotMatch(out, /floating promise: (run|save)/);
  assert.match(out, /4 violations/);
  assert.doesNotMatch(out, /unlisted/);
});

test("await, return, assignment, void, catch and two-arg then handle calls", t => {
  const { run } = fixture(t, {
    "internal/a.ts": `async function work() {}
async function call() {
  await work();
  const pending = work();
  void work();
  work().catch(handle);
  work().then(next, handle);
  void work().catch(handle).finally(cleanup);
  void work().then(next).catch(handle).finally(cleanup);
  void work().then(next);
  return work();
}`,
  });
  run(0, "--write");
  assert.match(run(0), /1 files, 2 async functions/);
});

test("new Promise and bare then chains need handling even on unknown receivers", t => {
  const { run } = fixture(t, {
    "config/a.ts": `new Promise<void>(resolve => resolve());
unknownCall()
  .then(next, onError).finally(cleanup);
p.catch(handle).then(next);
void new Promise(resolve => resolve(1));`,
  });
  const out = run(1, "--write");
  assert.match(out, /a.ts:1: floating new Promise/);
  assert.match(out, /a.ts:2: floating \.finally without \.catch/);
  assert.match(out, /a.ts:4: floating \.then without \.catch/);
  assert.match(out, /3 violations/);
});

test("unlisted, stale and reclassified functions require regeneration", t => {
  const { put, run, inventory } = fixture(t, {
    "internal/a.ts": "async function old() {}\nasync function kept() {}",
  });
  run(0, "--write");
  const before = inventory();
  put("internal/a.ts", "const added = async () => fetch(url);\nasync function kept() {}");
  const out = run(1);
  assert.match(out, /a.ts:1: unlisted async: .*added\tio/);
  assert.match(out, /a.ts:2: unlisted async: .*kept\tio/);
  assert.match(out, /async-inventory.tsv:2: stale entry: .*old/);
  assert.equal(inventory(), before);
  run(0, "--write");
  run(0);
});

test("inventory includes marshal, callbacks and duplicate methods, ignores comments and tests", t => {
  const { run, inventory } = fixture(t, {
    "internal/a.marshal.ts": `// async function fake() {}
const hint = "crypto.subtle.digest()";
class A { async load() {} }
class B { load = async () => 1; }
items.map(async item => item);
items.map(async item => item);`,
    "internal/b.ts": "export async function load() { return executor.query(sql); }",
    "config/a.ts": "const sign = async () => crypto.subtle.sign(algorithm, key, data);",
    "cmd/a.test.ts": "async function ignored() {}",
    "test/a.ts": "async function ignored() {}",
  });
  run(0, "--write");
  assert.equal(inventory(), [
    "path\tname\tclassification",
    "config/a.ts\tsign\twebcrypto",
    "internal/a.marshal.ts\tload\tcomposition",
    "internal/a.marshal.ts\tload#2\tcomposition",
    "internal/a.marshal.ts\t<anonymous>\tcomposition",
    "internal/a.marshal.ts\t<anonymous>#2\tcomposition",
    "internal/b.ts\tload\tio",
    "",
  ].join("\n"));
  run(0);
});

test("async in gostd fails even after inventory update", t => {
  const { run } = fixture(t, { "internal/gostd/hash.ts": "const hash = async () => 1;" });
  run(1, "--write");
  assert.match(run(1), /hash.ts:1: async in gostd: hash/);
});

test("subtle.digest fails across lines and with literal brackets", t => {
  const { run } = fixture(t, {
    "internal/hash.ts": 'const hash = crypto.subtle\n  .digest;\ncrypto["subtle"]["digest"]();',
  });
  const out = run(1, "--write");
  assert.match(out, /hash.ts:1: forbidden subtle.digest/);
  assert.match(out, /hash.ts:3: forbidden subtle.digest/);
});

test("cache key and bucket names require I/O or WebCrypto classification", t => {
  const { run } = fixture(t, {
    "internal/math.ts": "async function computeCACHEKEY() {}\nconst bucket = async () => 0;",
    "internal/bucket.ts": "const calc = async function chooseBucket() {};",
    "internal/load.ts": "async function openBucket() { return storage.open(); }",
    "internal/key.ts": "async function loadCacheKey() { return crypto.subtle.importKey(); }",
  });
  const out = run(1, "--write");
  assert.match(out, /math.ts:1: async cache key or bucket computation: computeCACHEKEY/);
  assert.match(out, /math.ts:2: async cache key or bucket computation: bucket/);
  assert.match(out, /bucket.ts:1: async cache key or bucket computation: calc/);
  assert.match(out, /3 violations/);
});
