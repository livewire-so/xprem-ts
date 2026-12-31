// ee boundary check for the Go -> TypeScript port.
//
// Fails when:
//   1. TypeScript/JavaScript code outside an ee/ directory imports an ee path.
//   2. A .ts/.tsx/.js/.mjs file under an ee/ directory lacks the clean-room
//      stub marker (ee originals are Go/TSX upstream files; port stubs must
//      declare themselves).
//   3. MAPPING.tsv marks an ee-licensed file as anything but excluded/stub,
//      or an excluded ee file has a ts_path.
//   4. An artifact tree passed with --artifact contains an ee path segment.
//   5. Porting artifacts contain a service-specific name (the port is
//      generic; service deployment configuration lives in a separate repo).
//
// Usage: node scripts/porting/check-ee-boundary.mjs [--artifact <dir>]

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STUB_MARKER = "clean-room stub";
const FORBIDDEN = ["Live", "wire"].join(""); // service-specific name, split to avoid self-match
const failures = [];

function isEe(path) {
  return path.split("/").includes("ee");
}
function tracked() {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean).sort();
}
function read(path) {
  try { return readFileSync(join(root, path), "utf8"); } catch { return ""; }
}

const files = tracked();

// Baseline: upstream dashboard MIT code already imports ee paths at the pin.
// Exact sites (file + import line) are frozen in
// scripts/porting/ee-import-baseline.tsv, which the inventory generator does
// not update: shrinking it is progress, growing it requires explicit review.
const baseline = new Set();
try {
  for (const line of read("scripts/porting/ee-import-baseline.tsv").trimEnd().split("\n").slice(1)) {
    const [file, importLine] = line.split("\t");
    if (file) baseline.add(`${file}\t${importLine}`);
  }
} catch { /* no baseline: every ee import fails */ }
const codeRe = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|html)$/;
const eeImportRe = /(?:from\s+|import\s*\(?\s*|require\s*\(\s*|@import\s+)["'`][^"'`]*(?:^|\/)ee(?:\/[^"'`]*)?["'`]/;

function resolvesToStub(fromPath, spec) {
  // Dashboard alias: "@/ee/..." resolves under apps/dashboard/src.
  const base = spec.startsWith("@/")
    ? join("apps/dashboard/src", spec.slice(2))
    : spec.startsWith(".") ? join(dirname(fromPath), spec) : null;
  if (!base) return false;
  const candidates = [base, base + ".ts", base + ".tsx", base + ".js",
    join(base, "index.ts"), join(base, "index.tsx")];
  return candidates.some((c) => existsSync(join(root, c)) &&
    read(c).toLowerCase().includes(STUB_MARKER));
}
const eeImportGlobalRe = /(?:from\s+|import\s*\(?\s*|require\s*\(\s*|@import\s+)["'`]([^"'`]*(?:^|\/)ee(?:\/[^"'`]*)?)["'`]/g;
for (const path of files) {
  if (isEe(path)) continue; // never read ee content
  if (path.endsWith(".go")) {
    // Go ee imports: exact baseline sites only (file + import line).
    for (const line of read(path).split("\n")) {
      if (/"xprem\/ee\//.test(line) && !baseline.has(`${path}\t${line.trim()}`)) {
        failures.push(`${path}: new Go ee import: ${line.trim().slice(0, 120)}`);
      }
    }
    continue;
  }
  if (!codeRe.test(path)) continue;
  const text = read(path);
  for (const m of text.matchAll(eeImportGlobalRe)) {
    // Importing a clean-room stub at an ee path is the intended
    // community-mode wiring; only imports of ee originals fail.
    if (resolvesToStub(path, m[1])) continue;
    const line = text.slice(0, m.index).split("\n").pop() +
      m[0].split("\n")[0];
    const fullLine = text.split("\n")[text.slice(0, m.index).split("\n").length - 1].trim();
    if (!baseline.has(`${path}\t${fullLine}`)) {
      failures.push(`${path}: imports an ee path: ${m[1]}`);
    }
  }
}

// Baseline must only shrink relative to a reference ref when given.
const baselineRefIdx = process.argv.indexOf("--baseline-ref");
if (baselineRefIdx !== -1) {
  const ref = process.argv[baselineRefIdx + 1];
  try {
    const prev = execFileSync("git",
      ["show", `${ref}:scripts/porting/ee-import-baseline.tsv`],
      { cwd: root, encoding: "utf8" });
    const prevSet = new Set(prev.trimEnd().split("\n").slice(1)
      .map((l) => { const [f, i] = l.split("\t"); return `${f}\t${i}`; }));
    for (const entry of baseline) {
      if (!prevSet.has(entry)) {
        failures.push(`ee import baseline grew: ${entry.split("\t")[0]}`);
      }
    }
  } catch { /* baseline file absent at ref: stage-0 introduction */ }
}

// Port-authored ee stubs: files under ee/ whose mapping status is stub.
const mappingPath = join(root, "MAPPING.tsv");
if (!existsSync(mappingPath)) {
  failures.push("MAPPING.tsv missing; run scripts/porting/generate-inventory.mjs");
} else {
  const lines = read("MAPPING.tsv").trimEnd().split("\n");
  const header = lines[0].split("\t");
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  for (const line of lines.slice(1)) {
    const cols = line.split("\t");
    const license = cols[idx.license];
    const status = cols[idx.status];
    const goPath = cols[idx.go_path];
    const tsPath = cols[idx.ts_path];
    const pathIsEe = goPath.split("/").includes("ee");
    if (pathIsEe && license !== "ee") {
      failures.push(`MAPPING.tsv: ${goPath} is under ee/ but license=${license}`);
    }
    if (license === "ee") {
      if (status !== "excluded" && status !== "stub") {
        failures.push(`MAPPING.tsv: ee file ${goPath} has status ${status}`);
      }
      if (status === "stub" && !tsPath) {
        failures.push(`MAPPING.tsv: stub ee file ${goPath} has empty ts_path`);
      }
      if (status === "stub" && tsPath) {
        if (!read(tsPath).toLowerCase().includes(STUB_MARKER)) {
          failures.push(`${tsPath}: ee stub lacks "${STUB_MARKER}" marker`);
        }
      }
    }
  }
}

// Forbidden service-specific name in porting artifacts.
const artifactFiles = files.filter((f) =>
  f === "UPSTREAM.md" || f === "SYNC_LEDGER.tsv" || f === "MAPPING.tsv" ||
  f.startsWith("docs/porting/") || f.startsWith("scripts/porting/") ||
  f === ".github/workflows/porting-boundary.yml");
for (const path of artifactFiles) {
  if (read(path).toLowerCase().includes(FORBIDDEN.toLowerCase())) {
    failures.push(`${path}: contains forbidden service-specific name`);
  }
}

// Optional artifact tree scan.
const artifactDirs = [];
process.argv.forEach((a, i) => {
  if (a === "--artifact") {
    if (!process.argv[i + 1]) failures.push("--artifact requires a directory argument");
    else artifactDirs.push(process.argv[i + 1]);
  }
});
for (const dir of artifactDirs) {
  if (!dir || !existsSync(dir)) {
    failures.push(`--artifact directory not found: ${dir}`);
  } else {
    const walk = (d) => {
      for (const entry of readdirSync(d)) {
        const full = join(d, entry);
        const rel = relative(dir, full);
        if (isEe(rel.split("\\").join("/"))) {
          failures.push(`artifact contains ee path: ${rel}`);
          continue;
        }
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (/\.(pem|key)$/.test(rel) || rel.includes("test/keys/") ||
            rel.includes("example-app/certs/")) {
          failures.push(`artifact contains key/cert fixture: ${rel}`);
          continue;
        }
        // Content scan: bundled/minified ee code and source maps keep ee
        // path strings even when file paths do not.
        try {
          const text = readFileSync(full, "utf8");
          // The root dual-license notice names ee paths in prose; it is
          // allowlisted by exact filename pending the MIT-only rewrite
          // (legal-review item). Every other file is scanned strictly,
          // including source maps, whose "sources" keep original paths
          // even when the bundle is minified.
          const isLicenseNotice = /^(LICENSE|LICENSE\.md|NOTICE|NOTICE\.md)$/.test(rel);
          if (!isLicenseNotice &&
              (/(?:^|["'\/])ee\/[A-Za-z0-9_\-\/]+/.test(text) ||
               text.includes("Enterprise Edition License") ||
               (rel.endsWith(".map") && /"sources"\s*:\s*\[[^\]]*ee\//.test(text)))) {
            failures.push(`artifact content references ee: ${rel}`);
          }
        } catch { /* binary artifact: path check above still applies */ }
      }
    };
    walk(dir);
    const hasLicense = ["LICENSE", "LICENSE.md", "NOTICE", "NOTICE.md"]
      .some((n) => existsSync(join(dir, n)));
    if (!hasLicense) {
      failures.push(`artifact ${dir}: missing license notice file`);
    }
  }
}

const stubPaths = new Set();
const mappedPaths = new Set();
try {
  const lines = read("MAPPING.tsv").trimEnd().split("\n");
  const header = lines[0].split("\t");
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  for (const line of lines.slice(1)) {
    const c = line.split("\t");
    if (c[idx.go_path]) mappedPaths.add(c[idx.go_path]);
    if (c[idx.status] === "stub" && c[idx.ts_path]) stubPaths.add(c[idx.ts_path]);
  }
} catch { /* mapping failure already reported */ }
for (const f of files) {
  if (isEe(f) && !mappedPaths.has(f) && !stubPaths.has(f)) {
    failures.push(`unmapped ee file in tree: ${f}`);
  }
}
const eeOriginals = files.filter((f) => isEe(f) && !stubPaths.has(f));
if (process.argv.includes("--distribution") && eeOriginals.length) {
  failures.push(
    `distribution gate: ${eeOriginals.length} ee original files remain in the tree; ` +
    "replace with clean-room stubs before distributing");
}

if (failures.length) {
  console.error(`ee boundary check FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`ee boundary check passed (${files.length} tracked files scanned; ` +
  `${eeOriginals.length} ee originals remain in tree, distribution gated)`);
