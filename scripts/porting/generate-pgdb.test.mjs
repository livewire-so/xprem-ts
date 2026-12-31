// Judge tests for the pgdb generator: --check drift detection,
// executed-SQL byte identity against the sqlc Go constants, and
// the query inventory matching queries/*.sql exactly.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pgdbDir = join(root, "internal/database/postgres/pgdb");

test("generated layer matches regeneration (--check)", () => {
  const out = execFileSync(
    process.execPath,
    ["scripts/porting/generate-pgdb.mjs", "--check"],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(out, /up to date/);
});

function goConstants(file) {
  const source = readFileSync(join(pgdbDir, file), "utf8");
  const consts = new Map();
  for (const match of source.matchAll(
    /const (\w+) = `-- name: (\w+) :(\w+)\n([\s\S]*?)`/g,
  )) {
    consts.set(match[2], `-- name: ${match[2]} :${match[3]}\n${match[4]}`);
  }
  return consts;
}

async function tsConstants(file) {
  const module = await import(join(pgdbDir, file));
  const consts = new Map();
  for (const [name, value] of Object.entries(module)) {
    if (name.endsWith("Sql") && typeof value === "string") {
      const header = /^-- name: (\w+) :(\w+)\n/.exec(value);
      assert.ok(header, `${name} lacks the sqlc name header`);
      consts.set(header[1], value);
    }
  }
  return consts;
}

test("executed SQL is byte-identical to the sqlc Go constants", async () => {
  for (const [goFile, tsFile] of [
    ["queries.sql.go", "queries.sql.ts"],
    ["serving_updates.sql.go", "serving_updates.sql.ts"],
  ]) {
    const go = goConstants(goFile);
    const ts = await tsConstants(tsFile);
    assert.equal(ts.size, go.size, tsFile);
    for (const [name, sql] of go) {
      assert.equal(ts.get(name), sql, `${tsFile} ${name}`);
    }
  }
});

test("query inventory matches queries/*.sql", async () => {
  let total = 0;
  for (const sqlFile of ["queries.sql", "serving_updates.sql"]) {
    const source = readFileSync(
      join(root, "internal/database/postgres/queries", sqlFile),
      "utf8",
    );
    total += [...source.matchAll(/^-- name: /gm)].length;
  }
  const queries = await tsConstants("queries.sql.ts");
  const serving = await tsConstants("serving_updates.sql.ts");
  assert.equal(queries.size + serving.size, total);
  assert.equal(total, 176);
});
