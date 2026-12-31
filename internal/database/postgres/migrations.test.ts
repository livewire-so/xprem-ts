// Judge tests for the migration runner: goose SQL parsing
// (NO TRANSACTION, StatementBegin function bodies, dollar
// quoting), version-table bookkeeping, WithAllowMissing, the
// D-5 segment locking shape, and re-run idempotence, over a fake
// Executor that models goose_db_version and advisory locks.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyMigrations,
  parseGooseSqlMigration,
  type MigrationUnit,
} from "./migrations.ts";
import type { Executor, QueryResult } from "./pgdb/runtime.ts";

class FakeMigrationDb implements Executor {
  versionRows: { version: bigint; applied: boolean }[] = [];
  tableExists = false;
  lockHeld = false;
  executed: string[] = [];
  failOn: string | null = null;

  async query(text: string, params: unknown[]): Promise<QueryResult> {
    if (text.startsWith("SET LOCAL lock_timeout")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("pg_advisory_xact_lock")) {
      if (this.lockHeld) {
        throw new Error("lock contention in fake: unexpected re-entry");
      }
      this.lockHeld = true;
      this.executed.push("LOCK");
      return { rows: [[null]], rowCount: 1 };
    }
    if (text.includes("pg_tables")) {
      return { rows: [[this.tableExists]], rowCount: 1 };
    }
    if (text.startsWith("CREATE TABLE goose_db_version")) {
      this.tableExists = true;
      this.executed.push("CREATE_VERSION_TABLE");
      return { rows: [], rowCount: 0 };
    }
    if (text.startsWith("INSERT INTO goose_db_version")) {
      this.versionRows.push({
        version: BigInt(params[0] as string),
        applied: params[1] as boolean,
      });
      this.executed.push(`VERSION ${params[0]}`);
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith("SELECT version_id")) {
      const rows = [...this.versionRows]
        .reverse()
        .map((row) => [row.version.toString(), row.applied]);
      return { rows, rowCount: rows.length };
    }
    if (this.failOn !== null && text.includes(this.failOn)) {
      throw new Error("syntax error at or near");
    }
    this.executed.push(text.trim().slice(0, 60));
    return { rows: [], rowCount: 0 };
  }

  async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    const heldBefore = this.lockHeld;
    try {
      return await fn(this);
    } finally {
      if (!heldBefore && this.lockHeld) {
        this.lockHeld = false;
        this.executed.push("UNLOCK");
      }
    }
  }
}

const ctx = new AbortController().signal;

function unit(
  version: bigint,
  transactional: boolean,
  onUp?: (db: FakeMigrationDb) => void,
  db?: FakeMigrationDb,
): MigrationUnit {
  return {
    version,
    name: `${version}_test.go`,
    transactional,
    up: async () => {
      if (db && onUp) onUp(db);
      db?.executed.push(`UP ${version}`);
    },
  };
}

test("parseGooseSqlMigration: NO TRANSACTION and statement splitting", async () => {
  const content = `-- +goose NO TRANSACTION
-- +goose Up
CREATE INDEX CONCURRENTLY idx ON t (c);
CREATE TABLE u (note text DEFAULT ';');
-- +goose Down
DROP INDEX idx;
`;
  const parsed = parseGooseSqlMigration(
    "20260723140000_updates_uuid_index.sql",
    content,
  );
  assert.equal(parsed.version, 20260723140000n);
  assert.equal(parsed.transactional, false);
  const db = new FakeMigrationDb();
  await parsed.up(ctx, db);
  assert.equal(db.executed.length, 2);
  assert.ok(db.executed[0].includes("CREATE INDEX CONCURRENTLY"));
});

test("parseGooseSqlMigration: StatementBegin keeps function body whole", async () => {
  const content = `-- +goose Up
-- +goose StatementBegin
CREATE FUNCTION f() RETURNS trigger AS $$
BEGIN
  INSERT INTO t VALUES (1);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- +goose StatementEnd
CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();
-- +goose Down
DROP TRIGGER trg;
`;
  const parsed = parseGooseSqlMigration("20260724170000_x.sql", content);
  assert.equal(parsed.transactional, true);
  const db = new FakeMigrationDb();
  await parsed.up(ctx, db);
  assert.equal(db.executed.length, 2);
  assert.ok(db.executed[0].includes("CREATE FUNCTION"));
  assert.ok(db.executed[1].includes("CREATE TRIGGER"));
});

test("parseGooseSqlMigration rejects files without version or Up", () => {
  assert.throws(() => parseGooseSqlMigration("x.sql", "-- +goose Up\nSELECT 1;"));
  assert.throws(() =>
    parseGooseSqlMigration("20260101000000_x.sql", "SELECT 1;"),
  );
});

test("parseGooseSqlMigration: NO TRANSACTION mentions are not annotations", () => {
  // Mentioned in a comment, quoted in a string, and quoted inside
  // a block comment: none is the exact annotation line before Up,
  // so the migration stays transactional.
  const mentioned = parseGooseSqlMigration(
    "20260101000001_x.sql",
    "-- note: +goose NO TRANSACTION is not used here\n" +
      "-- +goose Up\nSELECT '-- +goose NO TRANSACTION';\n" +
      "-- +goose Down\nSELECT 1;\n",
  );
  assert.equal(mentioned.transactional, true);
  const blockQuoted = parseGooseSqlMigration(
    "20260101000002_x.sql",
    "/*\n-- +goose NO TRANSACTION\n*/\n-- +goose Up\nSELECT 1;\n",
  );
  assert.equal(blockQuoted.transactional, true);
  // The exact annotation after Up is ambiguous with quoted text:
  // fail closed instead of guessing.
  assert.throws(
    () =>
      parseGooseSqlMigration(
        "20260101000003_x.sql",
        "-- +goose Up\n-- +goose NO TRANSACTION\nSELECT 1;\n",
      ),
    /NO TRANSACTION after the Up section/,
  );
});

test("parseGooseSqlMigration: Down before Up and duplicate sections rejected", () => {
  assert.throws(
    () =>
      parseGooseSqlMigration(
        "20260101000001_x.sql",
        "-- +goose Down\nSELECT 1;\n-- +goose Up\nSELECT 2;\n",
      ),
    /Down section before Up/,
  );
  assert.throws(
    () =>
      parseGooseSqlMigration(
        "20260101000001_x.sql",
        "-- +goose Up\nSELECT 1;\n-- +goose Up\nSELECT 2;\n",
      ),
    /duplicate goose Up/,
  );
});

test("parseGooseSqlMigration: nested block comments keep semicolons inside", async () => {
  // PostgreSQL block comments nest: the first */ closes only the
  // inner comment, so both semicolons before the outer */ are
  // comment text, not statement boundaries.
  const parsed = parseGooseSqlMigration(
    "20260101000001_x.sql",
    "-- +goose Up\n" +
      "/* outer /* inner ; */ still comment ; */\n" +
      "CREATE TABLE t (id int);\nSELECT 2;\n",
  );
  const db = new FakeMigrationDb();
  await parsed.up(ctx, db);
  assert.equal(db.executed.length, 2);
  assert.ok(db.executed[0].includes("CREATE TABLE t"));
  assert.ok(db.executed[1].includes("SELECT 2"));
});

test("applyMigrations: order, bookkeeping, re-run no-op", async () => {
  const db = new FakeMigrationDb();
  const units = [
    unit(20260101000002n, true, undefined, db),
    unit(20260101000001n, true, undefined, db),
  ];
  const applied = await applyMigrations(ctx, db, units);
  assert.deepEqual(applied, [20260101000001n, 20260101000002n]);
  // Initial version 0 row, then one row per migration, in order.
  assert.deepEqual(
    db.versionRows.map((row) => row.version),
    [0n, 20260101000001n, 20260101000002n],
  );
  const again = await applyMigrations(ctx, db, units);
  assert.deepEqual(again, []);
});

test("applyMigrations: WithAllowMissing applies below the recorded max", async () => {
  const db = new FakeMigrationDb();
  db.tableExists = true;
  db.versionRows = [
    { version: 0n, applied: true },
    { version: 20260101000005n, applied: true },
  ];
  const applied = await applyMigrations(ctx, db, [
    unit(20260101000003n, true, undefined, db),
    unit(20260101000005n, true, undefined, db),
  ]);
  assert.deepEqual(applied, [20260101000003n]);
});

test("applyMigrations: NO TRANSACTION segment runs unlocked (D-5)", async () => {
  const db = new FakeMigrationDb();
  let lockDuringNoTx: boolean | null = null;
  let lockDuringTx: boolean | null = null;
  const units = [
    unit(20260101000001n, true, (fake) => {
      lockDuringTx = fake.lockHeld;
    }, db),
    unit(20260101000002n, false, (fake) => {
      lockDuringNoTx = fake.lockHeld;
    }, db),
    unit(20260101000003n, true, undefined, db),
  ];
  await applyMigrations(ctx, db, units);
  assert.equal(lockDuringTx, true);
  assert.equal(lockDuringNoTx, false);
  assert.deepEqual(
    db.versionRows.map((row) => row.version),
    [0n, 20260101000001n, 20260101000002n, 20260101000003n],
  );
});

test("applyMigrations: NO TRANSACTION version row is recorded inside the lock", async () => {
  const db = new FakeMigrationDb();
  const applied = await applyMigrations(ctx, db, [
    unit(20260101000001n, false, undefined, db),
  ]);
  assert.deepEqual(applied, [20260101000001n]);
  // The unlocked segment is bracketed by locked re-checks; the
  // version insert itself happens between LOCK and UNLOCK.
  const upAt = db.executed.indexOf("UP 20260101000001");
  const versionAt = db.executed.indexOf("VERSION 20260101000001");
  assert.ok(upAt !== -1 && versionAt > upAt);
  assert.equal(db.executed[versionAt - 1], "LOCK");
  assert.equal(db.executed[versionAt + 1], "UNLOCK");
});

test("applyMigrations: racing NO TRANSACTION recording leaves no duplicate row", async () => {
  const db = new FakeMigrationDb();
  // A racing runner records the version while our segment runs
  // unlocked; the locked re-check before inserting must see it
  // and skip the duplicate bookkeeping row.
  const applied = await applyMigrations(ctx, db, [
    unit(
      20260101000001n,
      false,
      (fake) => {
        fake.versionRows.push({ version: 20260101000001n, applied: true });
      },
      db,
    ),
  ]);
  assert.deepEqual(applied, []);
  assert.deepEqual(
    db.versionRows.map((row) => row.version),
    [0n, 20260101000001n],
  );
});

test("applyMigrations: duplicate versions are refused", async () => {
  const db = new FakeMigrationDb();
  await assert.rejects(
    () =>
      applyMigrations(ctx, db, [
        unit(20260101000001n, true),
        unit(20260101000001n, false),
      ]),
    /duplicate migration version/,
  );
});

test("SQL statement failure carries goose's error shape", async () => {
  const db = new FakeMigrationDb();
  db.failOn = "CREATE TABLE broken";
  const parsed = parseGooseSqlMigration(
    "20260101000001_broken.sql",
    "-- +goose Up\nCREATE TABLE broken (id int);\n",
  );
  await assert.rejects(
    () => applyMigrations(ctx, db, [parsed]),
    /failed to execute SQL query "CREATE TABLE broken \(id int\);": syntax error/,
  );
  // The failed migration recorded no version row.
  assert.deepEqual(
    db.versionRows.map((row) => row.version),
    [0n],
  );
});
