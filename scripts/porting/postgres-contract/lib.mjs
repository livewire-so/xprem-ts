// Pure helpers for the Postgres contract harness (run.mjs), split out
// so selftest.mjs can exercise them -- including mutation controls
// that reproduce the pre-fix false passes -- without a database.
//
// Findings addressed here (stage-2 re-review): 13 (migration race
// outcome + blocker-session identification + strict loser reason),
// 16 (catalog definitions preserved verbatim), 18 (connection-URL
// identity: no database/host/GUC overrides, ownership revalidation),
// 29 (incomplete evidence never exits green).

// --- Finding 16: catalog definitions verbatim -----------------------
// The previous SQL tokenizer rewrote escaped string literals
// (E'it\'s  public.a' collided with E'it\'s a') and looped forever
// on a bare '$' inside an identifier (SELECT test$1), which also
// starved the harness watchdog. Catalog definitions from pg_get_*def
// are deterministic for a given server version and search_path
// (run.mjs pins search_path for the snapshot), so they are stored
// verbatim: no normalization, no tokenizer, no collision surface.
export function catalogDefinition(s) {
  return s ?? null;
}

// --- Finding 18: connection URL identity ----------------------------
// Both drivers used by this harness apply query parameters AFTER the
// URL path: pgx assigns the path database first, then query settings
// (dbname/database/host/port/user/...), and unrecognized keys become
// runtime GUC settings (search_path, role, options, ...). Rewriting
// only the pathname therefore does not determine which database a
// connection writes to. Fail closed: only known non-identity,
// non-GUC parameters are accepted, duplicates are ambiguous and
// rejected, and the host/user must be explicit in the URL itself
// (no environment or socket defaults to diverge between drivers).
const ALLOWED_QUERY_KEYS = new Set([
  "application_name",
  "channel_binding",
  "connect_timeout",
  "gssencmode",
  "keepalives",
  "keepalives_count",
  "keepalives_idle",
  "keepalives_interval",
  "krbsrvname",
  "load_balance_mode",
  "sslcert",
  "sslkey",
  "sslmode",
  "sslnegotiation",
  "sslpassword",
  "sslrootcert",
  "target_session_attrs",
  "tcp_user_timeout",
]);

export function validateConnectionUrl(raw, label) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") {
    throw new Error(`${label} must use postgres:// or postgresql://, got ${u.protocol}`);
  }
  if (!u.hostname) {
    throw new Error(`${label} must name an explicit host (no socket/env default)`);
  }
  if (!u.username) {
    throw new Error(`${label} must name an explicit user (no env default)`);
  }
  if (u.hash) {
    throw new Error(`${label} must not carry a fragment`);
  }
  if (!/^\/[^/]+$/.test(u.pathname)) {
    throw new Error(`${label} path must be exactly one database name, got ${u.pathname}`);
  }
  const dbName = decodeURIComponent(u.pathname.slice(1));
  if (!dbName || dbName.includes("\0")) {
    throw new Error(`${label} database name is empty or invalid`);
  }
  const seen = new Set();
  for (const key of u.searchParams.keys()) {
    if (seen.has(key)) {
      throw new Error(`${label} repeats query parameter ${key} (ambiguous)`);
    }
    seen.add(key);
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new Error(
        `${label} query parameter ${key} is not allowed: database/host/user ` +
          `overrides and runtime GUC settings would redirect writes away ` +
          `from the database this harness created and verified`,
      );
    }
  }
  return u;
}

export function urlDatabaseName(raw, label) {
  const u = validateConnectionUrl(raw, label);
  return decodeURIComponent(u.pathname.slice(1));
}

// Build the connection URL for a database this run created. The base
// URL is validated first, so no query override can survive; the
// application_name is set explicitly (replacing any base value) so
// every session is attributable to its owner process in
// pg_stat_activity.
export function urlForDatabase(raw, name, applicationName, label = "connection URL") {
  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`database name ${name} is not a harness-generated name`);
  }
  const u = validateConnectionUrl(raw, label);
  u.pathname = `/${name}`;
  if (applicationName) u.searchParams.set("application_name", applicationName);
  else u.searchParams.delete("application_name");
  return u.toString();
}

// Ownership revalidation before destructive cleanup: a database that
// was dropped and replaced under an owned name has a different OID
// and lacks this run's ownership comment; name alone proves nothing.
export function ownershipMatches(recorded, current) {
  return (
    current != null &&
    current.name === recorded.name &&
    String(current.oid) === String(recorded.oid) &&
    String(current.owner) === String(recorded.owner) &&
    current.comment === recorded.comment
  );
}

// --- Finding 13: migration race -------------------------------------
export function exactVersionsMatch(versions, expected) {
  return (
    versions.length === expected.length &&
    versions.every((v, i) => v === expected[i])
  );
}

// The waiter, killed by pg_terminate_backend while blocked in
// pg_advisory_lock, must fail for exactly that reason. A generic
// FATAL / connection reset (auth failure, server restart, network
// drop) is a different failure and must not satisfy the check.
const LOSER_TERMINATION =
  /failed to acquire the migration lock: FATAL: terminating connection due to administrator command \(SQLSTATE 57P01\)/;
export function loserTerminationOk(out) {
  return LOSER_TERMINATION.test(out ?? "");
}

// Identify each migrator's sessions in pg_stat_activity by
// application_name and prove the blocker cycle belongs to two
// distinct migrator processes: waiter (label A) is advisory-blocked
// by the lock session, the CREATE INDEX CONCURRENTLY backend is
// virtualxid-blocked by the waiter, and the lock session and the CIC
// backend belong to the same migrator (label B != A). Any session on
// the raced database that cannot be attributed to one of the two
// migrators makes the evidence ambiguous and returns null.
export function identifyRaceSessions(rows, labels) {
  const labelSet = new Set(labels);
  if (rows.some((r) => !labelSet.has(r.application_name))) return null;
  const blockersOf = (r) => (r.blockers ?? []).map(Number);
  const waiter = rows.find(
    (r) =>
      r.state === "active" &&
      r.query.includes("pg_advisory_lock") &&
      r.wait_event_type === "Lock" &&
      r.wait_event === "advisory",
  );
  if (!waiter) return null;
  const cic = rows.find(
    (r) =>
      r.state === "active" &&
      r.query.includes("CREATE INDEX CONCURRENTLY") &&
      r.wait_event === "virtualxid" &&
      r.application_name !== waiter.application_name &&
      blockersOf(r).includes(Number(waiter.pid)),
  );
  if (!cic) return null;
  const lockSession = rows.find(
    (r) =>
      Number(r.pid) !== Number(cic.pid) &&
      Number(r.pid) !== Number(waiter.pid) &&
      blockersOf(waiter).includes(Number(r.pid)) &&
      r.query.includes("pg_advisory_lock") &&
      r.application_name === cic.application_name,
  );
  if (!lockSession) return null;
  const sessionsByLabel = {};
  for (const label of labels) {
    sessionsByLabel[label] = rows
      .filter((r) => r.application_name === label)
      .map((r) => Number(r.pid));
  }
  return {
    waiter,
    cic,
    lockSession,
    waiterLabel: waiter.application_name,
    holderLabel: cic.application_name,
    sessionsByLabel,
  };
}

// Race outcome gate used for BOTH branches. Two no-op migrators
// exiting 0 against an empty database must fail: exact applied set
// and catalog equality are required after every successful outcome,
// not only on the deadlock branch (the re-review regression).
export function raceOutcomeOk({
  mode,
  resultsByLabel,
  waiterLabel = null,
  holderLabel = null,
  versions,
  expectedVersions,
  catalogMatches,
  maxVersion,
}) {
  if (!exactVersionsMatch(versions, expectedVersions)) return false;
  if (!catalogMatches) return false;
  const migrated = (r) =>
    r != null && r.code === 0 && (r.out ?? "").includes(`MIGRATED version=${maxVersion}`);
  if (mode === "both-succeed") {
    const results = Object.values(resultsByLabel);
    return results.length === 2 && results.every(migrated);
  }
  if (mode === "deadlock-resolved") {
    const holder = resultsByLabel[holderLabel];
    const waiter = resultsByLabel[waiterLabel];
    return (
      migrated(holder) &&
      waiter != null &&
      waiter.code !== 0 &&
      !waiter.timedOut &&
      loserTerminationOk(waiter.out)
    );
  }
  return false;
}

// --- Finding 29: incomplete evidence is never green -----------------
// Exit codes: 0 all checks passed with complete evidence, 1 any
// FAIL, 3 evidence incomplete (a SKIP, e.g. pooler checks opted out
// via CONTRACT_ALLOW_NO_POOLER=1). An opt-out may let the rest of
// the harness run; it must not produce a green exit.
export function exitCodeFor(results) {
  if (results.some((r) => r.status === "FAIL")) return 1;
  if (results.some((r) => r.status === "SKIP")) return 3;
  return 0;
}
