// PORTING.md rulebook lint gate (stage-11 shard B).
//
// Encodes the grep-checkable subset of the rulebook as a CI gate:
//   section 1  no barrel files, runtime code only in platform/ and
//              cmd/api entry points, imports carry explicit .ts
//   section 2/3 no charCodeAt anywhere in port code (UTF-16 units
//              are never a byte or rune source; codePointAt is the
//              rune form, TextEncoder/utf8Bytes the byte form)
//   section 5  thrown typed errors only: no plain `new Error`
//              construction or throw, no non-Error throws, no
//              `.sentinel` property, no matching sentinels by `code`
//              string or by direct `.cause` identity, no generic
//              Result<T, E> convention, exactly one PortError
//   section 8  no direct clock reads in mirrored code (Date.now,
//              argument-less new Date())
//   section 12 forbidden APIs by location (node:*/Buffer/process.*/
//              Bun.*/Deno.*/AsyncLocalStorage/localeCompare/
//              Math.random/crypto.randomUUID/eval/new Function/
//              non-literal dynamic import/loose ==/parseInt without
//              radix), platform runtime isolation (no runtime
//              directory or entry point imports another runtime's
//              directory; shared code lives in platform/postgres/
//              or platform/node-compat/), TODO(port) caps,
//              any/@ts-ignore/@ts-expect-error caps, erasable
//              syntax only (no enum/namespace/parameter
//              properties), String.raw with non-ASCII forbidden
// Floating/misused promises (section 6) need type information and
// live in check-floating-promises.mjs, not here.
//
// Existing violations are frozen in rulebook-lint-baseline.tsv as
// exact per-file counts: a count above the baseline fails (no new
// violations), a count below it also fails until the baseline is
// updated in the same change (ratchet -- shrinking is progress, but
// it must be recorded so the old count cannot silently return).
// Regenerate with --write-baseline and review the diff.
//
// Scopes: "mirrored" is tree-mirrored production code (internal/,
// config/, excluding tests and test_helpers); tests, cmd/api entry
// points, and platform/<runtime>/ adapters get the rules PORTING.md
// assigns them. apps/ (upstream keep-as-is clients/dashboard) and
// scripts/porting/pilot/ (throwaway evidence, section 12 exempt) are
// out of scope; scripts/ tooling only gets the @ts-ignore cap.
// ee/ paths are never read.
//
// Usage: node scripts/porting/check-rulebook-lint.mjs
//          [--root <repo-root>] [--write-baseline] [--report]

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const root = opt("--root", join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const writeBaseline = args.includes("--write-baseline");
const reportOnly = args.includes("--report");
const BASELINE_PATH = "scripts/porting/rulebook-lint-baseline.tsv";

const isEe = (p) => p.split("/").includes("ee");
const tracked = execFileSync(
  "git", ["ls-files", "--cached", "--others", "--exclude-standard"],
  { cwd: root, encoding: "utf8" },
).split("\n").filter(Boolean);

function scopeOf(p) {
  if (isEe(p) || p.startsWith("apps/") || p.startsWith("scripts/porting/pilot/")) return null;
  const isTest = /\.test\.tsx?$/.test(p) || /(^|\/)test_helpers\.ts$/.test(p);
  if (p.startsWith("internal/") || p.startsWith("config/")) {
    return isTest ? "test" : "mirrored";
  }
  if (p.startsWith("test/")) return "test";
  if (p.startsWith("cmd/api/")) return isTest ? "test" : "entry";
  if (p.startsWith("platform/")) {
    return isTest ? "test" : `platform/${p.split("/")[1]}`;
  }
  if (p.startsWith("scripts/")) return "scripts";
  return null;
}

// Blank comments (and optionally string/template contents) while
// preserving length and newlines, so grep rules do not fire on prose
// or literal text. Template ${...} expressions are code and stay.
function blank(text, { strings }) {
  const out = [...text];
  const blankRange = (a, b) => {
    for (let i = a; i < b; i++) if (out[i] !== "\n") out[i] = " ";
  };
  let i = 0;
  const stack = []; // template expression brace depths
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1] ?? "";
    if (c === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      blankRange(i, end === -1 ? text.length : end);
      i = end === -1 ? text.length : end;
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      blankRange(i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") {
        if (text[j] === "\\") j++;
        j++;
      }
      if (strings) blankRange(i + 1, Math.min(j, text.length));
      i = j + 1;
    } else if (c === "`") {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === "`") break;
        if (text[j] === "$" && text[j + 1] === "{") {
          // Blank the literal part, then scan the expression as code.
          if (strings) blankRange(i + 1, j);
          stack.push(1);
          i = j + 2;
          break;
        }
        j++;
      }
      if (j >= text.length) {
        if (strings) blankRange(i + 1, text.length);
        i = text.length;
      } else if (text[j] === "`") {
        if (strings) blankRange(i + 1, j);
        i = j + 1;
      }
      // else: entered a template expression; loop continues in code.
    } else if (stack.length && (c === "{" || c === "}")) {
      if (c === "{") stack[stack.length - 1]++;
      else if (--stack[stack.length - 1] === 0) {
        stack.pop();
        // Resume template literal scanning after the closing brace.
        i++;
        let j = i;
        while (j < text.length) {
          if (text[j] === "\\") { j += 2; continue; }
          if (text[j] === "`" || (text[j] === "$" && text[j + 1] === "{")) break;
          j++;
        }
        if (strings) blankRange(i, j);
        if (text[j] === "$") { stack.push(1); i = j + 2; continue; }
        i = j + 1;
        continue;
      }
      i++;
    } else {
      i++;
    }
  }
  return out.join("");
}

const count = (text, re) => [...text.matchAll(re)].length;
const IMPORT_SPEC_RE =
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["']([^"']+)["']/g;
function importSpecs(importView) {
  return [...importView.matchAll(IMPORT_SPEC_RE)].map((m) => m[1]);
}

// MAPPING.tsv status by ts_path, for the TODO(port) cap.
const statusByTsPath = new Map();
if (existsSync(join(root, "MAPPING.tsv"))) {
  const lines = readFileSync(join(root, "MAPPING.tsv"), "utf8").trimEnd().split("\n");
  const header = lines[0].split("\t");
  const tsIdx = header.indexOf("ts_path");
  const statusIdx = header.indexOf("status");
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const ts = cells[tsIdx];
    if (!ts) continue;
    // A suite shared by ported rows counts as ported.
    if (cells[statusIdx] === "ported" || !statusByTsPath.has(ts)) {
      statusByTsPath.set(ts, cells[statusIdx]);
    }
  }
}

const P0_RE = /^internal\/(bucket|crypto|rollout|keyStore)\/|signing/;

// Rule: { id, scopes: (scope)=>bool, kind: "zero"|"baseline"|"per-file",
//         cap (per-file), measure(ctx) -> count }
// ctx: { path, scope, raw, code (comments+strings blanked),
//        noComments (comments blanked, strings kept) }
const inScopes = (...names) => (scope) =>
  names.some((n) => scope === n || scope.startsWith(`${n}/`));
const MIRRORED = inScopes("mirrored");
const PORT_CODE = (scope) =>
  scope === "mirrored" || scope === "test" || scope === "entry" ||
  scope.startsWith("platform/");
const RULES = [
  // any cap: 0 by measurement; a justified boundary use must land as a
  // reviewed baseline entry, never as silent growth (section 12).
  { id: "explicit-any", scopes: PORT_CODE, kind: "baseline",
    measure: ({ code }) => count(code,
      /:\s*any\b|<any>|\bas any\b|\bany\[\]|Array<any>|Record<[^<>]*,\s*any\s*>|Promise<any>/g) },
  { id: "ts-ignore", scopes: (s) => PORT_CODE(s) || s === "scripts", kind: "zero",
    // Directive form only (own-line // @ts-ignore), so prose mentions
    // of the cap do not count.
    measure: ({ raw }) => count(raw, /^\s*\/\/\s*@ts-ignore\b/gm) },
  { id: "ts-expect-error", scopes: PORT_CODE, kind: "per-file",
    cap: ({ path }) => (P0_RE.test(path) ? 0 : 1),
    measure: ({ raw }) => count(raw, /^\s*\/\/\s*@ts-expect-error\b/gm) },
  { id: "node-import", scopes: MIRRORED, kind: "zero",
    measure: ({ noComments }) =>
      importSpecs(noComments).filter((s) => s.startsWith("node:")).length },
  { id: "bare-import", scopes: MIRRORED, kind: "zero",
    measure: ({ noComments }) =>
      importSpecs(noComments).filter((s) => !s.startsWith(".")).length },
  { id: "platform-import", scopes: MIRRORED, kind: "zero",
    measure: ({ noComments }) =>
      importSpecs(noComments).filter((s) => /(^|\/)platform\//.test(s)).length },
  { id: "relative-import-extension", scopes: PORT_CODE, kind: "zero",
    measure: ({ noComments }) => importSpecs(noComments)
      .filter((s) => s.startsWith(".") && !/\.(ts|tsx|json)$/.test(s)).length },
  { id: "buffer-global", scopes: (s) => s === "mirrored" ||
      s === "platform/workers" || s === "platform/supabase-edge", kind: "zero",
    measure: ({ code }) => count(code, /\bBuffer\b/g) },
  { id: "process-global", scopes: (s) => s === "mirrored" ||
      s === "platform/workers" || s === "platform/supabase-edge", kind: "zero",
    measure: ({ code }) => count(code, /\bprocess\./g) },
  { id: "bun-global", scopes: (s) => s === "mirrored" ||
      s === "platform/node" || s === "platform/workers" ||
      s === "platform/supabase-edge" || s === "platform/vercel" ||
      s === "platform/postgres" || s === "platform/node-compat",
    kind: "zero",
    measure: ({ code }) => count(code, /\bBun\./g) },
  { id: "deno-global", scopes: (s) => s === "mirrored" ||
      s === "platform/node" || s === "platform/bun" ||
      s === "platform/workers" || s === "platform/vercel" ||
      s === "platform/postgres" || s === "platform/node-compat",
    kind: "zero",
    measure: ({ code }) => count(code, /\bDeno\./g) },
  { id: "async-local-storage", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /\bAsyncLocalStorage\b/g) },
  { id: "locale-collation", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /\.localeCompare\s*\(|Intl\.Collator/g) },
  { id: "math-random", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /Math\.random\s*\(/g) },
  { id: "date-now", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /Date\.now\s*\(/g) },
  { id: "crypto-random-uuid", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /crypto\.randomUUID\s*\(/g) },
  { id: "eval", scopes: MIRRORED, kind: "zero",
    // Bare eval only: redis EVAL is a method (client.eval(...), an
    // interface/class method declaration at line start, async eval()).
    measure: ({ code }) => [...code.matchAll(/(?<![\w$.])eval\s*\(/g)]
      .filter((m) => {
        const lineStart = code.lastIndexOf("\n", m.index) + 1;
        const prefix = code.slice(lineStart, m.index);
        return !/^\s*(async\s+)?$/.test(prefix);
      }).length },
  { id: "new-function", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /new\s+Function\s*\(/g) },
  { id: "dynamic-import-nonliteral", scopes: MIRRORED, kind: "zero",
    measure: ({ noComments }) => count(noComments, /\bimport\s*\(\s*(?!["'`])/g) },
  { id: "char-code-at", scopes: PORT_CODE, kind: "zero",
    measure: ({ code }) => count(code, /\.charCodeAt\s*\(/g) },
  { id: "loose-equality", scopes: MIRRORED, kind: "zero",
    // == null / != null is the sanctioned null-or-undefined idiom and
    // is not loose coercion; every other == / != is forbidden.
    measure: ({ code }) => [...code.matchAll(/(?<![=!<>])(==|!=)(?!=)/g)]
      .filter((m) => !/^\s*null\b/.test(code.slice(m.index + 2)) &&
        !/\bnull\s*$/.test(code.slice(Math.max(0, m.index - 8), m.index))).length },
  { id: "throw-plain-error", scopes: (s) => s === "mirrored" ||
      s === "entry" || s.startsWith("platform/"), kind: "zero",
    measure: ({ code }) => count(code, /\bthrow\s+new\s+Error\s*\(/g) },
  { id: "plain-error-construction", scopes: (s) => s === "mirrored" ||
      s === "entry" || s.startsWith("platform/"), kind: "zero",
    // Section 5: ad-hoc errors are fresh PortError, wherever they
    // are constructed (throw, return, stream error, callback).
    // Subclasses (PortError, JsonSyntaxError) do not match.
    measure: ({ code }) => count(code, /\bnew\s+Error\s*\(/g) },
  { id: "result-type", scopes: (s) => s === "mirrored" ||
      s === "entry" || s.startsWith("platform/"), kind: "zero",
    // Section 5: no Result<T, E> return convention. A bare mirrored
    // Go struct named Result (expoimport) is not the convention and
    // does not match; only the generic form does.
    measure: ({ code }) => count(code, /\bResult\s*</g) },
  { id: "cause-identity-match", scopes: MIRRORED, kind: "zero",
    // Section 5: sentinel checks go through errorsIs/errorsAs over
    // the whole cause tree, never direct .cause identity. Existence
    // checks (.cause !== undefined, in the helpers themselves) are
    // not identity matches.
    measure: ({ code }) => count(code,
      /\.cause\s*(===|!==)(?!\s*(?:undefined|null)\b)/g) },
  { id: "date-construction", scopes: MIRRORED, kind: "zero",
    // Section 8: argument-less new Date() is a direct clock read,
    // same as Date.now; the injected clock is the only source.
    measure: ({ code }) => count(code, /\bnew\s+Date\s*\(\s*\)/g) },
  { id: "parse-int-radix", scopes: (s) => s === "mirrored" ||
      s === "entry" || s.startsWith("platform/"), kind: "zero",
    // Section 12 loose parsers: parseInt always carries its radix,
    // so a 0x-prefixed input can never switch bases silently.
    measure: ({ code }) => {
      let violations = 0;
      for (const m of code.matchAll(/\bparseInt\s*\(/g)) {
        let depth = 1;
        let commas = 0;
        for (let i = m.index + m[0].length; i < code.length && depth > 0; i++) {
          const c = code[i];
          if (c === "(" || c === "[" || c === "{") depth++;
          else if (c === ")" || c === "]" || c === "}") depth--;
          else if (c === "," && depth === 1) commas++;
        }
        if (commas < 1) violations++;
      }
      return violations;
    } },
  { id: "throw-non-error", scopes: (s) => s === "mirrored" || s === "entry",
    kind: "zero",
    measure: ({ noComments }) =>
      count(noComments, /\bthrow\s+(["'`]|\d)/g) },
  { id: "sentinel-property", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /\.sentinel\b/g) },
  { id: "code-string-match", scopes: MIRRORED, kind: "zero",
    measure: ({ code }) => count(code, /\.code\s*(===|!==)/g) },
  { id: "enum-namespace", scopes: PORT_CODE, kind: "zero",
    measure: ({ code }) => count(code,
      /^\s*(export\s+)?(declare\s+)?(const\s+)?enum\s+\w+|^\s*(export\s+)?namespace\s+\w+/gm) },
  { id: "parameter-properties", scopes: PORT_CODE, kind: "zero",
    measure: ({ code }) => count(code,
      /constructor\s*\([^)]*\b(private|protected|public)\s+(readonly\s+)?\w+\s*[:=,)]/g) },
  { id: "string-raw-nonascii", scopes: PORT_CODE, kind: "zero",
    measure: ({ noComments }) => [...noComments.matchAll(/String\.raw`([^`]*)`/g)]
      .filter((m) => /[^\x00-\x7F]/.test(m[1])).length },
  { id: "barrel-index", scopes: (s) => s === "mirrored" || s === "entry" ||
      s.startsWith("platform/"), kind: "zero",
    measure: ({ path }) => (path.endsWith("/index.ts") ? 1 : 0) },
  { id: "todo-port", scopes: (s) => s === "mirrored" || s === "entry" ||
      s.startsWith("platform/"), kind: "per-file",
    cap: ({ path }) => (statusByTsPath.get(path) === "ported" ? 0 : 7),
    measure: ({ raw }) => count(raw, /TODO\(port\)/g) },
  // Platform isolation (section 12 table).
  { id: "platform-node-specifier", scopes: inScopes("platform/bun",
      "platform/workers", "platform/supabase-edge", "platform/postgres"),
    kind: "zero",
    measure: ({ noComments }) => importSpecs(noComments)
      .filter((s) => s.startsWith("node:") || s.startsWith("npm:")).length },
  { id: "platform-cross-import",
    scopes: (s) => s === "entry" || s.startsWith("platform/"),
    kind: "zero",
    // No runtime imports another runtime: platform/<runtime>/ and
    // the cmd/api entry points may import their own runtime's
    // directory plus the shared platform/postgres/ and
    // platform/node-compat/ (the node:* surface Node and Bun both
    // implement). Shared directories and shared entry files
    // (boot/compose) may import no runtime directory at all.
    measure: ({ path, noComments }) => {
      const RUNTIMES = new Set(["node", "bun", "workers", "vercel", "supabase-edge"]);
      const ENTRY_RUNTIME = {
        "cmd/api/main.ts": "node",
        "cmd/api/bun.ts": "bun",
        "cmd/api/workers.ts": "workers",
        "cmd/api/vercel.ts": "vercel",
        "cmd/api/supabase-edge.ts": "supabase-edge",
      };
      const own = path.startsWith("platform/")
        ? path.split("/")[1]
        : ENTRY_RUNTIME[path] ?? null;
      return importSpecs(noComments).filter((spec) => {
        let target = null;
        const viaPlatform = /(?:^|\/)platform\/([\w-]+)\//.exec(spec);
        if (viaPlatform) target = viaPlatform[1];
        else if (path.startsWith("platform/")) {
          const sibling = /^\.\.\/([\w-]+)\//.exec(spec);
          if (sibling) target = sibling[1];
        }
        return target !== null && RUNTIMES.has(target) && target !== own;
      }).length;
    } },
  { id: "platform-bare-import", scopes: inScopes("platform/postgres"),
    kind: "zero",
    measure: ({ noComments }) => importSpecs(noComments)
      .filter((s) => !s.startsWith(".") && s !== "pg").length },
];

const files = tracked
  .filter((p) => /\.(ts|tsx|mts|mjs)$/.test(p))
  .map((p) => ({ path: p, scope: scopeOf(p) }))
  .filter((f) => f.scope && (f.scope === "scripts" || f.path.endsWith(".ts")));

const measured = new Map(); // `${rule}\t${path}` -> count (nonzero only)
const failures = [];
let portErrorDefs = [];
for (const { path, scope } of files) {
  let raw;
  try { raw = readFileSync(join(root, path), "utf8"); } catch { continue; }
  const ctx = {
    path, scope, raw,
    code: blank(raw, { strings: true }),
    noComments: blank(raw, { strings: false }),
  };
  if (scope !== "scripts" && scope !== "test" &&
      /class\s+PortError\s+extends\s+Error\b/.test(ctx.code)) {
    portErrorDefs.push(path);
  }
  for (const rule of RULES) {
    if (!rule.scopes(scope)) continue;
    const n = rule.measure(ctx);
    if (reportOnly && n > 0) console.log(`${rule.id}\t${path}\t${n}\t(${scope})`);
    if (rule.kind === "baseline") {
      if (n > 0) measured.set(`${rule.id}\t${path}`, n);
    } else if (rule.kind === "zero" && n > 0) {
      failures.push(`${path}: ${rule.id} count ${n}, cap 0 (PORTING.md rulebook)`);
    } else if (rule.kind === "per-file" && n > rule.cap(ctx)) {
      failures.push(`${path}: ${rule.id} count ${n}, per-file cap ${rule.cap(ctx)}`);
    }
  }
}
if (portErrorDefs.length !== 1 || portErrorDefs[0] !== "internal/types/errors.ts") {
  failures.push(
    `exactly one PortError definition must exist at internal/types/errors.ts, ` +
    `found: ${portErrorDefs.join(", ") || "(none)"}`);
}

if (writeBaseline) {
  const lines = ["rule\tpath\tcount\tnote"];
  for (const [key, n] of [...measured.entries()].sort()) {
    lines.push(`${key}\t${n}\treviewed baseline; shrink only, update in the same change`);
  }
  writeFileSync(join(root, BASELINE_PATH), lines.join("\n") + "\n");
  console.log(`wrote ${BASELINE_PATH} (${measured.size} entries)`);
  process.exit(failures.length ? 1 : 0);
}

// Exact-match baseline ratchet.
const baseline = new Map();
if (existsSync(join(root, BASELINE_PATH))) {
  const lines = readFileSync(join(root, BASELINE_PATH), "utf8").trimEnd().split("\n");
  for (const line of lines.slice(1)) {
    const [rule, path, countText] = line.split("\t");
    if (rule && path) baseline.set(`${rule}\t${path}`, Number.parseInt(countText, 10));
  }
}
for (const [key, n] of measured) {
  const frozen = baseline.get(key);
  if (frozen === undefined) {
    failures.push(`${key.replace("\t", " ")}: count ${n} not in baseline ` +
      `(new violation; fix it or add a reviewed baseline entry)`);
  } else if (n > frozen) {
    failures.push(`${key.replace("\t", " ")}: count ${n} exceeds frozen baseline ${frozen}`);
  } else if (n < frozen) {
    failures.push(`${key.replace("\t", " ")}: count ${n} below frozen baseline ${frozen}; ` +
      `update ${BASELINE_PATH} in the same change to lock in the shrink`);
  }
}
for (const key of baseline.keys()) {
  if (!measured.has(key)) {
    failures.push(`${key.replace("\t", " ")}: stale baseline entry (count is now 0); ` +
      `remove it from ${BASELINE_PATH}`);
  }
}

if (reportOnly) process.exit(0);
if (failures.length) {
  console.error(`rulebook lint failed (${failures.length}):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
const byScope = {};
for (const f of files) byScope[f.scope] = (byScope[f.scope] ?? 0) + 1;
console.log(
  `rulebook lint passed (${files.length} files: ` +
  Object.entries(byScope).sort().map(([k, v]) => `${k}=${v}`).join(", ") +
  `; baseline entries=${baseline.size})`,
);
