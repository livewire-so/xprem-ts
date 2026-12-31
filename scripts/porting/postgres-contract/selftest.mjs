// Mutation self-test for the Postgres contract harness helpers
// (lib.mjs). No database needed: node scripts/porting/postgres-contract/selftest.mjs
//
// Each section pairs the production helper with a mutant reproducing
// the pre-fix behavior from the stage-2 re-review, and asserts the
// mutant admits the false pass (mutation escapes the old check)
// while the production helper rejects it (mutation goes red). This
// is the committed form of the manual mutation runs the re-review
// found missing for the Postgres harness.

import {
  catalogDefinition,
  exactVersionsMatch,
  exitCodeFor,
  identifyRaceSessions,
  loserTerminationOk,
  ownershipMatches,
  raceOutcomeOk,
  urlForDatabase,
  validateConnectionUrl,
} from "./lib.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

// --- Finding 16: verbatim catalog definitions -----------------------
// Re-review inputs. The old tokenizer collided the first pair and
// hung on the second; verbatim preservation keeps both distinct and
// returns immediately (this process completing is the no-hang proof).
{
  const a = "SELECT E'it\\'s  public.a'";
  const b = "SELECT E'it\\'s a'";
  check(
    "verbatim: E-string literal with escaped quote and public. is preserved, no collision",
    catalogDefinition(a) === a && catalogDefinition(b) === b &&
      catalogDefinition(a) !== catalogDefinition(b),
  );
  const dollar = "SELECT test$1";
  check(
    "verbatim: $ inside identifier returns immediately, unchanged",
    catalogDefinition(dollar) === dollar,
  );
  check("verbatim: null stays null", catalogDefinition(null) === null);

  // Mutant: the pre-fix tokenizer, with an iteration cap so the
  // hang becomes observable instead of blocking this self-test.
  const mutantNorm = (s) => {
    let out = "";
    let i = 0;
    let steps = 0;
    while (i < s.length) {
      if (++steps > 1000) return "<HANG: cursor stopped advancing>";
      const ch = s[i];
      if (ch === "'" || ch === '"') {
        let j = i + 1;
        while (j < s.length) {
          if (s[j] === ch) {
            if (s[j + 1] === ch) { j += 2; continue; }
            j++;
            break;
          }
          j++;
        }
        out += s.slice(i, j);
        i = j;
      } else if (ch === "$" && /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.test(s.slice(i))) {
        const tag = s.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)[0];
        const end = s.indexOf(tag, i + tag.length);
        const j = end === -1 ? s.length : end + tag.length;
        out += s.slice(i, j);
        i = j;
      } else {
        let j = i;
        while (j < s.length && s[j] !== "'" && s[j] !== '"' && s[j] !== "$") j++;
        out += s.slice(i, j)
          .replace(/(?<![A-Za-z0-9_.])public\./g, "")
          .replace(/\s+/g, " ");
        i = j;
      }
    }
    return out.trim();
  };
  check(
    "MUTATION RED (16): old tokenizer collides the E-string pair and hangs on test$1",
    mutantNorm(a) === mutantNorm(b) &&
      mutantNorm(dollar).startsWith("<HANG"),
    `mutant(${JSON.stringify(a)})=${JSON.stringify(mutantNorm(a))}`,
  );
}

// --- Finding 18: URL identity + ownership ---------------------------
{
  const base = "postgres://postgres@127.0.0.1:5432/postgres?sslmode=disable";
  check(
    "url: sslmode accepted; derived URL pins database + application_name",
    urlForDatabase(base, "xprem_contract_x_a", "contract-migrator-m1") ===
      "postgres://postgres@127.0.0.1:5432/xprem_contract_x_a?sslmode=disable&application_name=contract-migrator-m1",
  );
  const rejected = [
    "dbname=evil",
    "database=evil",
    "host=evil.example",
    "port=9999",
    "user=evil",
    "password=evil",
    "options=-csearch_path%3Devil",
    "search_path=evil",
    "role=evil",
    "service=evil",
    "sslmode=disable&sslmode=require", // duplicate: ambiguous
    "DBNAME=evil", // unknown key becomes a runtime GUC setting in pgx
  ];
  check(
    "url: dbname/database/host/port/user/password/options/GUC/duplicate overrides all rejected",
    rejected.every((q) => {
      try {
        validateConnectionUrl(`postgres://postgres@127.0.0.1:5432/postgres?${q}`, "TEST_URL");
        return false;
      } catch {
        return true;
      }
    }),
  );
  check(
    "url: missing host or user rejected (no env/socket default divergence)",
    ["postgres:///postgres", "postgres://127.0.0.1:5432/postgres"].every((raw) => {
      try {
        validateConnectionUrl(raw, "TEST_URL");
        return false;
      } catch {
        return true;
      }
    }),
  );
  // Mutant: pre-fix pathname-only rewrite kept the override, so the
  // derived URL still directed pgx to the attacker's database.
  const mutantDbUrl = (adminUrl, name) => {
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    return u.toString();
  };
  check(
    "MUTATION RED (18): pathname-only rewrite preserves ?dbname=evil; production rejects the base URL",
    mutantDbUrl("postgres://postgres@127.0.0.1:5432/postgres?dbname=evil", "xprem_contract_x_a")
      .includes("dbname=evil"),
  );

  const recorded = { name: "xprem_contract_x_a", oid: 16384, owner: 10, comment: "xprem-contract:run:token" };
  check(
    "ownership: identical oid/owner/comment matches",
    ownershipMatches(recorded, { ...recorded }),
  );
  check(
    "ownership: replaced database (new oid, no comment) and missing database refused",
    !ownershipMatches(recorded, { name: recorded.name, oid: 99999, owner: 10, comment: null }) &&
      !ownershipMatches(recorded, { ...recorded, comment: "xprem-contract:other:token" }) &&
      !ownershipMatches(recorded, null),
  );
  const mutantNameOnly = (rec, cur) => cur != null && cur.name === rec.name;
  check(
    "MUTATION RED (18): name-only cleanup would drop the replaced database",
    mutantNameOnly(recorded, { name: recorded.name, oid: 99999, owner: 10, comment: null }) &&
      !ownershipMatches(recorded, { name: recorded.name, oid: 99999, owner: 10, comment: null }),
  );
}

// --- Finding 13: race outcome, loser reason, session identity -------
{
  const expected = [20260521183047, 20261227120000];
  const maxVersion = expected.at(-1);
  const noop = { code: 0, out: "", timedOut: false };
  const done = { code: 0, out: `MIGRATED version=${maxVersion}\n`, timedOut: false };
  check(
    "race both-succeed: two no-op migrators on an empty database FAIL",
    !raceOutcomeOk({
      mode: "both-succeed",
      resultsByLabel: { m1: noop, m2: noop },
      versions: [], expectedVersions: expected,
      catalogMatches: false, maxVersion,
    }),
  );
  check(
    "race both-succeed: forged MIGRATED lines with empty version set still FAIL",
    !raceOutcomeOk({
      mode: "both-succeed",
      resultsByLabel: { m1: done, m2: done },
      versions: [], expectedVersions: expected,
      catalogMatches: true, maxVersion,
    }),
  );
  check(
    "race both-succeed: exact versions + catalog + both migrated PASS",
    raceOutcomeOk({
      mode: "both-succeed",
      resultsByLabel: { m1: done, m2: done },
      versions: expected, expectedVersions: expected,
      catalogMatches: true, maxVersion,
    }),
  );
  const mutantExitCodesOnly = (r1, r2) => r1.code === 0 && r2.code === 0;
  check(
    "MUTATION RED (13): pre-fix exit-code-only branch passed the no-op pair",
    mutantExitCodesOnly(noop, noop),
  );

  const realLoser =
    "2026/12/31 11:23:14 ❌ [DATABASE] failed to acquire the migration lock: " +
    "FATAL: terminating connection due to administrator command (SQLSTATE 57P01)";
  check("loser reason: real termination output accepted", loserTerminationOk(realLoser));
  check(
    "loser reason: generic FATAL / reset / wrong SQLSTATE rejected",
    !loserTerminationOk("FATAL: password authentication failed") &&
      !loserTerminationOk("connection reset by peer") &&
      !loserTerminationOk("FATAL: terminating connection due to administrator command (SQLSTATE 57P01)") &&
      !loserTerminationOk(realLoser.replace("57P01", "57P03")),
  );
  const mutantLoser = (out) => /terminat|connection.*(closed|reset|lost)|FATAL/i.test(out);
  check(
    "MUTATION RED (13): pre-fix loser regex accepted generic FATAL",
    mutantLoser("FATAL: password authentication failed") &&
      !loserTerminationOk("FATAL: password authentication failed"),
  );
  check(
    "race deadlock-resolved: holder done + strict loser + exact versions PASS; swapped labels FAIL",
    raceOutcomeOk({
      mode: "deadlock-resolved",
      resultsByLabel: {
        holder: done,
        waiter: { code: 1, out: realLoser, timedOut: false },
      },
      waiterLabel: "waiter", holderLabel: "holder",
      versions: expected, expectedVersions: expected,
      catalogMatches: true, maxVersion,
    }) &&
      !raceOutcomeOk({
        mode: "deadlock-resolved",
        resultsByLabel: {
          holder: done,
          waiter: { code: 1, out: realLoser, timedOut: false },
        },
        waiterLabel: "holder", holderLabel: "waiter",
        versions: expected, expectedVersions: expected,
        catalogMatches: true, maxVersion,
      }),
  );
  check(
    "exact versions: duplicates/unapplied-length tricks rejected by set equality",
    exactVersionsMatch(expected, expected) &&
      !exactVersionsMatch([expected[0], expected[0]], expected) &&
      !exactVersionsMatch([...expected, 1], expected),
  );

  const labels = ["contract-migrator-m1", "contract-migrator-m2"];
  const rows = [
    { pid: 101, application_name: labels[0], state: "idle", wait_event_type: "Client", wait_event: "ClientRead", query: "SELECT pg_advisory_lock($1)", blockers: [] },
    { pid: 102, application_name: labels[0], state: "active", wait_event_type: "Lock", wait_event: "virtualxid", query: "CREATE INDEX CONCURRENTLY idx ON t (x)", blockers: [201] },
    { pid: 201, application_name: labels[1], state: "active", wait_event_type: "Lock", wait_event: "advisory", query: "SELECT pg_advisory_lock($1)", blockers: [101] },
    { pid: 202, application_name: labels[1], state: "idle", wait_event_type: "Client", wait_event: "ClientRead", query: "SELECT 1", blockers: [] },
  ];
  const identified = identifyRaceSessions(rows, labels);
  check(
    "blocker graph: waiter/holder migrators identified by application_name, sessions grouped",
    identified?.waiterLabel === labels[1] &&
      identified?.holderLabel === labels[0] &&
      identified?.lockSession.pid === 101 &&
      identified?.cic.pid === 102 &&
      identified?.sessionsByLabel[labels[0]].join(",") === "101,102" &&
      identified?.sessionsByLabel[labels[1]].join(",") === "201,202",
  );
  // Lock session relabeled as the waiter's own migrator: the cycle
  // no longer proves two processes; identification must refuse.
  const swapped = rows.map((r) =>
    r.pid === 101 ? { ...r, application_name: labels[1] } : r);
  check(
    "blocker graph: lock session owned by waiter migrator refused; unattributed session refused",
    identifyRaceSessions(swapped, labels) === null &&
      identifyRaceSessions(
        [...rows, { pid: 301, application_name: "psql", state: "idle", wait_event_type: null, wait_event: null, query: "SELECT 1", blockers: [] }],
        labels,
      ) === null,
  );
}

// --- Finding 29: incomplete evidence exit code ----------------------
{
  check(
    "exit code: all PASS -> 0, any FAIL -> 1, SKIP-only (pooler opt-out) -> 3, FAIL dominates SKIP",
    exitCodeFor([{ status: "PASS" }]) === 0 &&
      exitCodeFor([{ status: "PASS" }, { status: "FAIL" }]) === 1 &&
      exitCodeFor([{ status: "PASS" }, { status: "SKIP" }]) === 3 &&
      exitCodeFor([{ status: "SKIP" }, { status: "FAIL" }]) === 1,
  );
  const mutantExit = (rs) => (rs.some((r) => r.status === "FAIL") ? 1 : 0);
  check(
    "MUTATION RED (29): pre-fix exit was green (0) with pooler evidence skipped",
    mutantExit([{ status: "PASS" }, { status: "SKIP" }]) === 0 &&
      exitCodeFor([{ status: "PASS" }, { status: "SKIP" }]) === 3,
  );
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} self-test checks passed`);
process.exit(failed.length ? 1 : 0);
