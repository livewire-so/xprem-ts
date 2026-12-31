// D-19 difficulty regrade proposal: deterministic, no LLM, no writes.
//
// Population: MIT production Go files in MAPPING.tsv (license=mit, *.go,
// not *_test.go, status=pending). Generated D0 sqlc files are excluded;
// tests and already-TypeScript rows are out of scope by construction.
//
// Why: only 8 of those files are graded D1, and two of them (types.go,
// metrics.go) are implausible leaves, so a D1 pilot sample exhausts the
// population and per-grade unit costs extrapolate to almost nothing.
// This script proposes a regrade in which D1 is a representative leaf
// population: small low-risk D2 files move down, oversized D1 files move
// up. It prints a proposal only; MAPPING.tsv is never modified here.
// Applying the proposal is a coordinator decision.
//
// Scoring (per file, all inputs printed in --format tsv):
//   size:    LOC <=40:0, <=80:1, <=120:2, <=250:3, >250:4
//   imports: <=3:0, <=6:1, <=12:2, >12:3
//   risk signals (grep over comment/string-stripped code, plus imports):
//     concurrency 2  go func / chan / sync. / atomic. / errgroup / WaitGroup
//     transaction 2  WithTx / BeginTx / FOR UPDATE / advisory lock
//     crypto      2  crypto/* or x/crypto import
//     unsafe      2  unsafe / reflect import, //go: directive
//     sql         1  pgdb / database/sql / pgx
//     process     1  os/exec / syscall / os/signal import, os.Exit / log.Fatal
//     network     1  http.Client / ListenAndServe / websocket (a bare
//                    net/http import is handler surface, not counted)
//     panic       1  panic( / recover()
//     timers      1  time.After / NewTicker / NewTimer / time.Sleep
//     filesystem  1  os.Open/Create/ReadFile/WriteFile/MkdirAll/Remove/Rename, filepath.
//     domain      1  path or internal import in crypto/oauth/auth/bucket/
//                    rollout/keyStore/bsdiff (domain risk grep cannot see
//                    in the file body alone)
//     globals     1  >=5 package-level var declarations
//     json-shape  1  >=10 omitempty/RawMessage occurrences
//   grade: score <=3 and LOC <=130 -> D1; score >=9 -> D3; else D2.
//   Existing D3 is a floor: the proposal never demotes D3, because the
//   current D3 assignment encodes domain risk (auth, storage, binary
//   algorithms) that these signals demonstrably miss (see the
//   score-only demotion candidates in the report). Demoting D3 needs
//   human review per file, not a threshold.
//
// Usage:
//   node scripts/porting/regrade-difficulty.mjs            # markdown report
//   node scripts/porting/regrade-difficulty.mjs --format tsv
//   bun  scripts/porting/regrade-difficulty.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const formatArg = process.argv.indexOf("--format");
const format = formatArg >= 0 ? process.argv[formatArg + 1] : "markdown";
if (!["markdown", "tsv"].includes(format)) {
  console.error("usage: regrade-difficulty.mjs [--format markdown|tsv]");
  process.exit(2);
}

// Strip Go comments and string/rune literals so risk grep sees code, not
// prose ("for update" in a log line is not FOR UPDATE; "sync." in a
// comment is not a mutex). Newlines are preserved. SQL lock phrases are
// checked against the raw source separately, uppercase only.
function stripCommentsAndStrings(source) {
  let out = "";
  let state = null; // "line" | "block" | '"' | "'" | "`"
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const n = source[i + 1] ?? "";
    if (state === "line") {
      if (c === "\n") { state = null; out += c; }
      continue;
    }
    if (state === "block") {
      if (c === "\n") out += c;
      if (c === "*" && n === "/") { state = null; i++; }
      continue;
    }
    if (state) {
      if (c === "\n") out += c;
      if (state !== "`" && c === "\\") { i++; continue; }
      if (c === state) state = null;
      continue;
    }
    if (c === "/" && n === "/") { state = "line"; i++; continue; }
    if (c === "/" && n === "*") { state = "block"; i++; continue; }
    if (c === '"' || c === "'" || c === "`") { state = c; out += " "; continue; }
    out += c;
  }
  return out;
}

function parseImports(source) {
  const block = source.match(/import\s*\(([\s\S]*?)\)/);
  if (block) return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const single = source.match(/import\s+(?:[\w.]+\s+)?"([^"]+)"/);
  return single ? [single[1]] : [];
}

const DOMAIN_SEGMENTS = new Set(
  ["crypto", "oauth", "auth", "bucket", "rollout", "keyStore", "bsdiff"]);

function analyze(row) {
  const raw = readFileSync(join(repoRoot, row.go_path), "utf8");
  const code = stripCommentsAndStrings(raw);
  const imports = parseImports(raw);
  const loc = (raw.match(/\n/g) ?? []).length;
  const hasImport = (re) => imports.some((path) => re.test(path));
  const domain =
    row.go_path.split("/").some((segment) =>
      DOMAIN_SEGMENTS.has(segment.replace(/\.go$/, "")) ||
      [...DOMAIN_SEGMENTS].some((d) => segment.startsWith(d + "_"))) ||
    imports.some((path) =>
      path.split("/").some((segment) => DOMAIN_SEGMENTS.has(segment)));
  const globals = (code.match(/^var[\s(]/gm) ?? []).length;
  const jsonShape =
    (raw.match(/omitempty/g) ?? []).length +
    (code.match(/RawMessage/g) ?? []).length;
  const signals = {
    concurrency: /\bgo\s+func\b|\bchan\b|sync\.|atomic\.|errgroup|WaitGroup/.test(code),
    transaction: /WithTx|BeginTx/.test(code) ||
      /FOR UPDATE|advisory_(?:xact_)?lock/.test(raw),
    crypto: hasImport(/^(?:crypto\/|golang\.org\/x\/crypto\/)/),
    unsafe: hasImport(/^(?:unsafe|reflect)$/) || /\/\/go:/.test(raw),
    sql: hasImport(/(?:^|\/)pgdb$|^database\/sql|^github\.com\/jackc\/pgx\//) ||
      /\bpgdb\./.test(code),
    process: hasImport(/^(?:os\/exec|syscall|os\/signal)$/) ||
      /os\.Exit|log\.Fatal/.test(code),
    network: /http\.Client|ListenAndServe/.test(code) ||
      hasImport(/websocket/),
    panic: /\bpanic\(|\brecover\(\)/.test(code),
    timers: /time\.After|NewTicker|NewTimer|time\.Sleep/.test(code),
    filesystem:
      /os\.(?:Open|Create|ReadFile|WriteFile|MkdirAll|Remove|Rename)|filepath\./.test(code),
    domain,
    globals: globals >= 5,
    "json-shape": jsonShape >= 10,
  };
  const weights = {
    concurrency: 2, transaction: 2, crypto: 2, unsafe: 2, sql: 1,
    process: 1, network: 1, panic: 1, timers: 1, filesystem: 1, domain: 1,
    globals: 1, "json-shape": 1,
  };
  const sizePoints = loc <= 40 ? 0 : loc <= 80 ? 1 : loc <= 120 ? 2 : loc <= 250 ? 3 : 4;
  const importPoints =
    imports.length <= 3 ? 0 : imports.length <= 6 ? 1 : imports.length <= 12 ? 2 : 3;
  const signalPoints = Object.entries(signals)
    .filter(([, present]) => present)
    .reduce((sum, [name]) => sum + weights[name], 0);
  const score = sizePoints + importPoints + signalPoints;
  const scoreGrade = score <= 3 && loc <= 130 ? "D1" : score >= 9 ? "D3" : "D2";
  // Existing D3 is a floor (see header): proposal never demotes it.
  const proposed = row.difficulty === "D3" ? "D3" : scoreGrade;
  return {
    path: row.go_path, current: row.difficulty, proposed, scoreGrade,
    loc, imports: imports.length,
    internalImports: imports.filter((path) => path.startsWith("xprem/")).length,
    score, sizePoints, importPoints, signalPoints,
    signals: Object.entries(signals).filter(([, p]) => p).map(([name]) => name),
  };
}

const lines = readFileSync(join(repoRoot, "MAPPING.tsv"), "utf8")
  .trimEnd().split("\n");
const header = lines[0].split("\t");
const rows = lines.slice(1)
  .map((line) => Object.fromEntries(
    line.split("\t").map((value, i) => [header[i], value])))
  .filter((row) => row.license === "mit" && row.go_path.endsWith(".go") &&
    !row.go_path.endsWith("_test.go") && row.status === "pending")
  .map(analyze)
  .sort((a, b) => a.path.localeCompare(b.path));

if (format === "tsv") {
  console.log([
    "go_path", "current", "proposed", "score_grade", "loc", "imports",
    "internal_imports", "score", "size_points", "import_points",
    "signal_points", "signals",
  ].join("\t"));
  for (const row of rows) {
    console.log([
      row.path, row.current, row.proposed, row.scoreGrade, row.loc,
      row.imports, row.internalImports, row.score, row.sizePoints,
      row.importPoints, row.signalPoints, row.signals.join(","),
    ].join("\t"));
  }
  process.exit(0);
}

const GRADES = ["D1", "D2", "D3"];
const totalLoc = (list) => list.reduce((sum, row) => sum + row.loc, 0);
const median = (list) => {
  const sorted = [...list].sort((a, b) => a.loc - b.loc);
  return sorted.length ? sorted[sorted.length >> 1].loc : 0;
};
const fmt = (n) => n.toLocaleString("en-US");

console.log(`Population: ${rows.length} MIT production Go files, ${fmt(totalLoc(rows))} LOC.\n`);
console.log("| Grade | Before: files | Before: LOC | Before: median LOC | After: files | After: LOC | After: median LOC |");
console.log("|---|---:|---:|---:|---:|---:|---:|");
for (const grade of GRADES) {
  const before = rows.filter((row) => row.current === grade);
  const after = rows.filter((row) => row.proposed === grade);
  console.log(`| ${grade} | ${before.length} | ${fmt(totalLoc(before))} | ${median(before)} | ${after.length} | ${fmt(totalLoc(after))} | ${median(after)} |`);
}
console.log("\nTransitions (current -> proposed):\n");
console.log("| Transition | Files | LOC |");
console.log("|---|---:|---:|");
for (const from of GRADES) {
  for (const to of GRADES) {
    const list = rows.filter((row) => row.current === from && row.proposed === to);
    if (list.length) console.log(`| ${from} -> ${to} | ${list.length} | ${fmt(totalLoc(list))} |`);
  }
}
const changed = rows.filter((row) => row.current !== row.proposed);
console.log(`\nProposal diff: ${changed.length} of ${rows.length} rows change difficulty ` +
  `(${fmt(totalLoc(changed))} LOC); MAPPING.tsv itself is not modified.`);

console.log("\nCurrent D1 files under the proposal:\n");
console.log("| File | LOC | Imports | Score | Signals | Proposed |");
console.log("|---|---:|---:|---:|---|---|");
for (const row of rows.filter((r) => r.current === "D1")) {
  console.log(`| \`${row.path}\` | ${row.loc} | ${row.imports} | ${row.score} | ${row.signals.join(", ") || "-"} | ${row.proposed} |`);
}

console.log("\nD2 -> D3 promotions:\n");
console.log("| File | LOC | Imports | Score | Signals |");
console.log("|---|---:|---:|---:|---|");
for (const row of rows.filter((r) => r.current === "D2" && r.proposed === "D3")) {
  console.log(`| \`${row.path}\` | ${row.loc} | ${row.imports} | ${row.score} | ${row.signals.join(", ")} |`);
}

const demoteCandidates = rows.filter(
  (row) => row.current === "D3" && row.scoreGrade !== "D3");
console.log(`\nScore-only D3 demotion candidates (kept D3 by the floor, ` +
  `human review only): ${demoteCandidates.length} files, ` +
  `${fmt(totalLoc(demoteCandidates))} LOC.`);

console.log("\nSensitivity of the D1 boundary (score cutoff, LOC cap 130 kept):\n");
console.log("| D1 score cutoff | D1 files (excl. D3 floor) | D1 LOC |");
console.log("|---:|---:|---:|");
for (const cutoff of [2, 3, 4]) {
  const list = rows.filter((row) =>
    row.current !== "D3" && row.score <= cutoff && row.loc <= 130);
  console.log(`| <=${cutoff} | ${list.length} | ${fmt(totalLoc(list))} |`);
}
