// Postgres-backed contract verification (stage-1 gate 3).
//
// Proves, against a real Postgres, that the upstream schema/migrations
// (unchanged; see check-db-contract.mjs for the hash gate) apply,
// replay, upgrade, and behave under the transaction/lock/type
// semantics the port depends on. Migrations are applied by the Go
// harness in ./migrate, which runs goose exactly as production does
// (advisory lock, WithAllowMissing, NO TRANSACTION honored by goose,
// migrations.SetEngine with a real engine + env-configured bucket, so
// engine-reading Go migrations actually perform their work).
// Everything else goes through node-postgres (`pg`), the reference
// Node driver, so type round-trips measure real driver behavior.
//
// Usage:
//   CONTRACT_ADMIN_URL=postgres://postgres@host:5432/postgres \
//   POOLER_URL=postgres://postgres@host:16432/placeholder \
//   node scripts/porting/postgres-contract/run.mjs [--update-snapshot]
//
// Ownership (review finding 18, re-review blocker): CONTRACT_ADMIN_URL
// is required -- there is no default admin URL, so a bare invocation
// cannot touch any database. Both URLs are validated before anything
// connects: query parameters that could redirect a connection
// (dbname/database/host/port/user/password, runtime GUC settings
// such as search_path/options/role, duplicates) are rejected,
// because pgx applies query settings after the URL path and
// rewriting the pathname alone does not pin the target database.
// The harness creates uniquely named databases
// (xprem_contract_<runid>_{a..e}, runid random per run or
// CONTRACT_RUN_ID) with plain CREATE DATABASE: if a name already
// exists the run fails and that database is left untouched. Each
// created database is recorded with its OID, owner, and a random
// ownership comment; every connection to it (harness clients, pool
// checkouts, pooler clients, and the Go migrator itself) verifies
// current_database() + OID against that record before writing, and
// cleanup revalidates OID/owner/comment before dropping -- a
// database replaced under an owned name is refused, never dropped
// (set CONTRACT_KEEP_DBS=1 to keep owned databases for debugging).
// POOLER_URL's database name is rewritten to this run's database a;
// the pooler must route arbitrary database names (start-pgbouncer.sh
// uses a wildcard entry) and run in transaction mode with
// max_prepared_statements > 0, both verified via SHOW CONFIG.
// Without POOLER_URL the pooler checks FAIL. CONTRACT_ALLOW_NO_POOLER=1
// lets the rest of the harness run but the evidence is incomplete
// and the exit code is 3, never green (finding 29). GO_BIN overrides
// `go`. CONTRACT_DEADLINE_MS bounds the whole run (default 10 min);
// every migrator invocation and blocking wait has its own deadline.
//
// Catalog definitions are stored verbatim (finding 16): no SQL
// normalization tokenizer. Pure helpers and their mutation controls
// live in lib.mjs / selftest.mjs.
//
// Exit code: 0 all checks passed with complete evidence, 1 any FAIL,
// 2 harness error, 3 evidence incomplete (pooler opt-out).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  catalogDefinition,
  exitCodeFor,
  identifyRaceSessions,
  loserTerminationOk,
  ownershipMatches,
  raceOutcomeOk,
  urlDatabaseName,
  urlForDatabase,
  validateConnectionUrl,
} from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const snapshotPath = join(here, "catalog-snapshot.json");
const updateSnapshot = process.argv.includes("--update-snapshot");

const adminUrl = process.env.CONTRACT_ADMIN_URL ?? null;
if (!adminUrl) {
  console.error(
    "CONTRACT_ADMIN_URL is required (no default: refusing to guess an " +
      "admin connection and risk touching databases this run does not own)",
  );
  process.exit(2);
}
const poolerUrlRaw = process.env.POOLER_URL ?? null;
const goBin = process.env.GO_BIN ?? "go";
// Reject redirecting URL parameters before building or connecting to
// anything (finding 18): a dbname/database/host/GUC override must
// fail here, not silently retarget migrations or seed writes.
let adminDbName;
try {
  adminDbName = urlDatabaseName(adminUrl, "CONTRACT_ADMIN_URL");
  if (poolerUrlRaw) validateConnectionUrl(poolerUrlRaw, "POOLER_URL");
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const runId = process.env.CONTRACT_RUN_ID ?? randomBytes(4).toString("hex");
if (!/^[a-z0-9]{4,16}$/.test(runId)) {
  console.error(`CONTRACT_RUN_ID must match [a-z0-9]{4,16}, got ${runId}`);
  process.exit(2);
}
const DB = {
  a: `xprem_contract_${runId}_a`,
  b: `xprem_contract_${runId}_b`,
  c: `xprem_contract_${runId}_c`,
  d: `xprem_contract_${runId}_d`,
  e: `xprem_contract_${runId}_e`,
};
// name -> { name, oid, owner, comment } recorded at creation.
const ownedDbs = new Map();

const deadlineMs = Number(process.env.CONTRACT_DEADLINE_MS ?? 600_000);
const watchdog = setTimeout(() => {
  console.error(`FAIL harness deadline ${deadlineMs}ms exceeded; aborting`);
  process.exit(2);
}, deadlineMs);
watchdog.unref?.();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, status: ok ? "PASS" : "FAIL" });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
  return ok;
}
function skip(name, why) {
  results.push({ name, status: "SKIP" });
  console.log(`SKIP ${name} -- ${why}`);
}
function observe(name, detail) {
  console.log(`OBSERVE ${name} -- ${detail}`);
}

function pgClient(opts) {
  const c = new pg.Client(opts);
  c.on("error", (err) => console.log(`     (client error: ${err.message})`));
  return c;
}
function dbUrl(name, applicationName = "contract-harness") {
  return urlForDatabase(adminUrl, name, applicationName, "CONTRACT_ADMIN_URL");
}

// Exclusive creation: plain CREATE DATABASE. A pre-existing database
// with our (unique) name is never terminated, dropped, or reused.
// Immediately after creation the database's OID/owner are recorded
// and a random ownership comment is stamped; cleanup requires all
// three to still match (finding 18).
async function createOwnedDb(admin, name) {
  await admin.query(`CREATE DATABASE "${name}"`);
  const { rows } = await admin.query(
    "SELECT oid, datdba AS owner FROM pg_database WHERE datname = $1",
    [name],
  );
  if (rows.length !== 1) throw new Error(`created database ${name} not found in pg_database`);
  const comment = `xprem-contract:${runId}:${randomBytes(8).toString("hex")}`;
  const record = { name, oid: rows[0].oid, owner: rows[0].owner, comment };
  ownedDbs.set(name, record);
  // COMMENT takes no bind parameter; the comment is harness-generated
  // from [a-z0-9:-] only, asserted here before inlining.
  if (!/^[a-z0-9:-]+$/.test(comment)) throw new Error(`unsafe ownership comment ${comment}`);
  await admin.query(`COMMENT ON DATABASE "${name}" IS '${comment}'`);
  const current = await currentOwnership(admin, name);
  if (!ownershipMatches(record, current)) {
    throw new Error(`ownership stamp on ${name} did not verify: ${JSON.stringify(current)}`);
  }
}
async function currentOwnership(admin, name) {
  const { rows } = await admin.query(
    `SELECT d.datname AS name, d.oid, d.datdba AS owner,
            shobj_description(d.oid, 'pg_database') AS comment
     FROM pg_database d WHERE d.datname = $1`,
    [name],
  );
  return rows[0] ?? null;
}
// Returns the number of databases whose cleanup was refused/failed.
// A replaced database (OID/comment mismatch) is left untouched and
// reported; DROP ... WITH (FORCE) avoids a terminate-then-drop
// window in which the name could change hands.
async function dropOwnedDbs(admin) {
  if (process.env.CONTRACT_KEEP_DBS === "1") {
    console.log(`keeping owned databases: ${[...ownedDbs.keys()].join(", ")}`);
    return 0;
  }
  let failures = 0;
  for (const record of ownedDbs.values()) {
    const current = await currentOwnership(admin, record.name);
    if (!ownershipMatches(record, current)) {
      failures++;
      console.error(
        `cleanup REFUSED for ${record.name}: ownership revalidation failed ` +
          `(recorded oid=${record.oid} owner=${record.owner} comment=${record.comment}; ` +
          `current ${JSON.stringify(current)}); database left untouched`,
      );
      continue;
    }
    await admin.query(`DROP DATABASE "${record.name}" WITH (FORCE)`);
  }
  return failures;
}

// Verify a connected client is actually on the owned database it is
// about to write to (name + OID), not merely on a URL that named it.
async function verifyClientIdentity(client, name) {
  const record = ownedDbs.get(name);
  if (!record) throw new Error(`no ownership record for ${name}`);
  const { rows } = await client.query(
    `SELECT current_database() AS db,
            (SELECT oid FROM pg_database WHERE datname = current_database()) AS oid`,
  );
  if (rows[0].db !== name || String(rows[0].oid) !== String(record.oid)) {
    throw new Error(
      `connection identity mismatch: connected to ${rows[0].db} (oid ${rows[0].oid}), ` +
        `expected owned database ${name} (oid ${record.oid}); refusing to write`,
    );
  }
}
async function connectOwned(name, opts = {}) {
  const client = pgClient({ connectionString: dbUrl(name), ...opts });
  await client.connect();
  await verifyClientIdentity(client, name);
  return client;
}

// Local bucket the backfill migration reads (production wiring:
// STORAGE_MODE=local + LOCAL_BUCKET_BASE_PATH, as in the upstream
// backfill test). One temp root for the whole run.
const bucketRoot = mkdtempSync(join(tmpdir(), "pg-contract-bucket-"));

let migrateBin = null;
async function buildMigrate() {
  migrateBin = join(mkdtempSync(join(tmpdir(), "pg-contract-")), "migrate");
  const code = await new Promise((resolve) => {
    const child = spawn(
      goBin,
      ["build", "-o", migrateBin, "./scripts/porting/postgres-contract/migrate"],
      { cwd: repoRoot, env: process.env, stdio: "inherit" },
    );
    child.on("close", resolve);
  });
  if (code !== 0) throw new Error(`go build migrate failed (${code})`);
}

// Returns { promise, kill }. The promise always resolves (never
// rejects) with { code, out, timedOut }; a migrator that exceeds its
// deadline is SIGKILLed so the harness cannot hang (finding 29).
function startMigrate(database, { to = 0, timeoutMs = 180_000, label = database } = {}) {
  const args = [];
  if (to > 0) args.push("-to", String(to));
  // application_name attributes every session of this migrator
  // process in pg_stat_activity (finding 13); the EXPECTED_* values
  // make the migrator verify its connected database identity before
  // the lock or any migration writes (finding 18).
  const applicationName = `contract-migrator-${label}`;
  const record = ownedDbs.get(database);
  if (!record) throw new Error(`migrator target ${database} has no ownership record`);
  const child = spawn(migrateBin, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl(database, applicationName),
      EXPECTED_DATABASE: database,
      EXPECTED_DATABASE_OID: String(record.oid),
      EXPECTED_APPLICATION_NAME: applicationName,
      ADMIN_EMAIL: "admin@example.com",
      ADMIN_PASSWORD: "Contract-Test-123!",
      EXPO_APP_ID: "",
      STORAGE_MODE: "local",
      LOCAL_BUCKET_BASE_PATH: bucketRoot,
    },
  });
  let out = "";
  let timedOut = false;
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const promise = new Promise((resolve) => {
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, timedOut });
    });
  });
  return { promise, kill: () => child.kill("SIGKILL") };
}
const runMigrate = (database, opts) => startMigrate(database, opts).promise;

// Expected migration set from the tree itself (dated .sql/.go files).
const migrationFiles = readdirSync(
  join(repoRoot, "internal/database/postgres/migrations"),
)
  .filter((f) => /^\d+_.+\.(sql|go)$/.test(f))
  .sort();
const expectedVersions = migrationFiles.map((f) => Number(f.split("_")[0]));
const UPGRADE_FROM = 20260724120000; // publish_group; users+seed exist by then
const BACKFILL_VERSION = 20260913120000;
const PRE_BACKFILL = 20260903120000; // asset_mapping column exists, backfill pending
const OUT_OF_ORDER_VERSION = 20261003120000; // device_identity.channel_name (independent ADD COLUMN)
const PRE_OUT_OF_ORDER = 20260926100000;

async function gooseRows(client) {
  const { rows } = await client.query(
    "SELECT version_id, is_applied FROM goose_db_version WHERE version_id > 0 ORDER BY version_id, id",
  );
  return rows.map((r) => ({ version: Number(r.version_id), applied: r.is_applied }));
}
// Exact applied-set assertion: no duplicates, no unapplied rows, set
// equality with the expected list (finding 13: a bare count accepted
// 52 duplicate unapplied records).
async function checkExactVersions(name, client, expected) {
  const rows = await gooseRows(client);
  const versions = rows.map((r) => r.version);
  const ok =
    rows.every((r) => r.applied) &&
    versions.length === expected.length &&
    versions.every((v, i) => v === expected[i]);
  return check(
    name,
    ok,
    ok
      ? `${versions.length} versions, max=${versions.at(-1)}`
      : `got [${versions.join(",")}] applied=[${rows.map((r) => r.applied).join(",")}], want [${expected.join(",")}]`,
  );
}
const versionsUpTo = (v) => expectedVersions.filter((x) => x <= v);

// Catalog definitions are preserved verbatim (finding 16). The old
// normalization tokenizer rewrote escaped literals and hung on '$'
// in identifiers; pg_get_*def output is deterministic given the
// server version and search_path, which catalogSnapshot pins.

async function catalogSnapshot(client) {
  // Pin search_path so ruleutils qualification in pg_get_*def output
  // is deterministic; definitions themselves are stored verbatim.
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL search_path = public");
    return await catalogSnapshotPinned(client);
  } finally {
    await client.query("COMMIT").catch(() => client.query("ROLLBACK").catch(() => {}));
  }
}
async function catalogSnapshotPinned(client) {
  const q = async (sql) => (await client.query(sql)).rows;
  const columns = await q(`
    SELECT c.relname AS table_name, a.attname AS column_name,
           format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE c.relkind IN ('r','p') AND c.relname NOT LIKE 'contract\\_%'
    ORDER BY 1, a.attnum`);
  const constraints = await q(`
    SELECT c.relname AS table_name, con.conname AS name, con.contype AS type,
           pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relname NOT LIKE 'contract\\_%'
    ORDER BY 1, 2`);
  // Index validity/readiness included: an invalid CREATE INDEX
  // CONCURRENTLY leftover must not pass as a healthy index.
  const indexes = await q(`
    SELECT t.relname AS table_name, i.relname AS name,
           pg_get_indexdef(i.oid) AS definition,
           am.amname AS method,
           ix.indisunique AS is_unique, ix.indisprimary AS is_primary,
           ix.indisvalid AS is_valid, ix.indisready AS is_ready
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = 'public'
    JOIN pg_am am ON am.oid = i.relam
    WHERE t.relname NOT LIKE 'contract\\_%'
    ORDER BY 1, 2`);
  const triggers = await q(`
    SELECT c.relname AS table_name, tg.tgname AS name,
           tg.tgenabled AS enabled,
           pg_get_triggerdef(tg.oid) AS definition
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE NOT tg.tgisinternal AND c.relname NOT LIKE 'contract\\_%'
    ORDER BY 1, 2`);
  const functions = await q(`
    SELECT p.proname AS name,
           pg_get_function_identity_arguments(p.oid) AS args,
           pg_get_function_result(p.oid) AS result,
           l.lanname AS language, p.provolatile AS volatility,
           pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
    JOIN pg_language l ON l.oid = p.prolang
    WHERE p.prokind IN ('f','p')
    ORDER BY 1, 2`);
  const sequences = await q(`
    SELECT sequencename AS name, data_type, start_value, min_value,
           max_value, increment_by, cycle, cache_size
    FROM pg_sequences WHERE schemaname = 'public'
    ORDER BY 1`);
  const enums = await q(`
    SELECT t.typname AS name,
           array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace AND n.nspname = 'public'
    JOIN pg_enum e ON e.enumtypid = t.oid
    GROUP BY 1 ORDER BY 1`);
  const views = await q(`
    SELECT c.relname AS name, c.relkind AS kind,
           pg_get_viewdef(c.oid) AS definition
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relkind IN ('v','m')
    ORDER BY 1`);
  return {
    columns: columns.map((r) => ({ ...r, default_expr: catalogDefinition(r.default_expr) })),
    constraints: constraints.map((r) => ({ ...r, definition: catalogDefinition(r.definition) })),
    indexes: indexes.map((r) => ({ ...r, definition: catalogDefinition(r.definition) })),
    triggers: triggers.map((r) => ({ ...r, definition: catalogDefinition(r.definition) })),
    functions: functions.map((r) => ({ ...r, definition: catalogDefinition(r.definition) })),
    sequences: sequences.map((r) => ({
      ...r,
      start_value: String(r.start_value), min_value: String(r.min_value),
      max_value: String(r.max_value), increment_by: String(r.increment_by),
      cache_size: String(r.cache_size),
    })),
    enums,
    views: views.map((r) => ({ ...r, definition: catalogDefinition(r.definition) })),
  };
}

const stable = (v) => JSON.stringify(v, null, 1);
// Key-order-insensitive canonical form for JSONB values.
const canonical = (v) =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
      : JSON.stringify(v);
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function columnExists(client, table, column) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return rows.length === 1;
}
async function tableExists(client, table) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return rows.length === 1;
}

async function main() {
  await buildMigrate();
  const admin = pgClient({ connectionString: adminUrl });
  await admin.connect();
  let cleanupFailures = 0;
  try {
    const { rows: adminId } = await admin.query(
      "SELECT current_database() AS db",
    );
    if (adminId[0].db !== adminDbName) {
      throw new Error(
        `admin connection identity mismatch: connected to ${adminId[0].db}, ` +
          `CONTRACT_ADMIN_URL names ${adminDbName}; refusing to create databases`,
      );
    }
    const { rows: ver } = await admin.query("SHOW server_version");
    console.log(
      `Postgres ${ver[0].server_version}; ${expectedVersions.length} migrations in tree; run ${runId}`,
    );
    for (const name of Object.values(DB)) await createOwnedDb(admin, name);

    // 0. Catalog definitions verbatim (finding 16), including the
    // re-review inputs that collided / hung the old tokenizer.
    {
      const eString = "SELECT E'it\\'s  public.a'";
      const eStringOther = "SELECT E'it\\'s a'";
      const dollarIdent = "SELECT test$1";
      check(
        "catalog definitions preserved verbatim (E-string escape, $ identifier; no collision, no hang)",
        catalogDefinition(eString) === eString &&
          catalogDefinition(eStringOther) === eStringOther &&
          catalogDefinition(eString) !== catalogDefinition(eStringOther) &&
          catalogDefinition(dollarIdent) === dollarIdent,
      );
    }

    // 1. Fresh apply + replay (idempotent no-op).
    let r = await runMigrate(DB.a);
    check("fresh apply exits 0", r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    const a = await connectOwned(DB.a);
    await checkExactVersions("all migrations recorded applied (exact set)", a, expectedVersions);
    const catalogA1 = await catalogSnapshot(a);
    const tables = new Set(catalogA1.columns.map((c) => c.table_name));
    console.log(
      `     catalog: ${tables.size} tables, ${catalogA1.columns.length} columns, ` +
        `${catalogA1.constraints.length} constraints, ${catalogA1.indexes.length} indexes, ` +
        `${catalogA1.triggers.length} triggers, ${catalogA1.functions.length} functions, ` +
        `${catalogA1.sequences.length} sequences, ${catalogA1.enums.length} enums, ${catalogA1.views.length} views`,
    );
    check(
      "all indexes valid+ready; server_instance immutability triggers present",
      catalogA1.indexes.every((i) => i.is_valid && i.is_ready) &&
        catalogA1.triggers.some((t) => t.name === "trg_server_instance_immutable") &&
        catalogA1.triggers.some((t) => t.name === "trg_server_instance_no_truncate"),
      `invalid=${catalogA1.indexes.filter((i) => !i.is_valid).map((i) => i.name).join(",") || "none"} triggers=${catalogA1.triggers.map((t) => t.name).join(",")}`,
    );
    r = await runMigrate(DB.a);
    const catalogA2 = await catalogSnapshot(a);
    check(
      "replay is a no-op (catalog unchanged)",
      r.code === 0 && stable(catalogA2) === stable(catalogA1),
    );
    await checkExactVersions("replay keeps exact applied set", a, expectedVersions);

    // 2. Catalog snapshot vs committed baseline.
    if (updateSnapshot) {
      writeFileSync(snapshotPath, stable(catalogA1) + "\n");
      check("catalog snapshot written (--update-snapshot)", true);
    } else if (!existsSync(snapshotPath)) {
      check("catalog snapshot baseline exists", false, "run with --update-snapshot once");
    } else {
      const baseline = readFileSync(snapshotPath, "utf8").trim();
      const same = baseline === stable(catalogA1);
      check("catalog matches committed snapshot", same);
      if (!same) {
        const baseLines = baseline.split("\n");
        const curLines = stable(catalogA1).split("\n");
        let shown = 0;
        for (let i = 0; i < Math.max(baseLines.length, curLines.length) && shown < 20; i++) {
          if (baseLines[i] !== curLines[i]) {
            console.log(`     snapshot: ${baseLines[i] ?? "<none>"}\n     actual:   ${curLines[i] ?? "<none>"}`);
            shown++;
          }
        }
      }
    }

    // 3. Seeded upgrade: old schema + rows, then migrate to latest.
    // Intermediate version AND schema are asserted, so a migrator
    // that ignores -to fails here, before seeding (finding 14).
    r = await runMigrate(DB.b, { to: UPGRADE_FROM });
    check(`apply up to ${UPGRADE_FROM}`, r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    const b = await connectOwned(DB.b);
    await checkExactVersions(
      `intermediate applied set is exactly versions <= ${UPGRADE_FROM}`,
      b, versionsUpTo(UPGRADE_FROM),
    );
    check(
      "intermediate schema: publish_group present, later objects absent",
      (await columnExists(b, "updates", "publish_group")) &&
        !(await columnExists(b, "updates", "asset_mapping")) &&
        !(await tableExists(b, "server_instance")) &&
        !(await columnExists(b, "device_identity", "channel_name")),
    );
    const appId = "11111111-1111-4111-8111-111111111111";
    await b.query("INSERT INTO apps (id, name) VALUES ($1, 'seed-app-distinctive')", [appId]);
    const { rows: branchRows } = await b.query(
      "INSERT INTO branches (app_id, name) VALUES ($1, 'seed-branch') RETURNING id",
      [appId],
    );
    const branchId = branchRows[0].id;
    const { rows: channelRows } = await b.query(
      "INSERT INTO channels (app_id, branch_id, name) VALUES ($1, $2, 'seed-channel') RETURNING id",
      [appId, branchId],
    );
    const { rows: rvRows } = await b.query(
      "INSERT INTO runtime_versions (app_id, version) VALUES ($1, 'seed-rv-9') RETURNING id",
      [appId],
    );
    await b.query(
      `INSERT INTO updates (id, branch_id, runtime_version_id, update_type, commit_hash, platform, checked_at)
       VALUES (4242, $1, $2, 0, 'seed-commit-hash', 'ios', now())`,
      [branchId, rvRows[0].id],
    );
    r = await runMigrate(DB.b);
    check("upgrade to latest exits 0", r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    await checkExactVersions("upgraded applied set is exact full set", b, expectedVersions);
    const { rows: seedRows } = await b.query(
      `SELECT a.name AS app_name, br.name AS branch_name, br.app_id,
              ch.name AS channel_name, ch.branch_id, ch.app_id AS channel_app_id,
              rv.version AS rv_version, u.commit_hash, u.platform
       FROM apps a
       JOIN branches br ON br.app_id = a.id
       JOIN channels ch ON ch.branch_id = br.id
       JOIN runtime_versions rv ON rv.app_id = a.id
       JOIN updates u ON u.branch_id = br.id AND u.runtime_version_id = rv.id
       WHERE a.id = $1`,
      [appId],
    );
    const s = seedRows[0] ?? {};
    check(
      "seeded row values + relationships survive upgrade",
      seedRows.length === 1 &&
        s.app_name === "seed-app-distinctive" && s.branch_name === "seed-branch" &&
        s.channel_name === "seed-channel" && String(s.branch_id) === String(branchId) &&
        s.app_id === appId && s.channel_app_id === appId &&
        s.rv_version === "seed-rv-9" && s.commit_hash === "seed-commit-hash" &&
        s.platform === "ios" && String(channelRows[0].id).length > 0,
      JSON.stringify(s),
    );
    const { rows: adminRows } = await b.query(
      "SELECT email FROM users WHERE email = 'admin@example.com'",
    );
    check("seed-admin user present with expected email", adminRows.length === 1);
    const catalogB = await catalogSnapshot(b);
    check("upgraded catalog == fresh catalog", stable(catalogB) === stable(catalogA1));
    await b.end();

    // 3b. Backfill actually performed (finding 14): seed a completed
    // update without asset_mapping plus its bucket metadata, migrate
    // across the backfill version with production SetEngine wiring,
    // and verify the mapping was copied. Corrupt metadata is skipped
    // (documented), rollback/unchecked rows are excluded.
    r = await runMigrate(DB.d, { to: PRE_BACKFILL });
    check(`apply up to ${PRE_BACKFILL} (pre-backfill)`, r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    const d = await connectOwned(DB.d);
    await checkExactVersions("pre-backfill applied set exact", d, versionsUpTo(PRE_BACKFILL));
    check(
      "pre-backfill schema: asset_mapping column exists, backfill not applied",
      (await columnExists(d, "updates", "asset_mapping")) &&
        !(await gooseRows(d)).some((v) => v.version === BACKFILL_VERSION),
    );
    const bfApp = "66666666-6666-4666-8666-666666666666";
    await d.query("INSERT INTO apps (id, name) VALUES ($1, 'backfill-app')", [bfApp]);
    const { rows: bfBranch } = await d.query(
      "INSERT INTO branches (app_id, name) VALUES ($1, 'production') RETURNING id", [bfApp]);
    const { rows: bfRv } = await d.query(
      "INSERT INTO runtime_versions (app_id, version) VALUES ($1, '1') RETURNING id", [bfApp]);
    const mapping = {
      launchAsset: { hash: "vH93RoNbdzk_2emr38L0ZVYJVBTPcspX5-5DXLUkiQ8", key: "e44a25e2b1df198470a04adc1dd82e4e", fileExtension: ".bundle", contentType: "application/javascript" },
      assets: [{ hash: "JCcs2u_4LMX6zazNmCpvBbYMRQRwS7-UwZpjiGWYgLs", key: "4f1cb2cac2370cd5050681232e8575a8", fileExtension: ".png", contentType: "image/png" }],
    };
    const bfRows = [
      // id, update_type (0 normal, 1 rollback), checked, metadata body
      [9101, 0, true, JSON.stringify({ platform: "ios", assetMapping: mapping })],
      [9102, 0, true, '{"assetMapping":!}'],
      [9103, 1, true, JSON.stringify({ platform: "ios", assetMapping: mapping })],
      [9104, 0, false, JSON.stringify({ platform: "ios", assetMapping: mapping })],
    ];
    for (const [id, type, checked, body] of bfRows) {
      await d.query(
        `INSERT INTO updates (id, branch_id, runtime_version_id, update_type, commit_hash, platform, checked_at)
         VALUES ($1, $2, $3, $4, 'bf', 'ios', ${checked ? "now()" : "NULL"})`,
        [id, bfBranch[0].id, bfRv[0].id, type],
      );
      const dir = join(bucketRoot, bfApp, "production", "1", String(id));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "update-metadata.json"), body);
    }
    r = await runMigrate(DB.d);
    check("migrate across backfill exits 0", r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    const { rows: bfOut } = await d.query(
      "SELECT id, asset_mapping FROM updates WHERE branch_id = $1 ORDER BY id",
      [bfBranch[0].id],
    );
    const byId = Object.fromEntries(bfOut.map((row) => [Number(row.id), row.asset_mapping]));
    check(
      "backfill copied bucket asset_mapping (SetEngine path); corrupt/rollback/unchecked excluded",
      canonical(byId[9101]) === canonical(mapping) &&
        byId[9102] === null && byId[9103] === null && byId[9104] === null,
      `9101=${JSON.stringify(byId[9101])?.slice(0, 80)} 9102=${byId[9102]} 9103=${byId[9103]} 9104=${byId[9104]}`,
    );
    await d.end();

    // 3c. WithAllowMissing out-of-order application (finding 14):
    // mark a middle migration applied without running it, migrate to
    // latest (it is skipped), unmark it, migrate again -- goose must
    // apply it out of order instead of erroring on the missing
    // migration below the current version.
    r = await runMigrate(DB.e, { to: PRE_OUT_OF_ORDER });
    check(`apply up to ${PRE_OUT_OF_ORDER}`, r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    const e = await connectOwned(DB.e);
    await e.query(
      "INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)",
      [OUT_OF_ORDER_VERSION],
    );
    r = await runMigrate(DB.e);
    check("migrate to latest with a falsely-marked middle version exits 0",
      r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
    check(
      "marked-but-unrun migration really was skipped (column absent)",
      !(await columnExists(e, "device_identity", "channel_name")),
    );
    await e.query("DELETE FROM goose_db_version WHERE version_id = $1", [OUT_OF_ORDER_VERSION]);
    r = await runMigrate(DB.e);
    check(
      "out-of-order missing migration applied via WithAllowMissing",
      r.code === 0 && (await columnExists(e, "device_identity", "channel_name")),
      r.code === 0 ? "" : r.out.slice(-500),
    );
    await checkExactVersions("out-of-order final applied set exact", e, expectedVersions);
    await e.end();

    // 4. Migration race: two runners, one fresh DB.
    // Measured upstream behavior (2026-12-31, PG 16): this deadlocks.
    // Runner 1 holds the session advisory lock and reaches a
    // NO TRANSACTION migration whose CREATE INDEX CONCURRENTLY waits for
    // every open transaction; runner 2's blocking pg_advisory_lock is
    // itself an open transaction (virtualxid wait), so each waits for
    // the other. Production resolves it only via the 5-minute
    // advisoryLockWaitTimeout in AcquireAdvisoryLock, after which the
    // waiter exits and the holder completes. DB code is unchanged by
    // design, so this harness asserts the measured semantics and the
    // exactly-once outcome, simulating the timeout by terminating the
    // waiter backend instead of waiting 5 minutes. If upstream fixes
    // the lock to poll, both runners complete and the first branch
    // passes instead.
    //
    // Detection is by blocker graph + wait events + per-migrator
    // session identity (finding 13): each migrator runs under its own
    // application_name, every session on the raced database must be
    // attributable to one of the two, the lock session and the CIC
    // backend must belong to the same migrator, and the waiter to
    // the other. The loser's exit must match the strict
    // lock-acquisition termination reason. EVERY successful outcome
    // -- both-succeed and deadlock-resolved -- is gated on the exact
    // applied version set AND catalog equality with the fresh-apply
    // catalog; exit codes alone never pass (two no-op migrators on
    // an empty database are the mutation control in selftest.mjs).
    {
      const labels = ["contract-migrator-m1", "contract-migrator-m2"];
      const m1 = startMigrate(DB.c, { label: "m1" });
      const m2 = startMigrate(DB.c, { label: "m2" });
      const both = Promise.all([m1.promise, m2.promise]);
      let finished = false;
      both.then(() => (finished = true));
      let deadlock = null;
      const pollDeadline = Date.now() + 90_000;
      while (!finished && Date.now() < pollDeadline) {
        const { rows } = await admin.query(
          `SELECT pid, application_name, state, wait_event_type, wait_event,
                  query, pg_blocking_pids(pid) AS blockers
           FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [DB.c],
        );
        deadlock = identifyRaceSessions(rows, labels);
        if (deadlock) break;
        await sleep(500);
      }
      const maxVersion = expectedVersions.at(-1);
      if (finished) {
        const [r1, r2] = await both;
        const c = await connectOwned(DB.c);
        // A no-op migrator pair leaves no goose table at all; that is
        // an empty applied set (FAIL below), not a harness error.
        const versions = (await tableExists(c, "goose_db_version"))
          ? (await gooseRows(c)).filter((r) => r.applied).map((r) => r.version)
          : [];
        const catalogC = await catalogSnapshot(c);
        check(
          "concurrent migrators both succeed AND exact applied set + catalog verified (lock fixed upstream?)",
          raceOutcomeOk({
            mode: "both-succeed",
            resultsByLabel: { [labels[0]]: r1, [labels[1]]: r2 },
            versions,
            expectedVersions,
            catalogMatches: stable(catalogC) === stable(catalogA1),
            maxVersion,
          }),
          `exits ${r1.code}/${r2.code}; versions ${versions.length}/${expectedVersions.length}; ` +
            `catalog==fresh ${stable(catalogC) === stable(catalogA1)}`,
        );
        await c.end();
      } else if (!deadlock) {
        check(
          "concurrent migrators reach the measured deadlock within 90s",
          false,
          "neither completion nor identified blocker-graph deadlock observed; killing runners",
        );
        m1.kill(); m2.kill();
        await both;
      } else {
        check(
          "deadlock proven by blocker graph + wait events + migrator session identity",
          true,
          `${deadlock.holderLabel} sessions=[${deadlock.sessionsByLabel[deadlock.holderLabel]}] ` +
            `(lock-session pid=${deadlock.lockSession.pid}, cic pid=${deadlock.cic.pid} ` +
            `${deadlock.cic.wait_event_type}/${deadlock.cic.wait_event} blockers=[${deadlock.cic.blockers}]) | ` +
            `${deadlock.waiterLabel} sessions=[${deadlock.sessionsByLabel[deadlock.waiterLabel]}] ` +
            `(waiter pid=${deadlock.waiter.pid} Lock/advisory blocked by pid=${deadlock.lockSession.pid})`,
        );
        // Simulate advisoryLockWaitTimeout firing for the waiter.
        await admin.query("SELECT pg_terminate_backend($1)", [deadlock.waiter.pid]);
        const [r1, r2] = await both;
        const resultsByLabel = { [labels[0]]: r1, [labels[1]]: r2 };
        const loser = resultsByLabel[deadlock.waiterLabel];
        const winner = resultsByLabel[deadlock.holderLabel];
        const c = await connectOwned(DB.c);
        const versionsBeforeRetry = (await gooseRows(c))
          .filter((r) => r.applied)
          .map((r) => r.version);
        const catalogBeforeRetry = await catalogSnapshot(c);
        check(
          "after waiter timeout, identified holder completes; identified waiter fails by strict lock-termination reason; exact set + catalog complete BEFORE retry",
          raceOutcomeOk({
            mode: "deadlock-resolved",
            resultsByLabel,
            waiterLabel: deadlock.waiterLabel,
            holderLabel: deadlock.holderLabel,
            versions: versionsBeforeRetry,
            expectedVersions,
            catalogMatches: stable(catalogBeforeRetry) === stable(catalogA1),
            maxVersion,
          }) && loserTerminationOk(loser.out),
          `holder ${deadlock.holderLabel} exit=${winner.code}; waiter ${deadlock.waiterLabel} exit=${loser.code}; ` +
            `versions ${versionsBeforeRetry.length}/${expectedVersions.length}; ` +
            `catalog==fresh ${stable(catalogBeforeRetry) === stable(catalogA1)}; ` +
            `loser output tail: ${loser.out.slice(-200).replace(/\s+/g, " ")}`,
        );
        await checkExactVersions(
          "exact applied set complete BEFORE retry (holder finished all)",
          c, expectedVersions,
        );
        const retry = await runMigrate(DB.c, { label: "retry" });
        check(
          "waiter retry after holder finishes is a no-op success",
          retry.code === 0 && retry.out.includes(`MIGRATED version=${maxVersion}`),
        );
        await checkExactVersions(
          "raced migrations applied exactly once (exact set, no duplicates)",
          c, expectedVersions,
        );
        const catalogAfterRetry = await catalogSnapshot(c);
        check(
          "raced catalog == fresh catalog after retry",
          stable(catalogAfterRetry) === stable(catalogA1),
        );
        await c.end();
      }
    }

    // 5. Transaction rollback (explicit + error mid-transaction).
    {
      const app2 = "22222222-2222-4222-8222-222222222222";
      await a.query("BEGIN");
      await a.query("INSERT INTO apps (id, name) VALUES ($1, 'rollback-me')", [app2]);
      await a.query("ROLLBACK");
      let { rows } = await a.query("SELECT count(*)::int AS n FROM apps WHERE id = $1", [app2]);
      check("explicit rollback discards insert", rows[0].n === 0);

      await a.query("BEGIN");
      await a.query("INSERT INTO apps (id, name) VALUES ($1, 'tx-app')", [app2]);
      await a.query("INSERT INTO branches (app_id, name) VALUES ($1, 'main')", [app2]);
      let code = null;
      try {
        await a.query("INSERT INTO branches (app_id, name) VALUES ($1, 'main')", [app2]);
      } catch (err) {
        code = err.code;
      }
      await a.query("ROLLBACK");
      ({ rows } = await a.query("SELECT count(*)::int AS n FROM apps WHERE id = $1", [app2]));
      check(
        "unique violation mid-tx (23505) + rollback discards whole tx",
        code === "23505" && rows[0].n === 0,
        `sqlstate=${code}`,
      );
    }

    // 6. Error codes the Go code branches on, incl. measured RESTRICT.
    {
      let fk = null;
      try {
        await a.query(
          "INSERT INTO branches (app_id, name) VALUES ('99999999-9999-4999-8999-999999999999', 'x')",
        );
      } catch (err) {
        fk = err.code;
      }
      check("FK violation surfaces 23503", fk === "23503", `sqlstate=${fk}`);

      // The one ON DELETE RESTRICT FK in the final schema is
      // user_app_grants.role_id -> roles (fk_channels_* were relaxed
      // to CASCADE / NO ACTION by 20260614000000). Measure both
      // RESTRICT and NO ACTION instead of hardcoding an observation
      // (finding 17).
      const appR = "77777777-7777-4777-8777-777777777777";
      const roleR = "77777777-7777-4777-8777-777777777778";
      const userR = "77777777-7777-4777-8777-777777777779";
      await a.query("INSERT INTO apps (id, name) VALUES ($1, 'restrict-app')", [appR]);
      const { rows: brR } = await a.query(
        "INSERT INTO branches (app_id, name) VALUES ($1, 'main') RETURNING id", [appR]);
      await a.query(
        "INSERT INTO channels (app_id, branch_id, name) VALUES ($1, $2, 'production')",
        [appR, brR[0].id],
      );
      await a.query(
        "INSERT INTO roles (id, name, permissions) VALUES ($1, 'restrict-role', '{}')", [roleR]);
      await a.query(
        "INSERT INTO users (id, email, password_hash, is_admin, enabled, session_version) VALUES ($1, 'restrict@example.com', 'x', false, true, 1)",
        [userR],
      );
      await a.query(
        "INSERT INTO user_app_grants (user_id, app_id, role_id, extra_permissions) VALUES ($1, $2, $3, '{}')",
        [userR, appR, roleR],
      );
      let restrict = null, restrictConstraint = null, noAction = null;
      try { await a.query("DELETE FROM roles WHERE id = $1", [roleR]); }
      catch (err) { restrict = err.code; restrictConstraint = err.constraint; }
      try { await a.query("DELETE FROM branches WHERE id = $1", [brR[0].id]); }
      catch (err) { noAction = err.code; }
      check(
        "ON DELETE RESTRICT measured (role with grant) and NO ACTION measured (branch with channel): both 23503",
        restrict === "23503" && noAction === "23503",
        `restrict=${restrict} (${restrictConstraint}) noAction=${noAction}`,
      );
      await a.query("DELETE FROM user_app_grants WHERE app_id = $1", [appR]);
      await a.query("DELETE FROM roles WHERE id = $1", [roleR]);
      await a.query("DELETE FROM users WHERE id = $1", [userR]);
      await a.query("DELETE FROM channels WHERE app_id = $1", [appR]);
      await a.query("DELETE FROM branches WHERE id = $1", [brR[0].id]);
      await a.query("DELETE FROM apps WHERE id = $1", [appR]);
    }

    // 7. Advisory lock contention (session-scoped, dedicated connections).
    {
      const lockId = 823672941; // MigrationLockID
      const c1 = await connectOwned(DB.a);
      const c2 = await connectOwned(DB.a);
      const t1 = (await c1.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok;
      const t2 = (await c2.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok;
      check("advisory try-lock: holder wins, contender refused", t1 === true && t2 === false);
      await c2.query("SET statement_timeout = '10s'");
      let blockedResolved = false;
      const blocking = c2
        .query("SELECT pg_advisory_lock($1)", [lockId])
        .then(() => (blockedResolved = true));
      await sleep(300);
      const wasBlocked = !blockedResolved;
      await c1.query("SELECT pg_advisory_unlock($1)", [lockId]);
      await blocking;
      check("blocking advisory lock waits, then acquires after release", wasBlocked && blockedResolved);
      await c2.query("SELECT pg_advisory_unlock($1)", [lockId]);
      await c1.end();
      await c2.end();
    }

    // 8. FOR UPDATE row-lock contention.
    {
      const app3 = "33333333-3333-4333-8333-333333333333";
      await a.query("INSERT INTO apps (id, name) VALUES ($1, 'lock-app')", [app3]);
      const { rows } = await a.query(
        "INSERT INTO branches (app_id, name) VALUES ($1, 'main') RETURNING id",
        [app3],
      );
      const branchId = rows[0].id;
      const c1 = await connectOwned(DB.a);
      const c2 = await connectOwned(DB.a);
      await c1.query("BEGIN");
      await c1.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [branchId]);
      await c2.query("BEGIN");
      let nowait = null;
      try {
        await c2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE NOWAIT", [branchId]);
      } catch (err) {
        nowait = err.code;
      }
      await c2.query("ROLLBACK");
      await c2.query("BEGIN");
      await c2.query("SET LOCAL lock_timeout = '300ms'");
      let timeout = null;
      try {
        await c2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [branchId]);
      } catch (err) {
        timeout = err.code;
      }
      await c2.query("ROLLBACK");
      await c1.query("COMMIT");
      await c2.query("BEGIN");
      const after = await c2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [branchId]);
      await c2.query("COMMIT");
      check(
        "FOR UPDATE: NOWAIT 55P03, lock_timeout 55P03, succeeds after commit",
        nowait === "55P03" && timeout === "55P03" && after.rows.length === 1,
        `nowait=${nowait} timeout=${timeout}`,
      );
      await c1.end();
      await c2.end();
    }

    // 9. Driver type round-trips (node-postgres defaults), all
    // parameter-bound so encoding is exercised too, not only decoding
    // of SQL literals (finding 17).
    // numeric/bytea do not occur in the upstream schema (measured: 0
    // columns); they are exercised on a scratch table because the task
    // and future SQL may need them, and labeled as such.
    {
      await a.query(`CREATE TABLE contract_types (
        id int PRIMARY KEY, i8 bigint, num numeric(38,10),
        ts timestamptz, raw bytea, doc jsonb, flag boolean,
        uid uuid, dbl double precision, txt text)`);
      const big = "9007199254740993"; // 2^53 + 1: not representable as JS number
      const insert = `INSERT INTO contract_types
        (id, i8, num, ts, raw, doc, flag, uid, dbl, txt)
        VALUES ($1, $2::bigint, $3::numeric, $4::timestamptz, $5::bytea,
                $6::jsonb, $7::boolean, $8::uuid, $9::double precision, $10::text)`;
      await a.query(insert, [
        1, big, "12345678901234567890.0123456789",
        "2026-12-31T12:00:00.123456+09:00", Buffer.from([0, 1, 255, 0, 128]),
        JSON.stringify({ a: [1, 2], b: null }), true,
        "44444444-4444-4444-8444-444444444444", 0.1, "héllo-✓",
      ]);
      await a.query(insert, [
        2, "-9223372036854775808", "-0.0000000001",
        "1970-01-01T00:00:00Z", Buffer.alloc(0), "null", false,
        null, NaN, "",
      ]);
      await a.query(insert, [3, null, null, null, null, null, null, null, null, null]);
      // Driver-native JS values as parameters (Date, number, boolean).
      await a.query(
        "INSERT INTO contract_types (id, ts, dbl, flag) VALUES ($1, $2, $3, $4)",
        [4, new Date("2026-01-02T03:04:05.678Z"), -2.5, true],
      );
      const { rows } = await a.query("SELECT * FROM contract_types ORDER BY id");
      const [r1, r2, r3, r4] = rows;
      check(
        "int8 beyond 2^53 round-trips exactly (driver returns string)",
        r1.i8 === big && typeof r1.i8 === "string" && r2.i8 === "-9223372036854775808",
        `got ${JSON.stringify(r1.i8)} (${typeof r1.i8})`,
      );
      check(
        "numeric(38,10) exact string round-trip (parameter-bound)",
        r1.num === "12345678901234567890.0123456789" && r2.num === "-0.0000000001",
        `got ${r1.num}`,
      );
      check(
        "timestamptz -> Date at ms precision (µs truncated by JS Date: stated limit)",
        r1.ts instanceof Date && r1.ts.toISOString() === "2026-12-31T03:00:00.123Z" &&
          r4.ts instanceof Date && r4.ts.toISOString() === "2026-01-02T03:04:05.678Z",
        `got ${r1.ts?.toISOString()} / ${r4.ts?.toISOString()}`,
      );
      const { rows: tsText } = await a.query(
        "SELECT ts::text AS t FROM contract_types WHERE id = 1",
      );
      check(
        "timestamptz µs preserved server-side (asserted, not just observed)",
        tsText[0].t.includes(".123456"),
        `server text: ${tsText[0].t}`,
      );
      check(
        "bytea binary (incl. NUL) round-trips as Buffer (parameter-bound)",
        Buffer.isBuffer(r1.raw) && r1.raw.equals(Buffer.from([0, 1, 255, 0, 128])) &&
          Buffer.isBuffer(r2.raw) && r2.raw.length === 0,
      );
      // The driver maps jsonb 'null' and SQL NULL both to JS null:
      // assert that conflation explicitly (it is the limit), and that
      // the distinction survives server-side and via parameter binding.
      const { rows: nullKind } = await a.query(
        `SELECT (doc IS NULL) AS sql_null, (doc = 'null'::jsonb) AS json_null
         FROM contract_types WHERE id IN (2,3) ORDER BY id`,
      );
      check(
        "jsonb 'null' vs SQL NULL: driver conflates (both JS null), server distinguishes",
        r1.doc.a[1] === 2 && r1.doc.b === null &&
          r2.doc === null && r3.doc === null &&
          nullKind[0].sql_null === false && nullKind[0].json_null === true &&
          nullKind[1].sql_null === true && nullKind[1].json_null === null,
        "queries must use IS NULL / = 'null'::jsonb, never the JS value",
      );
      check(
        "bool/uuid/double/text/NULL round-trip (parameter-bound)",
        r1.flag === true && r2.flag === false && r4.flag === true &&
          r1.uid === "44444444-4444-4444-8444-444444444444" &&
          r1.dbl === 0.1 && Number.isNaN(r2.dbl) && r4.dbl === -2.5 &&
          r1.txt === "héllo-✓" && r2.txt === "" &&
          r3.i8 === null && r3.ts === null && r3.raw === null && r3.flag === null,
      );
      await a.query("DROP TABLE contract_types");
    }

    // 10. Prepared-statement churn across a real multi-connection
    // pool (finding 15: sequential pool.query reuses ONE connection).
    // Four clients are checked out concurrently, proven distinct by
    // backend pid, and each runs the named statement interleaved.
    {
      const pool = new pg.Pool({ connectionString: dbUrl(DB.a), max: 4 });
      // An idle client's error is re-emitted as the pool's 'error'
      // event; unhandled, it kills the process. Teardown drops the
      // owned databases WITH (FORCE) after pool.end(), which resolves
      // before client sockets finish closing, so log and continue.
      pool.on("error", (err) => console.log(`     (pool error: ${err.message})`));
      const clients = await Promise.all([0, 1, 2, 3].map(() => pool.connect()));
      for (const c of clients) await verifyClientIdentity(c, DB.a);
      try {
        const pids = [];
        for (const c of clients) {
          pids.push((await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
        }
        let ok = new Set(pids).size === 4;
        await Promise.all(
          clients.map(async (c, ci) => {
            for (let i = 0; i < 50; i++) {
              const { rows } = await c.query({
                name: "contract-prepared",
                text: "SELECT $1::bigint AS v",
                values: [String(ci * 1000 + i)],
              });
              if (rows[0].v !== String(ci * 1000 + i)) ok = false;
            }
            const { rows: prep } = await c.query(
              "SELECT name FROM pg_prepared_statements WHERE name = 'contract-prepared'",
            );
            if (prep.length !== 1) ok = false;
          }),
        );
        check(
          "named prepared statement x50 on each of 4 concurrent pool connections",
          ok,
          `backend pids ${pids.join(",")}`,
        );
      } finally {
        for (const c of clients) c.release();
        await pool.end();
      }
    }
    await a.end();

    // 11. Transaction-pooler checks (PgBouncer transaction mode).
    // Missing pooler evidence is a FAIL. CONTRACT_ALLOW_NO_POOLER=1
    // records a SKIP and the run exits 3 (incomplete evidence); it
    // never exits green without pooler evidence (finding 29).
    if (!poolerUrlRaw) {
      if (process.env.CONTRACT_ALLOW_NO_POOLER === "1") {
        skip("transaction-pooler checks", "POOLER_URL not set and CONTRACT_ALLOW_NO_POOLER=1; NO pooler evidence claimed; exit will be 3 (incomplete), not green");
      } else {
        check("transaction-pooler evidence present (POOLER_URL set)", false,
          "POOLER_URL not set; refusing to exit green without pooler evidence (CONTRACT_ALLOW_NO_POOLER=1 runs the rest but exits 3)");
      }
    } else {
      const poolerUrl = urlForDatabase(poolerUrlRaw, DB.a, "contract-pooler", "POOLER_URL");
      const consoleUrl = urlForDatabase(poolerUrlRaw, "pgbouncer", "contract-pooler-console", "POOLER_URL");

      // Verify it really is PgBouncer in transaction mode with
      // prepared-statement support -- direct Postgres or session
      // pooling must not be able to pass this section (finding 15).
      let poolMode = null, poolSize = null, maxPrepared = null;
      try {
        const console_ = pgClient({ connectionString: consoleUrl, query_timeout: 10_000 });
        await console_.connect();
        const { rows: cfg } = await console_.query("SHOW CONFIG");
        const get = (k) => cfg.find((row) => row.key === k)?.value;
        poolMode = get("pool_mode");
        poolSize = Number(get("default_pool_size"));
        maxPrepared = Number(get("max_prepared_statements"));
        await console_.end();
      } catch (err) {
        check("pooler admin console reachable (SHOW CONFIG)", false, err.message);
      }
      check(
        "pooler is PgBouncer transaction mode with prepared statements",
        poolMode === "transaction" && maxPrepared > 0,
        `pool_mode=${poolMode} max_prepared_statements=${maxPrepared} default_pool_size=${poolSize}`,
      );
      if (!(poolSize >= 2 && poolSize <= 8)) {
        check("pooler default_pool_size in [2,8] so backend reassignment can be compelled", false,
          `default_pool_size=${poolSize}`);
        poolSize = Math.min(Math.max(poolSize || 2, 2), 8);
      }

      const mkClient = async () => {
        const c = pgClient({ connectionString: poolerUrl, query_timeout: 15_000 });
        await c.connect();
        // Identity through the pooler too: the backend must be on
        // this run's owned database a (name + OID) before any write.
        await verifyClientIdentity(c, DB.a);
        return c;
      };
      const backendPid = async (c) =>
        (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;

      const p1 = await mkClient();
      const p2 = await mkClient();
      const { rows } = await p1.query("SELECT 1::bigint AS v");
      check("pooler: simple query + int8 type", rows[0].v === "1");

      // Transaction atomicity through the pooler.
      const app4 = "55555555-5555-4555-8555-555555555555";
      await p1.query("BEGIN");
      await p1.query("INSERT INTO apps (id, name) VALUES ($1, 'pooler-tx')", [app4]);
      await p1.query("ROLLBACK");
      const after = await p2.query("SELECT count(*)::int AS n FROM apps WHERE id = $1", [app4]);
      check("pooler: tx rollback atomicity", after.rows[0].n === 0);

      // FOR UPDATE contention through the pooler, on a fixture this
      // section seeds itself (missing fixture must not skip green).
      const app5 = "88888888-8888-4888-8888-888888888888";
      await p1.query("INSERT INTO apps (id, name) VALUES ($1, 'pooler-lock-app')", [app5]);
      const { rows: br } = await p1.query(
        "INSERT INTO branches (app_id, name) VALUES ($1, 'main') RETURNING id", [app5]);
      await p1.query("BEGIN");
      await p1.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [br[0].id]);
      await p2.query("BEGIN");
      let lockCode = null;
      try {
        await p2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE NOWAIT", [br[0].id]);
      } catch (err) {
        lockCode = err.code;
      }
      await p2.query("ROLLBACK");
      await p1.query("COMMIT");
      check("pooler: FOR UPDATE contention (55P03)", lockCode === "55P03", `sqlstate=${lockCode}`);

      // Compel backend reassignment (finding 15): occupy every
      // backend in the pool with open transactions, then free exactly
      // one and prove a different client is handed that same backend.
      // Direct Postgres would give the new client a fresh pid; session
      // pooling would not release the backend on COMMIT at all.
      const holders = [];
      for (let i = 0; i < poolSize; i++) holders.push(await mkClient());
      const holderPids = [];
      for (const h of holders) {
        await h.query("BEGIN");
        holderPids.push(await backendPid(h));
      }
      check(
        "pooler: concurrent transactions occupy distinct backends",
        new Set(holderPids).size === poolSize,
        `pids ${holderPids.join(",")}`,
      );
      // Named prepared statement on holders[0]'s backend, in its tx.
      const prep1 = await holders[0].query({
        name: "contract-pooler-prepared",
        text: "SELECT $1::int AS v",
        values: [41],
      });
      await holders[0].query("COMMIT");
      // The only free backend is holders[0]'s old one; p1 must get it.
      await p1.query("BEGIN");
      const p1Pid = await backendPid(p1);
      check(
        "pooler: freed backend reassigned to a different client (transaction pooling)",
        p1Pid === holderPids[0] && prep1.rows[0].v === 41,
        `p1 backend=${p1Pid}, freed backend=${holderPids[0]}`,
      );
      // Same named prepared statement, now executed by p1 on that
      // backend; then force p1 onto a DIFFERENT backend (occupy this
      // one with holders[0], free another) and execute it again.
      const prep2 = await p1.query({
        name: "contract-pooler-prepared",
        text: "SELECT $1::int AS v",
        values: [42],
      });
      await p1.query("COMMIT");
      await holders[0].query("BEGIN");
      const reoccupied = await backendPid(holders[0]);
      await holders[1].query("COMMIT");
      await p1.query("BEGIN");
      const p1Pid2 = await backendPid(p1);
      const prep3 = await p1.query({
        name: "contract-pooler-prepared",
        text: "SELECT $1::int AS v",
        values: [43],
      });
      await p1.query("COMMIT");
      check(
        "pooler: named prepared statement survives forced backend change",
        prep2.rows[0].v === 42 && prep3.rows[0].v === 43 &&
          reoccupied === holderPids[0] && p1Pid2 !== p1Pid,
        `prepared on backend ${p1Pid}, then ${p1Pid2}`,
      );
      for (let i = 2; i < holders.length; i++) await holders[i].query("COMMIT");
      await holders[0].query("COMMIT");
      for (const h of holders) await h.end();

      // Prepared churn across many short transactions.
      let churnOk = true;
      for (let i = 0; i < 50; i++) {
        await p1.query("BEGIN");
        const { rows: pr } = await p1.query({
          name: "contract-pooler-prepared",
          text: "SELECT $1::int AS v",
          values: [i],
        });
        if (pr[0].v !== i) churnOk = false;
        await p1.query("COMMIT");
      }
      check("pooler: named prepared statement x50 across txs", churnOk);

      // Session advisory lock through a transaction pooler: documented
      // unsupported. Demonstrate with backend pids, do not assert a
      // specific outcome: the lock lives on a pooled server
      // connection, so a second client may be refused or may re-enter
      // on the same server connection.
      const lockId = 987654321;
      const first = (await p1.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok;
      const second = (await p2.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok;
      observe(
        "pooler: session advisory lock (unsupported by design)",
        `first=${first} second=${second} -- outcome depends on server-connection assignment; request path must not rely on it`,
      );
      await p1.query("SELECT pg_advisory_unlock_all()").catch(() => {});
      await p2.query("SELECT pg_advisory_unlock_all()").catch(() => {});
      await p1.end();
      await p2.end();
    }
  } finally {
    cleanupFailures = await dropOwnedDbs(admin).catch((err) => {
      console.error(`cleanup of owned databases failed: ${err.message}`);
      return 1;
    });
    await admin.end().catch(() => {});
  }
  if (cleanupFailures > 0) {
    check(
      "owned database cleanup revalidated and dropped every owned database",
      false,
      `${cleanupFailures} database(s) refused/failed cleanup (see above)`,
    );
  }

  const failed = results.filter((r) => r.status === "FAIL");
  const skipped = results.filter((r) => r.status === "SKIP");
  const exitCode = exitCodeFor(results);
  console.log(
    `\n${results.length - failed.length - skipped.length}/${results.length} checks passed` +
      (skipped.length
        ? `, ${skipped.length} skipped -- EVIDENCE INCOMPLETE, exit ${exitCode} (not green)`
        : ""),
  );
  process.exit(exitCode);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
