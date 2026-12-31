// Token-ledger row completeness check (docs/porting/token-ledger.md).
//
// Validates every docs/porting/ledger-*.tsv against the frozen row
// format: exact header, one value per field, enum fields in range,
// numeric fields numeric or the literal "unknown". "unknown" is a
// recorded measurement gap, never a blank: a row whose token fields
// are unknown must say why in notes, and such rows are excluded
// from checkpoint re-estimation (the checker reports the count).
// Pilot ledgers under docs/porting/pilot/ predate the format and
// are not checked.
//
// Usage: node scripts/porting/check-token-ledger.mjs

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ledgerDir = join(root, "docs", "porting");

export const HEADER = [
  "batch",
  "date",
  "role",
  "model",
  "files",
  "go_loc",
  "accepted_loc",
  "quota_before_pct",
  "quota_after_pct",
  "context_rulebook_tokens",
  "context_signatures_tokens",
  "context_source_tokens",
  "context_other_tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "reviewer_tokens",
  "wall_minutes",
  "first_judge",
  "rework_rounds",
  "outcome",
  "allocation",
  "notes",
];

const ROLES = new Set([
  "implement",
  "review",
  "fix",
  "integration",
  "coordination",
]);
const OUTCOMES = new Set(["accepted", "rework", "failed", "abandoned"]);
const FIRST_JUDGE = new Set(["pass", "fail", "unknown"]);
const NUMERIC = new Set([
  "go_loc",
  "accepted_loc",
  "quota_before_pct",
  "quota_after_pct",
  "context_rulebook_tokens",
  "context_signatures_tokens",
  "context_source_tokens",
  "context_other_tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "reviewer_tokens",
  "wall_minutes",
  "rework_rounds",
]);

const failures = [];
let rowsChecked = 0;
let incompleteRows = 0;

const files = readdirSync(ledgerDir)
  .filter((name) => /^ledger-.*\.tsv$/.test(name))
  .sort();
if (files.length === 0) {
  failures.push("no docs/porting/ledger-*.tsv found");
}

for (const file of files) {
  const text = readFileSync(join(ledgerDir, file), "utf8");
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) {
    failures.push(`${file}: empty ledger`);
    continue;
  }
  const header = lines[0].split("\t");
  if (header.join("\t") !== HEADER.join("\t")) {
    failures.push(
      `${file}: header differs from the frozen row format\n` +
        `  expected: ${HEADER.join("\t")}\n  actual:   ${header.join("\t")}`,
    );
    continue;
  }
  for (let i = 1; i < lines.length; i++) {
    const where = `${file}:${i + 1}`;
    const cells = lines[i].split("\t");
    if (cells.length !== HEADER.length) {
      failures.push(
        `${where}: ${cells.length} fields, expected ${HEADER.length}`,
      );
      continue;
    }
    const row = Object.fromEntries(HEADER.map((h, j) => [h, cells[j]]));
    rowsChecked++;
    for (const field of HEADER) {
      if (row[field] === "") failures.push(`${where}: ${field} is blank`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      failures.push(`${where}: date ${row.date} is not YYYY-MM-DD`);
    }
    if (!ROLES.has(row.role)) failures.push(`${where}: bad role ${row.role}`);
    if (!OUTCOMES.has(row.outcome)) {
      failures.push(`${where}: bad outcome ${row.outcome}`);
    }
    if (!FIRST_JUDGE.has(row.first_judge)) {
      failures.push(`${where}: bad first_judge ${row.first_judge}`);
    }
    for (const field of NUMERIC) {
      const value = row[field];
      if (value !== "unknown" && !/^\d+(\.\d+)?$/.test(value)) {
        failures.push(`${where}: ${field}=${value} is not numeric or unknown`);
      }
    }
    // Token accounting: split, or a total, or an explained unknown.
    const splitKnown =
      row.input_tokens !== "unknown" && row.output_tokens !== "unknown";
    const totalKnown = row.total_tokens !== "unknown";
    if (!splitKnown && !totalKnown) {
      incompleteRows++;
      if (!/unknown/.test(row.notes)) {
        failures.push(
          `${where}: token fields unknown without a reason in notes`,
        );
      }
    }
    if (
      splitKnown &&
      totalKnown &&
      Number(row.input_tokens) + Number(row.output_tokens) !==
        Number(row.total_tokens)
    ) {
      failures.push(`${where}: input+output does not equal total_tokens`);
    }
    if (row.role === "review" && row.reviewer_tokens === "") {
      failures.push(`${where}: review row without reviewer_tokens`);
    }
  }
}

if (failures.length > 0) {
  console.error("token ledger check FAILED:");
  for (const failure of failures) console.error("  " + failure);
  process.exit(1);
}
console.log(
  `token ledger OK: ${rowsChecked} rows in ${files.length} file(s), ` +
    `${incompleteRows} incomplete (unknown tokens, excluded from ` +
    `checkpoint re-estimation)`,
);
