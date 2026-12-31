// D-22 / PORTING section 6. Run with Node 24:
// node scripts/porting/check-async-inventory.mjs [--write] [rootDir]
// --write refreshes the reviewable inventory, never waives a lint failure.
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

// Node strips erasable TS while preserving locations. Use the same Acorn
// bundled in Node for JS syntax (no npm install, no executing scanned code).
// This is a private Node interface. Fail closed if a Node upgrade moves it.
const source = process.binding("natives")["internal/deps/acorn/acorn/dist/acorn"];
if (!source) throw new Error("Node's bundled Acorn unavailable, use Node 24");
const acorn = {};
compileFunction(source, ["exports", "module"])(acorn, { exports: acorn });

const args = process.argv.slice(2);
const write = args.includes("--write");
const dirs = args.filter(arg => arg !== "--write");
if (dirs.length > 1 || dirs[0]?.startsWith("-")) {
  console.error("Usage: node scripts/porting/check-async-inventory.mjs [--write] [rootDir]");
  process.exit(1);
}
const requested = resolve(dirs[0] ?? fileURLToPath(new URL("../../", import.meta.url)));
if (requested.split(/[\\/]/).includes("ee")) throw new Error("Excluded scan root");
const root = realpathSync(requested);
if (root.split(/[\\/]/).includes("ee")) throw new Error("Excluded scan root");
const inventory = "scripts/porting/async-inventory.tsv";
const header = "path\tname\tclassification";
const failures = [];
const files = new Map();
const rows = new Map();

function* mirrored(dir) {
  const path = join(root, dir);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === "ee") continue;
    const file = dir + "/" + entry.name;
    if (entry.isDirectory()) yield* mirrored(file);
    // Include generated .marshal.ts. Never follow directory or file symlinks.
    if (entry.isFile() && file.endsWith(".ts") && !file.endsWith(".test.ts")) yield file;
  }
}

function walk(node, visit, parent) {
  if (!node?.type) return;
  visit(node, parent);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visit, node);
    } else if (value?.type) walk(value, visit, node);
  }
}

// Statically named properties only, including optional and literal brackets.
function key(node) {
  const k = node.property ?? node.key;
  if (k?.type === "Literal") return String(k.value);
  if (node.computed) return undefined;
  return k?.type === "PrivateIdentifier" ? "#" + k.name : k?.name;
}
function nameOf(node) {
  return node?.type === "MemberExpression" ? key(node) : node?.name ?? node?.value;
}

// File-level boundary hints, not proof of call-graph ancestry. Direct
// crypto.subtle wins. I/O includes storage/cache and DB packages/imports,
// fetch and injected executors. Remaining orchestration is composition.
const ioPath = /(?:^|\/)(?:db|pgdb|repository|storage|objectstore|bucket|cache|keyStore|providers|redis|executor)(?:\/|\.ts$|$)/i;
const ioName = /^(?:fetch|executor|db|database|storage|query|exec|readFile|writeFile|redis|pool|transaction)$/i;

function scan(file) {
  const text = readFileSync(join(root, file), "utf8");
  let tree;
  try {
    tree = acorn.parse(stripTypeScriptTypes(text), {
      ecmaVersion: "latest", sourceType: "module", locations: true,
    });
  } catch (err) {
    throw new Error(`${file}:${err.loc?.line ?? 1}: ${err.message}`);
  }
  const locals = new Set();
  const methods = new Set();
  const imports = new Map();
  const exports = new Map();
  const statements = [];
  const entries = [];
  const labels = new Set();
  let io = ioPath.test(posix.dirname(file));
  let webcrypto = false;

  walk(tree, (node, parent) => {
    const line = node.loc.start.line;
    if (node.type === "Identifier" && ioName.test(node.name)) io = true;
    if (node.type === "MemberExpression") {
      const object = nameOf(node.object);
      if (object === "crypto" && key(node) === "subtle") webcrypto = true;
      if (object === "subtle" && key(node) === "digest") {
        failures.push(`${file}:${line}: forbidden subtle.digest (D-9)`);
      }
    }
    if (node.type === "ImportDeclaration") {
      const path = posix.join(posix.dirname(file), node.source.value);
      if (ioPath.test(path)) io = true;
      for (const spec of node.specifiers) {
        const name = spec.type === "ImportNamespaceSpecifier" ? "*" : nameOf(spec.imported) ?? "default";
        imports.set(spec.local.name, { path, name });
      }
    }
    if (node.type === "ExportNamedDeclaration") {
      for (const spec of node.specifiers) exports.set(nameOf(spec.exported), nameOf(spec.local));
    }
    if (node.type === "ExportDefaultDeclaration") {
      exports.set("default", node.declaration.id?.name ?? node.declaration.name ?? "default");
    }
    if (node.type === "ExpressionStatement") statements.push(node.expression);
    if (!node.async) return;

    const member = ["MethodDefinition", "PropertyDefinition", "Property"].includes(parent.type)
      || parent.left?.type === "MemberExpression";
    let name = member ? key(parent.left ?? parent) : undefined;
    if (node.id) locals.add(node.id.name);
    if (name && member) methods.add(name);
    else {
      const binding = parent.type === "VariableDeclarator" ? parent.id : parent.left;
      name = binding?.name ?? node.id?.name;
      if (parent.type === "ExportDefaultDeclaration") name ??= "default";
      if (name) locals.add(name);
    }
    // Ordinals keep callbacks and repeated method names distinct without
    // making unrelated line shifts change the frozen inventory.
    name = (name ?? "<anonymous>").replace(/[\t\r\n]/g, " ");
    let label = name;
    for (let n = 2; labels.has(label); n++) label = name + "#" + n;
    labels.add(label);
    entries.push({
      line: member ? parent.loc.start.line : line,
      name: label,
      syncName: /cacheKey|bucket/i.test(name) || /cacheKey|bucket/i.test(node.id?.name ?? ""),
    });
  });
  const classification = webcrypto ? "webcrypto" : io ? "io" : "composition";
  for (const { name, line, syncName } of entries) {
    const where = `${file}:${line}`;
    if (file.startsWith("internal/gostd/")) failures.push(`${where}: async in gostd: ${name}`);
    // The storage bucket and cache deletion APIs legitimately do I/O.
    if (syncName && classification === "composition") {
      failures.push(`${where}: async cache key or bucket computation: ${name}`);
    }
    rows.set([file, name, classification].join("\t"), where);
  }
  return { locals, methods, imports, exports, statements };
}

// Direct local calls, relative imports (aliases and namespaces), and
// this./super. calls to async methods declared in the same file. Member
// calls on other receivers are not resolved: a bare method name collides
// across unrelated types (synchronous Map.set vs async Cache.set), so
// tree-wide name matching is false-positive noise, not a gate. No type
// inference, shadow tracking, dynamic dispatch or re-export traversal.
function knownAsync(callee, file) {
  if (callee.async) return true;
  if (callee.type === "MemberExpression") {
    const name = key(callee);
    if (callee.object.type === "ThisExpression" || callee.object.type === "Super") {
      return file.methods.has(name);
    }
    const ns = file.imports.get(callee.object.name);
    return ns?.name === "*" && exportedAsync(ns.path, name);
  }
  if (callee.type !== "Identifier") return false;
  const imported = file.imports.get(callee.name);
  return file.locals.has(callee.name) || (imported && exportedAsync(imported.path, imported.name));
}
function exportedAsync(path, name) {
  const target = files.get(path);
  return target?.locals.has(target.exports.get(name) ?? name);
}

// Inspect discarded results only. An await, return, assignment, argument,
// or explicit void takes ownership. A bare then needs a downstream catch,
// even on an unknown receiver or with a finally attached.
function check(expr, file, path) {
  if (expr.type === "ChainExpression") return check(expr.expression, file, path);
  if (expr.type === "SequenceExpression") {
    for (const item of expr.expressions) check(item, file, path);
    return;
  }
  if (expr.type === "LogicalExpression") return check(expr.right, file, path);
  if (expr.type === "ConditionalExpression") {
    check(expr.consequent, file, path);
    check(expr.alternate, file, path);
    return;
  }
  const where = `${path}:${expr.loc.start.line}`;
  if (expr.type === "NewExpression" && nameOf(expr.callee) === "Promise") {
    failures.push(`${where}: floating new Promise`);
  }
  if (expr.type !== "CallExpression") return;
  // The outermost link decides: .catch or .then(onOk, onErr) handles the
  // rejection; a trailing .then(onOk) or .finally can itself reject with
  // nobody listening, even over an inner .catch.
  if (expr.callee.type === "MemberExpression") {
    const prop = key(expr.callee);
    if (prop === "catch" || (prop === "then" && expr.arguments.length >= 2)) return;
    if (prop === "then" || prop === "finally") {
      failures.push(`${where}: floating .${prop} without .catch`);
      return;
    }
  }
  if (knownAsync(expr.callee, file)) {
    failures.push(`${where}: floating promise: ${nameOf(expr.callee) ?? "<anonymous>"}()`);
  }
}

for (const dir of ["cmd", "config", "internal"]) {
  for (const file of [...mirrored(dir)].sort()) files.set(file, scan(file));
}
for (const [path, file] of files) {
  for (const statement of file.statements) check(statement, file, path);
}

const target = join(root, inventory);
for (const path of ["scripts", "scripts/porting", inventory]) {
  if (lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing inventory symlink: ${path}`);
  }
}
if (write) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, [header, ...rows.keys(), ""].join("\n"));
} else {
  const pending = new Map(rows);
  const lines = lstatSync(target, { throwIfNoEntry: false })
    ? readFileSync(target, "utf8").split(/\r?\n/) : [];
  if (lines[0] !== header) failures.push(`${inventory}:1: missing inventory or invalid header`);
  for (const [i, row] of lines.entries()) {
    if (i && row && !pending.delete(row)) failures.push(`${inventory}:${i + 1}: stale entry: ${row}`);
  }
  for (const [row, where] of pending) failures.push(`${where}: unlisted async: ${row}`);
}

const counts = `${files.size} files, ${rows.size} async functions`;
if (failures.length) {
  console.error(`async inventory FAILED (${counts}, ${failures.length} violations):`);
  for (const failure of failures) console.error("  " + failure);
  process.exitCode = 1;
} else {
  console.log(`async inventory ${write ? "written" : "passed"} (${counts})`);
}
