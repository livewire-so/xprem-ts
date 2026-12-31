// DB contract check for the Go -> TypeScript port (stage 1 spike).
//
// The port keeps the upstream Postgres schema, migrations, and SQL text
// byte-identical; only the driver/connection layer changes. This script is
// the deterministic gate for that claim:
//
//   1. The COMPLETE recursive file sets of the migration directories
//      (Postgres + ClickHouse), the sqlc query directory, and the sqlc
//      generated-code directory in the working tree have the same paths
//      and SHA-256 content hashes as at the upstream pin commit. No
//      filename filter: goose accepts numeric prefixes of any length
//      (e.g. 123_extra.sql), the Postgres runner embeds migrations/*
//      and runs goose.WithAllowMissing(), so ANY added/removed/renamed
//      file in these directories can change what executes. Filtering by
//      a 14-digit timestamp pattern would let such a file slip through.
//   2. Migration/query support files (runners, sqlc.yaml) likewise.
//   3. Executed-SQL baseline: the query constants extracted from the
//      sqlc-generated Go code (pgdb/*.sql.go) — this, not the sqlc
//      source, is the SQL text actually sent to Postgres (sqlc.arg(...)
//      in the source becomes $n here, so source and executed text are
//      never byte-identical). Extracted constants are compared pin vs
//      tree per query name. Inline SQL string literals in MIT Go code
//      outside pgdb/ (advisory locks, seed inserts, ...) are inventoried
//      and likewise compared pin vs tree, so an added or edited inline
//      statement is a violation, not a silent gap.
//   4. Session-scoped Postgres features (advisory locks, LISTEN/NOTIFY,
//      SET LOCAL/SESSION, temp tables, SQL-level PREPARE, WITH HOLD
//      cursors, driver prepared-statement config) are inventoried across
//      MIT Go/SQL code, ee/ excluded at any depth. Findings are reported,
//      not failures: they are the input to docs/porting/spikes/
//      db-connection.md. Pass --strict-session to fail on any production
//      (non-test, non-generated) session-scoped finding.
//   5. CREATE TABLE / index / constraint inventory over the Postgres
//      migration SQL (comments stripped before counting; inline
//      REFERENCES counted as foreign keys), NO TRANSACTION migration
//      list, plus the sqlc query count.
//
// Any hash/path/SQL drift against the pin is a violation and exits
// non-zero. When the pin moves (upstream sync), pass the new pin:
// --pin <ref>.
//
// Usage: node scripts/porting/check-db-contract.mjs [--pin <ref>] [--json]
//        [--strict-session]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const pinArg = args.includes("--pin") ? args[args.indexOf("--pin") + 1] : "6c8db84";
const asJson = args.includes("--json");
const strictSession = args.includes("--strict-session");

const violations = [];

function git(argv, opts = {}) {
  return execFileSync("git", argv, { cwd: root, maxBuffer: 64 * 1024 * 1024, ...opts });
}
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
function isEe(path) {
  return path.split("/").includes("ee");
}

// --- resolve pin -----------------------------------------------------------
let pinFull;
try {
  pinFull = git(["rev-parse", "--verify", `${pinArg}^{commit}`], { encoding: "utf8" }).trim();
} catch {
  console.error(`check-db-contract: pin ref not found locally: ${pinArg}`);
  process.exit(2);
}

// --- 1+2. whole-directory hash comparison against the pin -------------------
const PG_MIG_DIR = "internal/database/postgres/migrations";
const CH_MIG_DIR = "internal/database/clickhouse/migrations";
const QUERY_DIR = "internal/database/postgres/queries";
const PGDB_DIR = "internal/database/postgres/pgdb";

// Support files that steer migrations/queries but live outside the
// directories compared whole above. Hash-checked, counted separately.
const SUPPORT_FILES = [
  "internal/database/postgres/migrations.go",
  "internal/database/clickhouse/migrations.go",
  "sqlc.yaml",
];

function pinFiles(dir) {
  const out = git(["ls-tree", "-r", "--name-only", pinFull, "--", dir], { encoding: "utf8" });
  return out.split("\n").filter(Boolean).sort();
}
function treeFiles(dir) {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const out = [];
  const rec = (rel) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const child = `${rel}/${name}`;
      if (statSync(join(root, child)).isDirectory()) rec(child);
      else out.push(child);
    }
  };
  rec(dir);
  return out.sort();
}
function pinHash(path) {
  return sha256(git(["show", `${pinFull}:${path}`]));
}
function treeHash(path) {
  return sha256(readFileSync(join(root, path)));
}
function pinText(path) {
  return git(["show", `${pinFull}:${path}`], { encoding: "utf8" });
}
function treeText(path) {
  return readFileSync(join(root, path), "utf8");
}

function compareSet(label, pinSet, treeSet) {
  const pinMap = new Map(pinSet.map((p) => [p, pinHash(p)]));
  const treeMap = new Map(treeSet.map((p) => [p, treeHash(p)]));
  let matched = 0;
  for (const [path, hash] of pinMap) {
    if (!treeMap.has(path)) violations.push(`${label}: missing vs pin: ${path}`);
    else if (treeMap.get(path) !== hash)
      violations.push(`${label}: content drift vs pin: ${path} (pin ${hash.slice(0, 12)} != tree ${treeMap.get(path).slice(0, 12)})`);
    else matched++;
  }
  for (const path of treeMap.keys()) {
    // Stage-5 TS ports/generators live beside the upstream files:
    // added .ts/.test.ts files are the port, not DB drift. Added
    // .sql/.go or any other file still fails the gate.
    if (!pinMap.has(path) && !path.endsWith(".ts"))
      violations.push(`${label}: added vs pin: ${path}`);
  }
  return { label, pinCount: pinMap.size, treeCount: treeMap.size, matched };
}

// Entire directories, recursively, no extension or filename filter: an
// added 123_extra.sql, a nested file, or a stray non-SQL file in any of
// these directories must fail the gate.
const sets = [
  compareSet("postgres-migrations-dir", pinFiles(PG_MIG_DIR), treeFiles(PG_MIG_DIR)),
  compareSet("clickhouse-migrations-dir", pinFiles(CH_MIG_DIR), treeFiles(CH_MIG_DIR)),
  compareSet("sql-queries-dir", pinFiles(QUERY_DIR), treeFiles(QUERY_DIR)),
  compareSet("sqlc-generated-dir", pinFiles(PGDB_DIR), treeFiles(PGDB_DIR)),
  compareSet("support-files",
    SUPPORT_FILES.filter((p) => { try { git(["cat-file", "-e", `${pinFull}:${p}`], { stdio: "pipe" }); return true; } catch { return false; } }),
    SUPPORT_FILES.filter((p) => existsSync(join(root, p)))),
];

// --- 3a. executed-SQL baseline: sqlc-generated query constants -------------
// The constants in pgdb/*.sql.go are the SQL text sent to Postgres. The
// sqlc source is NOT byte-identical to them (sqlc.arg(name) -> $n, name
// comments retained), so source and executed text get separate baselines:
// the source via the directory hash set above, the executed text here.
function extractGeneratedQueries(text) {
  const out = new Map();
  for (const m of text.matchAll(/^const\s+(\w+)\s*=\s*`([^`]*)`/gm))
    out.set(m[1], sha256(m[2]));
  return out;
}
function generatedQueries(files, read) {
  const all = new Map();
  for (const path of files.filter((p) => p.endsWith(".sql.go")))
    for (const [name, hash] of extractGeneratedQueries(read(path)))
      all.set(`${path}:${name}`, hash);
  return all;
}
const pinGen = generatedQueries(pinFiles(PGDB_DIR), pinText);
const treeGen = generatedQueries(treeFiles(PGDB_DIR), treeText);
let genMatched = 0;
for (const [key, hash] of pinGen) {
  if (!treeGen.has(key)) violations.push(`executed-sql: query constant missing vs pin: ${key}`);
  else if (treeGen.get(key) !== hash) violations.push(`executed-sql: query text drift vs pin: ${key}`);
  else genMatched++;
}
for (const key of treeGen.keys())
  if (!pinGen.has(key)) violations.push(`executed-sql: query constant added vs pin: ${key}`);
const executedSql = { pinCount: pinGen.size, treeCount: treeGen.size, matched: genMatched };

// --- 3b. inline SQL inventory in MIT Go code (outside pgdb/) ---------------
// String literals (raw or interpreted) whose content is a SQL statement.
// Compared pin vs tree as a per-file multiset of literal hashes, so added,
// removed, or edited inline SQL anywhere in MIT production Go is drift.
const SQL_LITERAL = /^\s*(SELECT|INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|WITH\s+\w|CREATE\s+(TABLE|INDEX|UNIQUE)|ALTER\s+TABLE|DROP\s+TABLE)\b/i;
function extractInlineSql(text) {
  const out = [];
  const literalRe = /`([^`]*)`|"((?:\\.|[^"\\])*)"/g;
  for (const m of text.matchAll(literalRe)) {
    let body = m[1] ?? m[2];
    if (m[2] !== undefined) {
      try { body = JSON.parse(`"${m[2]}"`); } catch { /* keep raw */ }
    }
    if (SQL_LITERAL.test(body) || /\bpg_(try_)?advisory_(xact_)?(un)?lock\b|\bpg_notify\b/.test(body))
      out.push({ hash: sha256(body), preview: body.trim().replace(/\s+/g, " ").slice(0, 100) });
  }
  return out;
}
const SCAN_ROOTS = ["internal", "cmd", "config", "test"];
function walk(dir, out) {
  const abs = join(root, dir);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs).sort()) {
    const rel = `${dir}/${name}`;
    if (isEe(rel)) continue; // never read ee content
    if (statSync(join(root, rel)).isDirectory()) walk(rel, out);
    else if (/\.(go|sql)$/.test(name)) out.push(rel);
  }
  return out;
}
const scanFiles = SCAN_ROOTS.flatMap((d) => walk(d, [])).sort();
const isProductionGo = (p) =>
  p.endsWith(".go") && !p.endsWith("_test.go") && !p.includes("/pgdb/") && !p.includes("/pgtest/");

const inlineSql = [];
for (const path of scanFiles.filter(isProductionGo))
  for (const lit of extractInlineSql(treeText(path)))
    inlineSql.push({ path, ...lit });

const pinGoFiles = SCAN_ROOTS.flatMap((d) => pinFiles(d))
  .filter((p) => !isEe(p) && isProductionGo(p)).sort();
const inlineByFile = (files, read) => {
  const map = new Map();
  for (const path of files) {
    const hashes = extractInlineSql(read(path)).map((l) => l.hash).sort();
    if (hashes.length) map.set(path, hashes.join(","));
  }
  return map;
};
const pinInline = inlineByFile(pinGoFiles, pinText);
const treeInline = inlineByFile(scanFiles.filter(isProductionGo), treeText);
for (const [path, hashes] of pinInline) {
  if (!treeInline.has(path)) violations.push(`inline-sql: statements missing vs pin: ${path}`);
  else if (treeInline.get(path) !== hashes) violations.push(`inline-sql: statements drift vs pin: ${path}`);
}
for (const path of treeInline.keys())
  if (!pinInline.has(path)) violations.push(`inline-sql: statements added vs pin: ${path}`);

// --- 4. session-scoped feature inventory (MIT only) -------------------------
const PATTERNS = [
  // [category, regex, sessionScoped]
  ["session-advisory-lock", /\bpg_(try_)?advisory_(un)?lock(_shared)?\s*\(/, true],
  ["xact-advisory-lock", /\bpg_(try_)?advisory_xact_lock(_shared)?\s*\(/, false],
  ["advisory-lock-helper", /\b(AcquireAdvisoryLock|TryAdvisoryLock)\s*\(/, true],
  ["listen-notify", /\b(LISTEN|NOTIFY)\b|\bpg_notify\s*\(/, true],
  ["set-local-session", /\bSET\s+(LOCAL|SESSION|ROLE)\b|\bset_config\s*\([^)]*,\s*(true|false)\s*\)/, true],
  ["set-search-path", /\bSET\s+search_path\b|\bsearch_path\s*=/i, true],
  ["temp-table", /\bCREATE\s+(GLOBAL\s+|LOCAL\s+)?(TEMP|TEMPORARY)\s+TABLE\b/i, true],
  ["sql-prepare", /\bPREPARE\s+\w+\s+AS\b|\bDEALLOCATE\b/i, true],
  ["driver-prepared-config", /QueryExecMode|statement_cache|description_cache|prepareThreshold|max_prepared_statements/, true],
  ["cursor-with-hold", /\bWITH\s+HOLD\b|\bDECLARE\s+\w+\s+CURSOR\b/i, true],
  ["pool-pin", /\.Acquire\s*\(|pgx\.ConnectConfig\s*\(|pgx\.Connect\s*\(/, true],
  ["tx-boundary", /\bWithTx\s*\(|\.Begin\s*\(|BeginTx\s*\(/, false],
  ["row-lock", /\bFOR\s+(UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)\b|\bSKIP\s+LOCKED\b/, false],
  ["job-queue-client", /river\.NewClient\s*\(|rivermigrate\.New\s*\(/, true],
];

const findings = [];
for (const path of scanFiles) {
  const kind = path.endsWith("_test.go") || path.includes("/pgtest/") ? "test"
    : path.includes("/pgdb/") ? "generated" : "production";
  const lines = readFileSync(join(root, path), "utf8").split("\n");
  lines.forEach((line, i) => {
    const isComment = /^\s*(--|\/\/)/.test(line);
    for (const [category, re, sessionScoped] of PATTERNS) {
      if (isComment && (category === "row-lock" || category === "set-local-session")) continue;
      if (re.test(line)) {
        findings.push({ category, sessionScoped, kind, path, line: i + 1, text: line.trim().slice(0, 160) });
      }
    }
  });
}
findings.sort((a, b) =>
  a.category.localeCompare(b.category) || a.path.localeCompare(b.path) || a.line - b.line);

if (strictSession) {
  for (const f of findings.filter((f) => f.sessionScoped && f.kind === "production"))
    violations.push(`session-scoped (${f.category}): ${f.path}:${f.line}`);
}

// --- 5. schema inventory over Postgres migration SQL ------------------------
// Strip SQL comments (-- line and /* block */) outside string literals and
// dollar-quoted bodies before counting: commented-out DDL is not DDL.
function stripSqlComments(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i];
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
    } else if (sql[i] === "$" && /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.test(sql.slice(i))) {
      const tag = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)[0];
      const end = sql.indexOf(tag, i + tag.length);
      const stop = end === -1 ? sql.length : end + tag.length;
      out += sql.slice(i, stop);
      i = stop;
    } else {
      out += sql[i];
      i++;
    }
  }
  return out;
}

const pgMigSql = treeFiles(PG_MIG_DIR).filter((p) => p.endsWith(".sql"));
const inventory = {
  tablesCreated: [], tablesDropped: [], indexes: 0, uniqueIndexes: 0,
  addConstraints: 0, primaryKeys: 0, foreignKeys: 0, inlineReferences: 0,
  uniqueConstraints: 0, checks: 0,
};
const noTransaction = [];
for (const path of pgMigSql) {
  const raw = readFileSync(join(root, path), "utf8");
  // Strip goose Down sections: inventory describes the Up direction only.
  const up = raw.split(/--\s*\+goose\s+Down/i)[0];
  if (/--\s*\+goose\s+NO\s+TRANSACTION/i.test(up)) noTransaction.push(path);
  const text = stripSqlComments(up);
  for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?/gi))
    inventory.tablesCreated.push(m[1]);
  for (const m of text.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/gi))
    inventory.tablesDropped.push(m[1]);
  inventory.indexes += [...text.matchAll(/CREATE\s+(UNIQUE\s+)?INDEX\b/gi)].length;
  inventory.uniqueIndexes += [...text.matchAll(/CREATE\s+UNIQUE\s+INDEX\b/gi)].length;
  inventory.addConstraints += [...text.matchAll(/ADD\s+CONSTRAINT\b/gi)].length;
  inventory.primaryKeys += [...text.matchAll(/\bPRIMARY\s+KEY\b/gi)].length;
  // Every foreign key carries exactly one REFERENCES; a table-level
  // FOREIGN KEY (...) REFERENCES ... and a column-inline
  // `col uuid REFERENCES t(id)` both count once via REFERENCES.
  const references = [...text.matchAll(/\bREFERENCES\b/gi)].length;
  const foreignKeyClauses = [...text.matchAll(/\bFOREIGN\s+KEY\b/gi)].length;
  inventory.foreignKeys += references;
  inventory.inlineReferences += references - foreignKeyClauses;
  inventory.uniqueConstraints += [...text.matchAll(/\bUNIQUE\s*\(/gi)].length;
  inventory.checks += [...text.matchAll(/\bCHECK\s*\(/gi)].length;
}
inventory.tablesCreated.sort();
inventory.tablesDropped.sort();
noTransaction.sort();

let sqlcQueries = 0;
for (const path of treeFiles(QUERY_DIR).filter((p) => p.endsWith(".sql")))
  sqlcQueries += [...readFileSync(join(root, path), "utf8").matchAll(/^--\s*name:/gm)].length;

// --- report -----------------------------------------------------------------
const byCategory = {};
for (const f of findings) {
  byCategory[f.category] ??= { production: 0, test: 0, generated: 0 };
  byCategory[f.category][f.kind]++;
}
const sessionProduction = findings.filter((f) => f.sessionScoped && f.kind === "production");

if (asJson) {
  console.log(JSON.stringify({
    pin: pinFull, sets, executedSql, inlineSql, noTransaction,
    scanFiles: scanFiles.length, byCategory,
    findings, inventory, sqlcQueries, violations,
  }, null, 2));
} else {
  console.log(`DB contract check vs pin ${pinFull.slice(0, 12)}`);
  for (const s of sets)
    console.log(`  ${s.label}: pin=${s.pinCount} tree=${s.treeCount} hash-matched=${s.matched}`);
  console.log(`  executed SQL (sqlc-generated constants): pin=${executedSql.pinCount} tree=${executedSql.treeCount} hash-matched=${executedSql.matched}`);
  console.log(`  inline SQL literals (MIT production Go, outside pgdb/): ${inlineSql.length}`);
  for (const lit of inlineSql)
    console.log(`    ${lit.path}: ${lit.preview}`);
  console.log(`  sqlc queries: ${sqlcQueries}`);
  console.log(`  schema (postgres migrations, Up only, comments stripped): tables created=${inventory.tablesCreated.length} (unique ${new Set(inventory.tablesCreated).size})` +
    ` dropped=${inventory.tablesDropped.length} indexes=${inventory.indexes}` +
    ` (unique ${inventory.uniqueIndexes}) add-constraint=${inventory.addConstraints}` +
    ` primary-key=${inventory.primaryKeys} foreign-key=${inventory.foreignKeys}` +
    ` (inline references=${inventory.inlineReferences})` +
    ` unique()=${inventory.uniqueConstraints} check()=${inventory.checks}`);
  console.log(`  tables: ${inventory.tablesCreated.join(", ")}`);
  console.log(`  NO TRANSACTION migrations: ${noTransaction.length}`);
  for (const path of noTransaction) console.log(`    ${path}`);
  console.log(`session-scoped inventory: scanned ${scanFiles.length} MIT .go/.sql files (ee/ excluded)`);
  for (const [category, counts] of Object.entries(byCategory).sort())
    console.log(`  ${category}: production=${counts.production} test=${counts.test} generated=${counts.generated}`);
  console.log(`  production session-scoped sites: ${sessionProduction.length}`);
  for (const f of findings.filter((f) => f.kind === "production"))
    console.log(`    [${f.category}] ${f.path}:${f.line}: ${f.text}`);
}

if (violations.length) {
  console.error(`DB contract check FAILED (${violations.length}):`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
if (!asJson) console.log("DB contract check passed (no drift vs pin)");
