# Spike: DB connection paths, transaction poolers, session semantics

Stage 1 runtime-risk spike. Measured 2026-12-31 against upstream pin
`6c8db842db76` by `scripts/porting/check-db-contract.mjs` (deterministic,
re-runnable). Claims are tagged **[measured]** (this repo / script output),
**[docs]** (official documentation, URL + check date), or **[estimate]**
(reasoning not yet verified against a live database — this environment has
no Postgres, so every live-behavior claim below is a CI case to run, not a
result).

## 1. Contract baseline [measured]

`node scripts/porting/check-db-contract.mjs` exit 0:

| Set | Pin | Tree | Hash-matched |
|---|---|---|---|
| Postgres migrations directory (whole, recursive) | 57 | 57 | 57 |
| ClickHouse migrations directory (whole, recursive) | 4 | 4 | 4 |
| SQL queries directory (whole, recursive) | 2 | 2 | 2 |
| sqlc generated directory `pgdb/` (whole, recursive) | 4 | 4 | 4 |
| Support files (migration runners, `sqlc.yaml`) | 3 | 3 | 3 |
| Executed SQL (sqlc-generated query constants) | 176 | 176 | 176 |
| Inline SQL literals (MIT production Go, outside `pgdb/`) | 6 | 6 | 6 |

- The gate compares **complete recursive directory file sets**, with no
  filename filter. An earlier version matched only 14-digit timestamp
  prefixes; that was a bypass — goose accepts numeric prefixes of any
  length, the Postgres runner embeds `migrations/*` and runs
  `goose.WithAllowMissing()`, so an added `123_extra.sql` would execute
  while the gate stayed green (mutation-verified: adding that file, or
  a nested file under `queries/`, now fails the gate). Postgres
  migrations are **52 numbered files** (49 SQL + 3 Go) inside a
  57-file directory (plus `engine.go` and 4 test files); planning
  documents that say "57 migrations" should say 52 migrations, 57
  directory files.
- Source SQL and executed SQL are separate baselines: `sqlc.arg(name)`
  in `queries/*.sql` becomes `$n` in the generated constants, so the
  executed text is extracted from `pgdb/*.sql.go` and hash-compared per
  query (176/176). Inline SQL outside the generated layer is likewise
  inventoried and compared: 6 literals — the 4 advisory-lock statements
  in `internal/database/postgres/advisory_lock.go` and the seed-admin
  `SELECT COUNT(*)`/`INSERT INTO users` in the seed migration.
- sqlc queries: **176** (`-- name:` count across both query files).
- Schema inventory (migration SQL, Up direction only, **comments
  stripped before counting**): 30 `CREATE TABLE` statements over
  **29 unique tables** (`enterprise_license` is created, dropped, and
  recreated), 1 `DROP TABLE`, **38 indexes** (2 unique), 7
  `ADD CONSTRAINT`, 31 `PRIMARY KEY`, **32 foreign keys** (counted via
  `REFERENCES`, of which 14 are column-inline `REFERENCES` with no
  `FOREIGN KEY` clause), 4 `UNIQUE(...)`, 14 `CHECK(...)`. An earlier
  count (41 indexes / 36 PK / 20 FK / 5 unique) counted DDL mentioned
  in comments and missed inline `REFERENCES`; it is superseded. This
  is a text inventory, not a catalog diff; the catalog-level check
  belongs in CI Postgres (section 5).
- **8 Postgres migrations carry `-- +goose NO TRANSACTION`** (the gate
  lists them; concurrent-index migrations). Any TS migration runner
  must honor the annotation per file — never wrap those migrations, or
  the whole run, in a transaction — and preserve goose's
  per-migration transaction default, version bookkeeping, and
  `WithAllowMissing` out-of-order application for the rest. A runner
  that cannot express this must not run migrations (PORTING.md §10).
- Any path/hash/SQL drift vs the pin exits non-zero. `--pin <ref>`
  moves the baseline at upstream sync; `--strict-session` additionally
  fails on production session-scoped sites.

## 2. Session-scoped feature inventory [measured]

Scanned 414 MIT `.go`/`.sql` files under `internal/`, `cmd/`, `config/`,
`test/`; `ee/` excluded at any depth and never read. Production =
non-test, non-generated (`pgdb/`).

| Category | Production | Test | Generated | Sites |
|---|---|---|---|---|
| session advisory lock (`pg_advisory_lock`/`pg_try_advisory_lock` + unlock) | 4 | 1 | 0 | `internal/database/postgres/advisory_lock.go:42,50,84,101` |
| advisory-lock helpers (definitions + callers) | 4 | 0 | 0 | definitions `advisory_lock.go:35,74`; callers `internal/database/postgres/migrations.go:28`, `internal/jobs/client.go:65` |
| pool pin / dedicated connection | 2 | 0 | 0 | `advisory_lock.go:36` (`pgx.ConnectConfig`), `:79` (`pool.Acquire`) |
| job-queue client (River) | 2 | 0 | 0 | `internal/jobs/client.go:61,74` |
| tx boundary (`WithTx`/`Begin`) | 5 | 0 | 1 | `internal/database/database.go:133,134`; callers in rollout, refresh-token, infra migration |
| row lock (`FOR UPDATE`) | 4 | 0 | 4 | `queries/queries.sql:674,703,725,1461` |
| **zero findings** | 0 | 0 | 0 | `LISTEN`/`NOTIFY`/`pg_notify`, `SET LOCAL`/`SET SESSION`/`SET ROLE`, `SET search_path`, temp tables, SQL-level `PREPARE`/`DEALLOCATE`, `WITH HOLD` cursors, driver prepared-statement config, `pg_advisory_xact_lock` |

Reading of the inventory:

1. **The only session-scoped mechanism in MIT production code is the
   session advisory lock**, and it is already written defensively:
   `AcquireAdvisoryLock` opens a dedicated connection outside the pool
   (migration + River-migration callers only — both are startup/release
   paths, not request paths), and `TryAdvisoryLock` pins one pooled
   connection for the whole job and destroys it if unlock fails.
   `TryAdvisoryLock` has **no MIT caller**; its callers, if any, are on
   the excluded side of the license boundary, so the port must treat the
   helper itself as the contract. Lock IDs for audit export and health
   jobs are declared in the same block (`advisory_lock.go:16-23`), which
   implies excluded-side callers exist upstream.
2. **No `LISTEN`/`NOTIFY`, `SET`, temp table, or cursor state in MIT
   code.** The request path is session-stateless: single statements plus
   three explicit `WithTx` call sites and `FOR UPDATE` row locks that
   only mean anything inside a transaction. That is the single most
   important fact for pooler compatibility.
3. **Prepared statements are implicit, not configured.** No
   `QueryExecMode`/statement-cache setting exists in the tree, so the Go
   original runs pgx defaults: extended protocol with automatic
   prepare-and-cache per connection **[docs: pgx package documentation,
   https://pkg.go.dev/github.com/jon-whit/pgx/v5 , checked 2026-12-31]**.
   The TS driver choice therefore decides prepared-statement behavior;
   nothing in the SQL text requires it.
4. **River is a hidden session consumer, with its own schema.** The MIT
   tree only constructs the client (`internal/jobs/client.go:74`), but
   River itself uses `LISTEN`/`NOTIFY` for job-fetch wakeup and leader
   election, with a poll-only fallback designed for transaction pooling
   **[docs: https://riverqueue.com/docs/database-drivers , checked
   2026-12-31]**. Grep over this repo cannot see inside the dependency;
   any TS job-queue replacement must be audited the same way. River's
   tables are **not app migrations**: `rivermigrate` creates/migrates
   them at client start under a dedicated advisory lock
   (`internal/jobs/client.go:61-69`), versioned by the library. They
   are excluded from the section 1 schema inventory on purpose and
   must not be recreated by hand in TS. Nor is enqueue transactional:
   `Enqueue` is a plain `riverClient.Insert`, not `InsertTx`
   (`internal/jobs/client.go:111`); callers commit their own state
   first and enqueue after (patch pending row → insert,
   `internal/services/bsdiff_service.go:234`), and publish-time
   sourcemap scheduling is best-effort after the update is marked
   checked (`internal/services/deployment_service.go:373`). The port
   must match that at-least-once, non-atomic semantics, not an
   idealized transactional enqueue Go never had.
5. `database.go` pool config comes straight from env (`DB_URL`,
   `DB_MAX_CONNS`, `DB_MIN_CONNS`, lifetimes) with no pooler-mode
   awareness. Connection-string parameters are part of the config
   compatibility surface.

## 3. What transaction-mode pooling breaks [docs]

- PgBouncer transaction pooling: `SET`/`RESET`, `LISTEN`, `WITH HOLD`
  cursors, SQL-level `PREPARE`/`DEALLOCATE`, temp tables that outlive a
  transaction, and session-level advisory locks are never supported;
  protocol-level prepared plans are supported when
  `max_prepared_statements` is non-zero (default 200 since 1.24)
  **[docs: https://www.pgbouncer.org/features.html and
  https://www.pgbouncer.org/config.html , checked 2026-12-31]**.
- Supabase shared pooler (Supavisor) transaction mode: prepared
  statements unsupported (turn them off per driver, e.g.
  `prepare: false` for Postgres.js), `with hold` cursors, session state
  (`set`/`reset`, session advisory locks, `listen`/`notify`, temp
  tables), and query pipelining are lost between transactions; session
  mode and direct connections support all of them
  **[docs: https://supabase.com/docs/guides/database/connecting-to-postgres
  , checked 2026-12-31]**. Postgres.js pipelines by default and, per the
  same docs family, has no working switch to disable it in combination
  with `sql.begin()` **[docs:
  https://supabase.com/docs/guides/database/postgres-js , checked
  2026-12-31]** — a concrete driver-selection hazard, see section 4.
- Cloudflare Hyperdrive pools in transaction mode; `SET` applies only
  for the transaction/query and is reset on return to the pool;
  transaction-level advisory locks (`pg_advisory_xact_lock` family) are
  supported inside explicit transactions, session-level advisory locks
  are explicitly unsupported; named prepared statements are supported as
  implemented by Postgres.js and node-postgres. Query caching does not
  invalidate on writes, so read-after-write needs a cache-disabled
  configuration **[docs:
  https://developers.cloudflare.com/hyperdrive/concepts/how-hyperdrive-works/
  , checked 2026-12-31]**.

## 4. Per-runtime connection path assessment

### Node.js / Bun, direct + own pool
- **[estimate]** No breakage: dedicated connections preserve every
  mechanism in section 2, including startup advisory locks and a
  River-equivalent listener. This is the reference path.
- Risks are driver-semantics, not pooler: type mapping
  (`int8`/`numeric`/`timestamptz`/`bytea`/jsonb/NULL), error codes
  (`23505`, `23503`, `23001` are branched on in `database.go`),
  cancellation actually reaching Postgres, and pool sizing vs
  `DB_MAX_CONNS` compatibility. Bun's Postgres driver compatibility
  (transactions, prepared statements, type mapping) is unmeasured —
  no database was available in this spike.

### Cloudflare Workers + Hyperdrive
- Request path: **[estimate]** compatible. No session state to lose;
  `WithTx` maps to one Hyperdrive transaction; `FOR UPDATE` is
  transaction-scoped. Named prepared statements via Postgres.js /
  node-postgres are supported **[docs, section 3]**.
- Breaks: session advisory locks (unsupported **[docs]**) — but both
  MIT callers are startup/migration paths that must not run in a Worker
  anyway; migrations run from CI/Node against a direct connection.
  `TryAdvisoryLock` semantics (hold across a long job) cannot be
  reproduced; the equivalent is `pg_try_advisory_xact_lock` inside a
  transaction held for the job, which pins a transaction ID — exactly
  what the upstream comment says the session lock exists to avoid — or a
  lease row. Decision needed before any excluded-side-equivalent job is
  ported.
- Query cache must start disabled **[estimate, from docs behavior]**:
  rollout/rollback/key-revocation reads are read-after-write sensitive.
- Hyperdrive in front of a Supabase transaction pooler would double-pool;
  baseline is Hyperdrive → direct connection, per plan. IPv6/IPv4
  reachability of the direct endpoint from Hyperdrive is unverified.

### Vercel Functions (Node runtime) + pooler
- **[estimate]** Same shape as Workers: request path compatible with a
  transaction pooler if prepared statements are off (Supavisor) or
  tracked (PgBouncer ≥1.21 with `max_prepared_statements > 0`)
  **[docs, section 3]**. Supabase documents a Vercel-specific pooler
  workaround suffix for the connection URI **[docs:
  https://supabase.com/docs/guides/database/connecting-to-postgres/serverless-drivers
  , checked 2026-12-31]** — its necessity must be re-verified at
  implementation time, not baked in blindly.
- Breaks: session advisory locks and any listener; long jobs do not
  belong in Functions. Pool-per-instance multiplication: cap driver pool
  at 1 per warm instance per Supabase serverless guidance **[docs,
  section 3]** and let the pooler multiplex.
- Edge runtime: no raw TCP assumption; treat as out of scope until the
  Node-runtime path is proven.

### Supabase Edge Functions (Deno)
- Deno Postgres driver and Postgres.js are both documented options, over
  the transaction pooler for transient connections **[docs:
  https://supabase.com/docs/guides/functions/connect-to-postgres and
  https://supabase.com/docs/guides/database/connecting-to-postgres/serverless-drivers
  , checked 2026-12-31]**.
- Breaks: same transaction-mode list. Plus the Postgres.js pipelining
  hazard (section 3) applies on every runtime that pairs Postgres.js
  with Supavisor transaction mode — driver choice (Deno Postgres vs
  Postgres.js vs node-postgres via `npm:`) is a spike of its own with a
  live pooler.
- **[estimate]** Advisory-lock startup paths and migrations never run
  here; job execution needs an external scheduler plus lease semantics.

## 5. Verification cases for CI Postgres (not run in this spike)

Run each against: direct connection, PgBouncer transaction mode,
Supavisor transaction mode (or a faithful stand-in), Hyperdrive
(deployed smoke only). A case that passes direct but fails pooled is a
connection-path defect, never a reason to edit SQL silently.

1. Apply all 52 Postgres migrations to an empty database; re-run
   (idempotent no-op); catalog diff (`pg_catalog`: tables, columns,
   types, defaults, constraints, indexes) vs the Go-applied schema —
   difference must be empty.
2. Migration concurrency: two runners race; exactly one applies, the
   other blocks on the advisory lock then no-ops. Repeat with the lock
   taken through each pooler to demonstrate the failure mode explicitly.
3. `WithTx` atomicity: error mid-callback rolls back all statements;
   commit-then-connection-drop leaves either all or nothing, and the
   caller-visible error distinguishes unknown-commit.
4. `FOR UPDATE` contention: two concurrent transactions on the admin-row
   lock serialize; the last-admin invariant holds under parallel
   demotion attempts.
5. Prepared-statement behavior per driver × pooler: 1,000 executions of
   the hottest queries across forced connection churn; zero
   "prepared statement does not exist", and statement-cache eviction
   (176 queries > small cache caps) stays correct.
6. Type-mapping round trips for every column type in the 29 tables,
   including `int8` beyond 2^53, `numeric`, `timestamptz` precision,
   `bytea`, jsonb (`updates.asset_mapping`), arrays, NULL vs zero.
7. Error-code mapping: unique/FK/restrict violations surface the same
   SQLSTATEs the Go code branches on (`23505`/`23503`/`23001`).
8. Cancellation: abort a long query via `AbortSignal`; backend query
   actually cancels (`pg_stat_activity`), connection returns reusable.
9. Session-state leakage probe: `SET` in one request must not be visible
   in the next request on any pooled path (guards future code, since
   current MIT code sets nothing).
10. Advisory-lock lease replacement (if adopted): holder crash releases
    within the lease bound; two contenders never both hold.
11. Job queue (matching Go's non-transactional semantics, section 2.4):
    enqueue failure after publish does not roll back the publish;
    duplicate enqueue is skipped as already-running; worker fetch
    works poll-only through a transaction pooler; duplicate execution
    after worker kill is idempotent; River-schema migration runs under
    its own lock and is not part of the app migration set. Also: the
    8 NO TRANSACTION migrations apply without a wrapping transaction
    (concurrent index builds succeed), and an out-of-order
    (lower-version) migration is applied under `WithAllowMissing`
    semantics.
12. Read-after-write: publish → immediate manifest read on the same
    path returns the new update (Hyperdrive cache disabled proof).
13. Pool exhaustion: saturate the pooler; requests queue with bounded
    latency and timeouts surface as errors, not hangs.
14. Go/TS mixed operation on one database: Go publish → TS serve,
    TS publish → Go serve, concurrent rollout change + rollback.

## 6. Open questions

1. Driver selection per runtime (Postgres.js vs node-postgres vs Deno
   Postgres vs Bun native) — blocked on the pipelining hazard and
   prepared-statement behavior against a live Supavisor/PgBouncer.
2. `TryAdvisoryLock` replacement semantics on pooled paths (xact lock vs
   lease row vs "run unlocked", which upstream already tolerates in
   stateless wiring) — needs a decision before excluded-side-equivalent
   jobs are in scope.
3. River replacement: is there a maintained TS equivalent with the same
   tables/semantics, or is the queue reimplemented poll-only? (A Node
   River driver appeared in search results but was not verified against
   official sources in this spike.)
4. Hyperdrive → Supabase direct endpoint reachability (IPv6) and whether
   a cache-disabled Hyperdrive config is acceptable latency-wise.
5. Who runs migrations in each deployment shape, and how is the single
   migration runner enforced when Go and TS deployments coexist?
6. Does any deployment need session mode at all, or is
   direct-for-migrations + transaction-pooler-for-requests sufficient
   everywhere?

## 7. Measured: Postgres-backed contract harness (2026-12-31)

Gate 3 is implemented as `scripts/porting/postgres-contract/run.mjs`
(CI: `.github/workflows/postgres-contract.yml`, Postgres 16 service +
transaction-mode PgBouncer, job timeout 15 min). Migrations run
through goose exactly as production does (`migrate/main.go`:
advisory lock, `WithAllowMissing`, NO TRANSACTION honored, and
`migrations.SetEngine` with a real engine + local bucket, so the
asset-mapping backfill actually copies). Everything else goes
through node-postgres. The harness requires an explicit
`CONTRACT_ADMIN_URL` (no default), creates uniquely named databases
exclusively, and drops only its own; without `POOLER_URL` it fails
rather than exiting green (`CONTRACT_ALLOW_NO_POOLER=1` runs the
rest but exits 3, incomplete evidence). Connection URLs reject
dbname/database/host/GUC query overrides (pgx applies them after
the path), every connection verifies the owned database's name+OID
before writing, and cleanup revalidates OID/owner/ownership comment
before dropping. Local run against PostgreSQL 16.4 +
PgBouncer 1.22: **54/54 checks, ~11 s**, plus the committed
mutation self-test (`postgres-contract/selftest.mjs`, 24/24)
(strengthened after two adversarial reviews; the earlier 30/30
run's deadlock, upgrade, prepared/pooler, catalog, and type checks
were shown to admit false passes and have been replaced). Catalog
definitions are stored verbatim; the previous normalization
tokenizer rewrote escaped literals and hung on `$` in identifiers. Covered: fresh apply (52/52 exact
applied set), replay no-op, catalog snapshot vs committed baseline
(30 tables incl. `goose_db_version`, 242 columns, 78 constraints,
76 indexes with validity, 5 triggers, 35 functions, 8 sequences
with properties), seeded upgrade from `20260724120000` with
intermediate version/schema assertions and row values/relationships
verified, backfill copy across `20260913120000`, out-of-order
`WithAllowMissing` application, explicit + error-mid-transaction
rollback, SQLSTATEs 23505/23503 incl. measured ON DELETE RESTRICT,
advisory-lock and `FOR UPDATE` contention (55P03), parameter-bound
driver type round-trips (µs asserted server-side; driver conflates
jsonb `'null'` with SQL NULL — asserted as a stated limit), named
prepared statements on 4 concurrent pool connections (distinct
backend pids), and through the transaction pooler (mode verified
via `SHOW CONFIG`; backend reassignment compelled by occupying the
whole pool): atomicity, `FOR UPDATE` contention, named prepared
statements across a forced backend change.

Findings that change earlier estimates:

- **Concurrent migrators deadlock upstream [measured].** Two runners
  on a fresh DB: the holder reaches a NO TRANSACTION
  `CREATE INDEX CONCURRENTLY`, which waits for every open transaction;
  the waiter's blocking `pg_advisory_lock` is itself an open
  transaction, so each waits for the other (`advisory` vs
  `virtualxid` waits in `pg_stat_activity`). Production resolves it
  only via the 5-minute `advisoryLockWaitTimeout`, after which the
  waiter exits non-zero and the holder completes; a waiter retry is
  then a no-op. `pgtest` already documents this cycle and polls
  `pg_try_advisory_lock`; the production migration lock does not.
  Exactly-once application holds, but "the rest wait then no-op"
  (the `AcquireMigrationLock` comment) is not what happens when the
  holder runs a concurrent-index migration. The harness asserts this
  measured semantics (simulating the timeout by terminating the
  waiter backend, identified by `application_name` in the blocker
  graph) and passes the both-succeed branch if upstream fixes the
  lock; both branches require the exact applied set and catalog
  equality, so two no-op migrators cannot pass. DB code stays unchanged; single-migrator
  enforcement (open question 5) is therefore load-bearing, not
  cosmetic.
- **Session advisory lock through transaction pooling is not just
  unsupported, it is silently wrong [measured]:** a second client
  `pg_try_advisory_lock` returned `true` (re-entered on the same
  pooled server connection) while the first client believed it held
  the lock exclusively.
- **Driver types [measured, node-postgres defaults]:** `int8` returns
  a string (exact beyond 2^53 — the port must not coerce to Number);
  `numeric` returns an exact string; `timestamptz` returns a JS Date
  at millisecond precision while the server preserves microseconds
  (µs are lost client-side); `bytea` returns a Buffer; jsonb `'null'`
  and SQL NULL both map to JS null and are distinguishable only
  server-side. `numeric`/`bytea` occur in zero upstream columns
  (measured); they were exercised on a scratch table.
- **Restrict violations surface as 23503**, not 23001; the Go branch
  on 23001 is defensive.

Still not covered by this harness: Supavisor and Hyperdrive paths
(deployed smoke only), prepared-statement behavior under Supavisor
(where it is unsupported), cancellation reaching the backend,
read-after-write under Hyperdrive caching, pool exhaustion, and
Go/TS mixed operation on one database (section 5 items 5, 8, 12–14
in part). Those remain connection-path verification for the runtime
stages, not gate-3 blockers.
