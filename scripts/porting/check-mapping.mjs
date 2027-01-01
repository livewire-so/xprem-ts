// MAPPING.tsv reverse-completeness and ledger-integrity gate.
//
// The inventory generator (generate-inventory.mjs) builds rows from the
// upstream pin plus a hand-maintained port-only list, so two failure
// modes used to be invisible:
//   - reverse orphans: tracked files in this tree that no row mentions
//     (233 at stage 11: consolidated test suites, marshal pairs, judge
//     and conformance tooling, stage reports, workflows);
//   - fictional counterparts: rows claiming a ts_path that does not
//     exist (76 consolidated Go test rows pointing at mechanical
//     foo.test.ts paths, 23 excluded rows pointing at would-be paths).
// This gate fails on both, plus the ledger invariants the sync
// procedure relies on. MAPPING.tsv is generated, never hand-edited:
// fix generate-inventory.mjs (TS_ONLY / TS_PATH_OVERRIDES) and
// regenerate.
//
// Usage: node scripts/porting/check-mapping.mjs [--root <repo-root>]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const root = opt("--root", join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

const HEADER = ["go_path", "ts_path", "status", "license", "difficulty",
  "divergence", "last_synced_sha", "notes"];
const STATUSES = new Set(["ported", "stub", "ts-only", "excluded", "pending", "generated"]);
const LICENSES = new Set(["mit", "ee", "asset"]);
const DIFFICULTIES = new Set(["D0", "D1", "D2", "D3"]);
const failures = [];
const fail = (msg) => failures.push(msg);

const tracked = new Set(
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean),
);
const isEe = (p) => p.split("/").includes("ee");
function mechanicalTs(goPath) {
  if (goPath === "go.mod") return "package.json";
  if (goPath === "go.sum") return "package-lock.json";
  if (goPath.endsWith("_test.go")) return goPath.slice(0, -"_test.go".length) + ".test.ts";
  if (goPath.endsWith(".go")) return goPath.slice(0, -3) + ".ts";
  return goPath;
}

const lines = readFileSync(join(root, "MAPPING.tsv"), "utf8").trimEnd().split("\n");
if (lines[0] !== HEADER.join("\t")) {
  fail(`MAPPING.tsv header mismatch: ${JSON.stringify(lines[0])}`);
}
const rows = lines.slice(1).map((line, i) => {
  const cells = line.split("\t");
  if (cells.length !== HEADER.length) {
    fail(`MAPPING.tsv line ${i + 2}: ${cells.length} columns, expected ${HEADER.length}`);
  }
  return Object.fromEntries(HEADER.map((h, j) => [h, cells[j] ?? ""]));
});

const goSeen = new Map();
const tsRows = new Map();
const mapped = new Set();
let prevKey = "";
for (const [i, r] of rows.entries()) {
  const where = `MAPPING.tsv line ${i + 2} (${r.go_path || r.ts_path || "?"})`;
  const key = r.go_path || r.ts_path;
  if (key < prevKey) fail(`${where}: rows not sorted by go_path/ts_path (${key} after ${prevKey})`);
  prevKey = key;
  if (!STATUSES.has(r.status)) fail(`${where}: unknown status ${JSON.stringify(r.status)}`);
  if (!LICENSES.has(r.license)) fail(`${where}: unknown license ${JSON.stringify(r.license)}`);
  if (!DIFFICULTIES.has(r.difficulty)) fail(`${where}: unknown difficulty ${JSON.stringify(r.difficulty)}`);
  if (!/^[0-9a-f]{40}$/.test(r.last_synced_sha)) fail(`${where}: last_synced_sha is not a full commit sha`);
  if (!r.notes.trim()) fail(`${where}: notes must not be empty`);
  // Divergence completeness: only a faithful ported row may leave the
  // column empty (empty = no intentional difference from upstream).
  if (r.status !== "ported" && !r.divergence.trim()) {
    fail(`${where}: status ${r.status} requires a divergence entry`);
  }
  if (r.status === "ts-only") {
    if (r.go_path) fail(`${where}: ts-only (port-only) rows must have empty go_path`);
    if (!r.ts_path) fail(`${where}: ts-only rows must name the port file in ts_path`);
  } else if (!r.go_path) {
    fail(`${where}: status ${r.status} requires a go_path`);
  }
  if (r.go_path) {
    if (goSeen.has(r.go_path)) fail(`${where}: duplicate go_path (also line ${goSeen.get(r.go_path)})`);
    goSeen.set(r.go_path, i + 2);
    mapped.add(r.go_path);
    // Legitimate absences: ee originals were removed from the tree
    // and replaced by clean-room stubs at ts_path; and excluded rows
    // with no ts_path whose upstream file was removed from the tree
    // outright (stage-12 legal shard: ee-feature screenshots, legal
    // item 5) -- the row stays as the removal record.
    const eeStub = r.status === "stub" && r.license === "ee";
    const removedExcluded = r.status === "excluded" && !r.ts_path;
    if (!tracked.has(r.go_path) && !eeStub && !removedExcluded) {
      fail(`${where}: go_path is not a tracked file`);
    }
  }
  if (r.ts_path) {
    mapped.add(r.ts_path);
    if (!tsRows.has(r.ts_path)) tsRows.set(r.ts_path, []);
    tsRows.get(r.ts_path).push(r);
    if (!tracked.has(r.ts_path)) {
      fail(`${where}: ts_path ${r.ts_path} does not exist (fictional counterpart; ` +
        `point at the real consolidated suite via TS_PATH_OVERRIDES, or leave ` +
        `ts_path empty for an excluded file that was never translated)`);
    }
  } else if (r.status !== "excluded") {
    fail(`${where}: empty ts_path is only allowed for excluded rows`);
  }
  if ((isEe(r.go_path) || isEe(r.ts_path)) && r.license !== "ee") {
    fail(`${where}: ee path segment but license=${r.license}`);
  }
  if (r.license === "ee" && r.status !== "stub" && r.status !== "excluded") {
    fail(`${where}: ee-licensed row has status ${r.status}`);
  }
}

// Shared ts_path is legitimate only for consolidated test suites:
// a port-only (ts-only) suite row and/or one mechanical primary row,
// plus rows whose divergence records the consolidation. Anything else
// hides a missing counterpart.
for (const [tsPath, sharing] of tsRows) {
  if (sharing.length < 2) continue;
  const legitimate = tsPath.endsWith(".test.ts") && sharing.every((r) =>
    r.status === "ts-only" ||
    mechanicalTs(r.go_path) === tsPath ||
    r.divergence.startsWith("test consolidated into "));
  if (!legitimate) {
    fail(`MAPPING.tsv: ts_path ${tsPath} shared by ${sharing.length} rows ` +
      `(${sharing.map((r) => r.go_path || "(ts-only)").join(", ")}); sharing is ` +
      `only allowed for consolidated test suites recorded in divergence`);
  }
}

// Reverse completeness: every tracked file must be accounted for.
const orphans = [...tracked].filter((p) => !mapped.has(p)).sort();
for (const p of orphans) {
  fail(`orphan tracked file with no MAPPING.tsv row: ${p} ` +
    `(register it in generate-inventory.mjs TS_ONLY or map it, then regenerate)`);
}

if (failures.length) {
  console.error(`mapping check failed (${failures.length}):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(
  `mapping check passed (${rows.length} rows, ${tracked.size} tracked files, ` +
  `0 orphans, 0 fictional ts_path)`,
);
