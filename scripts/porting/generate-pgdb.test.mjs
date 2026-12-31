// Judge tests for the pgdb generator: --check drift detection,
// executed-SQL byte identity against the sqlc Go constants, and
// the query inventory matching queries/*.sql exactly.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertUniqueNames,
  camelName,
  parseArgs,
} from "./generate-pgdb.mjs";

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

test("unknown arguments are rejected, never a silent regeneration", () => {
  assert.deepEqual(parseArgs([]), { check: false });
  assert.deepEqual(parseArgs(["--check"]), { check: true });
  assert.throws(() => parseArgs(["--chek"]), /unknown argument/);
  assert.throws(() => parseArgs(["--check", "--force"]), /unknown argument/);
  const before = readFileSync(join(pgdbDir, "queries.sql.ts"), "utf8");
  const result = spawnSync(
    process.execPath,
    ["scripts/porting/generate-pgdb.mjs", "--chek"],
    { cwd: root, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown argument/);
  assert.equal(readFileSync(join(pgdbDir, "queries.sql.ts"), "utf8"), before);
});

test("generated headers carry the queries source body hash", () => {
  // A query-body edit that skips sqlc changes this hash, so the
  // regenerated header differs and --check fails on body drift,
  // not only on name/kind inventory drift.
  for (const [sqlFile, tsFile] of [
    ["queries.sql", "queries.sql.ts"],
    ["serving_updates.sql", "serving_updates.sql.ts"],
  ]) {
    const bytes = readFileSync(
      join(root, "internal/database/postgres/queries", sqlFile),
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    const generated = readFileSync(join(pgdbDir, tsFile), "utf8");
    assert.ok(
      generated.includes(`// sha256:${hash}`),
      `${tsFile} header lacks the ${sqlFile} body hash`,
    );
  }
});

test("camelName collisions are detected", () => {
  // OAuth/Oauth and ID/Id spellings collapse to one TS name.
  assert.equal(camelName("GetOAuthClient"), camelName("GetOauthClient"));
  assert.throws(
    () =>
      assertUniqueNames(
        [
          [camelName("GetOAuthClient"), "GetOAuthClient"],
          [camelName("GetOauthClient"), "GetOauthClient"],
        ],
        "Queries class",
      ),
    /name collision in Queries class: GetOAuthClient and GetOauthClient both emit getOauthClient/,
  );
  assertUniqueNames(
    [
      ["getApp", "GetApp"],
      ["getApps", "GetApps"],
    ],
    "Queries class",
  );
});
