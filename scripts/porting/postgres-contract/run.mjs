// Postgres-backed contract verification (stage-1 gate 3).
//
// Proves, against a real Postgres, that the upstream schema/migrations
// (unchanged; see check-db-contract.mjs for the hash gate) apply,
// replay, upgrade, and behave under the transaction/lock/type
// semantics the port depends on. Migrations are applied by the Go
// harness in ./migrate, which runs goose exactly as production does
// (advisory lock, WithAllowMissing, NO TRANSACTION honored by goose).
// Everything else goes through node-postgres (`pg`), the reference
// Node driver, so type round-trips measure real driver behavior.
//
// Usage:
//   CONTRACT_ADMIN_URL=postgres://postgres@host:5432/postgres \
//   POOLER_URL=postgres://postgres@host:6432/contract_a \
//   node scripts/porting/postgres-contract/run.mjs [--update-snapshot]
//
// CONTRACT_ADMIN_URL must be able to CREATE/DROP DATABASE; the harness
// creates and drops contract_a/contract_b/contract_c. POOLER_URL is
// optional: without it the transaction-pooler checks report SKIP and
// the run does not claim pooler evidence. GO_BIN overrides `go`.
//
// Exit code: 0 all checks passed (SKIP allowed only for pooler),
// 1 any FAIL.

import { spawn } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const snapshotPath = join(here, "catalog-snapshot.json");
const updateSnapshot = process.argv.includes("--update-snapshot");

const adminUrl =
  process.env.CONTRACT_ADMIN_URL ??
  "postgres://postgres@127.0.0.1:55432/postgres?sslmode=disable";
const poolerUrl = process.env.POOLER_URL ?? null;
const goBin = process.env.GO_BIN ?? "go";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, status: ok ? "PASS" : "FAIL" });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}
function skip(name, why) {
  results.push({ name, status: "SKIP" });
  console.log(`SKIP ${name} -- ${why}`);
}
function observe(name, detail) {
  console.log(`OBSERVE ${name} -- ${detail}`);
}

function dbUrl(name) {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

async function dropDb(admin, name) {
  await admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
    [name],
  );
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
}

let migrateBin = null;
async function buildMigrate() {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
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

function runMigrate(database, to = 0) {
  return new Promise((resolve) => {
    const args = [];
    if (to > 0) args.push("-to", String(to));
    const child = spawn(migrateBin, args, {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: dbUrl(database),
        ADMIN_EMAIL: "admin@example.com",
        ADMIN_PASSWORD: "Contract-Test-123!",
        EXPO_APP_ID: "",
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

// Expected migration set from the tree itself (dated .sql/.go files).
const migrationFiles = readdirSync(
  join(repoRoot, "internal/database/postgres/migrations"),
)
  .filter((f) => /^\d+_.+\.(sql|go)$/.test(f))
  .sort();
const expectedVersions = migrationFiles.map((f) => Number(f.split("_")[0]));
const UPGRADE_FROM = 20260724120000; // publish_group; users+seed exist by then

async function gooseVersions(client) {
  const { rows } = await client.query(
    "SELECT version_id, is_applied FROM goose_db_version ORDER BY version_id",
  );
  return rows.filter((r) => r.version_id > 0);
}

async function catalogSnapshot(client) {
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
  const indexes = await q(`
    SELECT tablename AS table_name, indexname AS name, indexdef AS definition
    FROM pg_indexes WHERE schemaname = 'public'
      AND tablename NOT LIKE 'contract\\_%'
    ORDER BY 1, 2`);
  const sequences = await q(`
    SELECT relname AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relkind = 'S' ORDER BY 1`);
  const norm = (s) =>
    s == null ? null : s.replaceAll("public.", "").replace(/\s+/g, " ").trim();
  return {
    columns: columns.map((r) => ({ ...r, default_expr: norm(r.default_expr) })),
    constraints: constraints.map((r) => ({ ...r, definition: norm(r.definition) })),
    indexes: indexes.map((r) => ({ ...r, definition: norm(r.definition) })),
    sequences: sequences.map((r) => r.name),
  };
}

const stable = (v) => JSON.stringify(v, null, 1);

async function main() {
  await buildMigrate();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const { rows: ver } = await admin.query("SHOW server_version");
  console.log(`Postgres ${ver[0].server_version}; ${expectedVersions.length} migrations in tree`);
  for (const db of ["contract_a", "contract_b", "contract_c"]) {
    await dropDb(admin, db);
  }

  // 1. Fresh apply + replay (idempotent no-op).
  let r = await runMigrate("contract_a");
  check("fresh apply exits 0", r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
  const a = new pg.Client({ connectionString: dbUrl("contract_a") });
  await a.connect();
  let versions = await gooseVersions(a);
  check(
    "all migrations recorded applied",
    versions.length === expectedVersions.length &&
      versions.every((v, i) => Number(v.version_id) === expectedVersions[i] && v.is_applied),
    `${versions.length}/${expectedVersions.length}, max=${versions.at(-1)?.version_id}`,
  );
  const catalogA1 = await catalogSnapshot(a);
  const tables = new Set(catalogA1.columns.map((c) => c.table_name));
  console.log(
    `     catalog: ${tables.size} tables, ${catalogA1.columns.length} columns, ` +
      `${catalogA1.constraints.length} constraints, ${catalogA1.indexes.length} indexes, ` +
      `${catalogA1.sequences.length} sequences`,
  );
  r = await runMigrate("contract_a");
  const versions2 = await gooseVersions(a);
  const catalogA2 = await catalogSnapshot(a);
  check(
    "replay is a no-op (versions + catalog unchanged)",
    r.code === 0 &&
      stable(versions2) === stable(versions) &&
      stable(catalogA2) === stable(catalogA1),
  );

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
  r = await runMigrate("contract_b", UPGRADE_FROM);
  check(`apply up to ${UPGRADE_FROM}`, r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
  const b = new pg.Client({ connectionString: dbUrl("contract_b") });
  await b.connect();
  const appId = "11111111-1111-4111-8111-111111111111";
  await b.query("INSERT INTO apps (id, name) VALUES ($1, 'seed-app')", [appId]);
  const { rows: branchRows } = await b.query(
    "INSERT INTO branches (app_id, name) VALUES ($1, 'main') RETURNING id",
    [appId],
  );
  await b.query(
    "INSERT INTO channels (app_id, branch_id, name) VALUES ($1, $2, 'production')",
    [appId, branchRows[0].id],
  );
  r = await runMigrate("contract_b");
  check("upgrade to latest exits 0", r.code === 0, r.code === 0 ? "" : r.out.slice(-500));
  const { rows: seedRows } = await b.query(
    `SELECT (SELECT count(*)::int FROM apps WHERE id = $1) AS apps,
            (SELECT count(*)::int FROM branches WHERE app_id = $1) AS branches,
            (SELECT count(*)::int FROM channels WHERE app_id = $1) AS channels,
            (SELECT count(*)::int FROM users) AS users`,
    [appId],
  );
  check(
    "seeded rows survive upgrade (incl. seed-admin user)",
    seedRows[0].apps === 1 && seedRows[0].branches === 1 &&
      seedRows[0].channels === 1 && seedRows[0].users >= 1,
    JSON.stringify(seedRows[0]),
  );
  const catalogB = await catalogSnapshot(b);
  check(
    "upgraded catalog == fresh catalog",
    stable(catalogB) === stable(catalogA1),
  );
  await b.end();

  // 4. Migration race: two runners, one fresh DB.
  // Measured upstream behavior (2026-12-31, PG 16): this deadlocks.
  // Runner 1 holds the session advisory lock and reaches a
  // NO TRANSACTION migration whose CREATE INDEX CONCURRENTLY waits for
  // every open transaction; runner 2's blocking pg_advisory_lock is
  // itself an open transaction (virtualxid wait), so each waits for
  // the other. Production resolves it only via the 5-minute
  // advisoryLockWaitTimeout in AcquireAdvisoryLock, after which the
  // waiter exits and the holder completes. (pgtest documents the same
  // cycle and polls pg_try_advisory_lock instead; the production
  // migration lock does not.) DB code is unchanged by design, so this
  // harness asserts the measured semantics and the exactly-once
  // outcome, simulating the timeout by terminating the waiter backend
  // instead of waiting 5 minutes. If upstream fixes the lock to poll,
  // both runners complete and the first branch passes instead.
  {
    const p1 = runMigrate("contract_c");
    const p2 = runMigrate("contract_c");
    const both = Promise.all([p1, p2]);
    let finished = false;
    both.then(() => (finished = true));
    // Poll for the deadlock pattern (or completion) up to 60 s.
    let waits = [];
    for (let i = 0; i < 120 && !finished; i++) {
      ({ rows: waits } = await admin.query(
        `SELECT pid, wait_event, query FROM pg_stat_activity
         WHERE datname = 'contract_c' AND state = 'active'`,
      ));
      if (
        waits.some((w) => w.query.includes("pg_advisory_lock")) &&
        waits.some((w) => w.query.includes("CREATE INDEX CONCURRENTLY"))
      ) {
        break;
      }
      await new Promise((res) => setTimeout(res, 500));
    }
    const winner = finished ? "done" : "timeout";
    if (winner === "done") {
      const [r1, r2] = await both;
      check(
        "concurrent migrators both succeed",
        r1.code === 0 && r2.code === 0,
        `exits ${r1.code}/${r2.code}`,
      );
    } else {
      const waiter = waits.find((w) => w.query.includes("pg_advisory_lock"));
      const cic = waits.find((w) => w.query.includes("CREATE INDEX CONCURRENTLY"));
      check(
        "concurrent migrators deadlock as measured (advisory lock vs CREATE INDEX CONCURRENTLY)",
        Boolean(waiter && cic),
        waits.map((w) => `${w.wait_event}:${w.query.slice(0, 40)}`).join(" | "),
      );
      if (waiter) {
        // Simulate advisoryLockWaitTimeout firing for the waiter.
        await admin.query("SELECT pg_terminate_backend($1)", [waiter.pid]);
      }
      const [r1, r2] = await both;
      const codes = [r1.code, r2.code].sort();
      check(
        "after waiter timeout, holder completes and waiter exits non-zero",
        codes[0] === 0 && codes[1] !== 0,
        `exits ${r1.code}/${r2.code}`,
      );
      const retry = await runMigrate("contract_c");
      check("waiter retry after holder finishes is a no-op success", retry.code === 0);
    }
    const c = new pg.Client({ connectionString: dbUrl("contract_c") });
    await c.connect();
    const versionsC = await gooseVersions(c);
    check(
      "raced migrations applied exactly once",
      versionsC.length === expectedVersions.length,
      `versions ${versionsC.length}/${expectedVersions.length}`,
    );
    await c.end();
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
    } catch (e) {
      code = e.code;
    }
    await a.query("ROLLBACK");
    ({ rows } = await a.query("SELECT count(*)::int AS n FROM apps WHERE id = $1", [app2]));
    check(
      "unique violation mid-tx (23505) + rollback discards whole tx",
      code === "23505" && rows[0].n === 0,
      `sqlstate=${code}`,
    );
  }

  // 6. Error codes the Go code branches on.
  {
    let fk = null;
    try {
      await a.query(
        "INSERT INTO branches (app_id, name) VALUES ('99999999-9999-4999-8999-999999999999', 'x')",
      );
    } catch (e) {
      fk = e.code;
    }
    check("FK violation surfaces 23503", fk === "23503", `sqlstate=${fk}`);
    observe(
      "restrict violations",
      "Postgres raises 23503 for ON DELETE RESTRICT too; 23001 in Go branches is defensive",
    );
  }

  // 7. Advisory lock contention (session-scoped, dedicated connections).
  {
    const lockId = 823672941; // MigrationLockID
    const c1 = new pg.Client({ connectionString: dbUrl("contract_a") });
    const c2 = new pg.Client({ connectionString: dbUrl("contract_a") });
    await c1.connect();
    await c2.connect();
    const t1 = (await c1.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok;
    const t2 = (await c2.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok;
    check("advisory try-lock: holder wins, contender refused", t1 === true && t2 === false);
    let blockedResolved = false;
    const blocking = c2
      .query("SELECT pg_advisory_lock($1)", [lockId])
      .then(() => (blockedResolved = true));
    await new Promise((res) => setTimeout(res, 300));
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
    const c1 = new pg.Client({ connectionString: dbUrl("contract_a") });
    const c2 = new pg.Client({ connectionString: dbUrl("contract_a") });
    await c1.connect();
    await c2.connect();
    await c1.query("BEGIN");
    await c1.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [branchId]);
    await c2.query("BEGIN");
    let nowait = null;
    try {
      await c2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE NOWAIT", [branchId]);
    } catch (e) {
      nowait = e.code;
    }
    await c2.query("ROLLBACK");
    await c2.query("BEGIN");
    await c2.query("SET LOCAL lock_timeout = '300ms'");
    let timeout = null;
    try {
      await c2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [branchId]);
    } catch (e) {
      timeout = e.code;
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

  // 9. Driver type round-trips (node-postgres defaults).
  // numeric/bytea do not occur in the upstream schema (measured: 0
  // columns); they are exercised on a scratch table because the task
  // and future SQL may need them, and labeled as such.
  {
    await a.query(`CREATE TABLE contract_types (
      id int PRIMARY KEY, i8 bigint, num numeric(38,10),
      ts timestamptz, raw bytea, doc jsonb, flag boolean,
      uid uuid, dbl double precision, txt text)`);
    const big = "9007199254740993"; // 2^53 + 1: not representable as JS number
    await a.query(
      `INSERT INTO contract_types VALUES
       (1, $1, '12345678901234567890.0123456789',
        '2026-12-31T12:00:00.123456+09:00', $2,
        '{"a":[1,2],"b":null}'::jsonb, true,
        '44444444-4444-4444-8444-444444444444', 0.1, 'héllo-✓'),
       (2, '-9223372036854775808', '-0.0000000001',
        '1970-01-01T00:00:00Z', ''::bytea, 'null'::jsonb, false,
        NULL, 'NaN', ''),
       (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
      [big, Buffer.from([0, 1, 255, 0, 128])],
    );
    const { rows } = await a.query("SELECT * FROM contract_types ORDER BY id");
    const [r1, r2, r3] = rows;
    check(
      "int8 beyond 2^53 round-trips exactly (driver returns string)",
      r1.i8 === big && typeof r1.i8 === "string" && r2.i8 === "-9223372036854775808",
      `got ${JSON.stringify(r1.i8)} (${typeof r1.i8})`,
    );
    check(
      "numeric(38,10) exact string round-trip",
      r1.num === "12345678901234567890.0123456789" && r2.num === "-0.0000000001",
      `got ${r1.num}`,
    );
    check(
      "timestamptz -> Date at ms precision (microseconds truncated by JS Date)",
      r1.ts instanceof Date && r1.ts.toISOString() === "2026-12-31T03:00:00.123Z",
      `got ${r1.ts?.toISOString()}`,
    );
    const { rows: tsText } = await a.query(
      "SELECT ts::text AS t FROM contract_types WHERE id = 1",
    );
    observe("timestamptz stored precision", `server text: ${tsText[0].t} (µs preserved server-side)`);
    check(
      "bytea binary (incl. NUL) round-trips as Buffer",
      Buffer.isBuffer(r1.raw) && r1.raw.equals(Buffer.from([0, 1, 255, 0, 128])) &&
        Buffer.isBuffer(r2.raw) && r2.raw.length === 0,
    );
    check(
      "jsonb object vs 'null'::jsonb vs SQL NULL are distinct",
      r1.doc.a[1] === 2 && r1.doc.b === null && r2.doc === null && r3.doc === null,
    );
    const { rows: nullKind } = await a.query(
      `SELECT (doc IS NULL) AS sql_null, (doc = 'null'::jsonb) AS json_null
       FROM contract_types WHERE id IN (2,3) ORDER BY id`,
    );
    check(
      "jsonb null vs SQL NULL distinguishable server-side",
      nullKind[0].sql_null === false && nullKind[0].json_null === true &&
        nullKind[1].sql_null === true,
      "driver maps both to JS null; queries must not conflate them",
    );
    check(
      "bool/uuid/double/text/NULL round-trip",
      r1.flag === true && r2.flag === false &&
        r1.uid === "44444444-4444-4444-8444-444444444444" &&
        r1.dbl === 0.1 && Number.isNaN(r2.dbl) && r1.txt === "héllo-✓" &&
        r3.i8 === null && r3.ts === null && r3.raw === null && r3.flag === null,
    );
    await a.query("DROP TABLE contract_types");
  }

  // 10. Prepared-statement churn on a small pool (direct connection).
  {
    const pool = new pg.Pool({ connectionString: dbUrl("contract_a"), max: 4 });
    let ok = true;
    for (let i = 0; i < 200; i++) {
      const { rows } = await pool.query({
        name: "contract-prepared",
        text: "SELECT $1::bigint AS v",
        values: [String(i)],
      });
      if (rows[0].v !== String(i)) ok = false;
    }
    check("named prepared statement x200 across pool of 4", ok);
    await pool.end();
  }

  await a.end();

  // 11. Transaction-pooler smoke (PgBouncer transaction mode).
  if (!poolerUrl) {
    skip("transaction-pooler smoke", "POOLER_URL not set; no pooler evidence claimed");
  } else {
    const p1 = new pg.Client({ connectionString: poolerUrl });
    const p2 = new pg.Client({ connectionString: poolerUrl });
    await p1.connect();
    await p2.connect();
    const { rows } = await p1.query("SELECT 1::bigint AS v");
    check("pooler: simple query + int8 type", rows[0].v === "1");

    // Transaction atomicity through the pooler.
    const app4 = "55555555-5555-4555-8555-555555555555";
    await p1.query("BEGIN");
    await p1.query("INSERT INTO apps (id, name) VALUES ($1, 'pooler-tx')", [app4]);
    await p1.query("ROLLBACK");
    const after = await p2.query("SELECT count(*)::int AS n FROM apps WHERE id = $1", [app4]);
    check("pooler: tx rollback atomicity", after.rows[0].n === 0);

    // FOR UPDATE contention through the pooler.
    const { rows: br } = await p1.query(
      "SELECT id FROM branches ORDER BY id LIMIT 1",
    );
    if (br.length) {
      await p1.query("BEGIN");
      await p1.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE", [br[0].id]);
      await p2.query("BEGIN");
      let code = null;
      try {
        await p2.query("SELECT id FROM branches WHERE id = $1 FOR UPDATE NOWAIT", [br[0].id]);
      } catch (e) {
        code = e.code;
      }
      await p2.query("ROLLBACK");
      await p1.query("COMMIT");
      check("pooler: FOR UPDATE contention (55P03)", code === "55P03", `sqlstate=${code}`);
    } else {
      skip("pooler: FOR UPDATE contention", "no branch row seeded");
    }

    // Named prepared statements across transactions. PgBouncer >= 1.21
    // supports protocol-level prepared statements when
    // max_prepared_statements > 0; with 0 this fails by design and the
    // driver must not name statements. Assert only when the operator
    // declares support via POOLER_PREPARED=1.
    let preparedOk = true;
    let preparedErr = "";
    try {
      for (let i = 0; i < 50; i++) {
        await p1.query("BEGIN");
        const { rows: pr } = await p1.query({
          name: "contract-pooler-prepared",
          text: "SELECT $1::int AS v",
          values: [i],
        });
        if (pr[0].v !== i) preparedOk = false;
        await p1.query("COMMIT");
      }
    } catch (e) {
      preparedOk = false;
      preparedErr = e.message;
      await p1.query("ROLLBACK").catch(() => {});
    }
    if (process.env.POOLER_PREPARED === "1") {
      check("pooler: named prepared statement x50 across txs", preparedOk, preparedErr);
    } else {
      observe(
        "pooler: named prepared statements",
        preparedOk ? "worked (max_prepared_statements > 0)" : `failed as documented: ${preparedErr}`,
      );
    }

    // Session advisory lock through a transaction pooler: documented
    // unsupported. Demonstrate, do not assert a specific outcome: the
    // lock lives on a pooled server connection, so a second client may
    // be refused or may re-enter on the same server connection.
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

  await admin.end();
  const failed = results.filter((r) => r.status === "FAIL");
  const skipped = results.filter((r) => r.status === "SKIP");
  console.log(
    `\n${results.length - failed.length - skipped.length}/${results.length} checks passed` +
      (skipped.length ? `, ${skipped.length} skipped` : ""),
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
