# Stage 1 (judge-first): status and measurements

Date: 2026-12-31. Upstream pin: `6c8db842db761fffe1c755247623b8df1b59048c`.

## Delivered

- `PORTING.md` — minimal rulebook: structure correspondence, Go-to-TS
  semantics (integers, strings/bytes, JSON, errors, concurrency, context,
  time/UUID, RSA signing, SQL, HTTP), forbidden APIs, budgets, ee clean
  room, judge comparison rules, open questions.
- `scripts/judge/` — golden vectors (rollout bucketing incl. 2,000-device
  bulk assignment masks and uint64 boundaries, RSA PKCS#1 v1.5 signing with
  two test keys, Go `encoding/json` encoder), black-box differential runner
  with absolute protocol assertions per case, mutation self-check, fixture
  integrity checks, and a Go cross-check test
  (`scripts/judge/gocheck/`) that replays the fixtures against the Go
  original in CI.
- `scripts/porting/check-db-contract.mjs` — migration/query/generated-code
  file sets hash-compared recursively against the pin, executable SQL
  baseline extracted from sqlc constants (176/176), inline SQL inventory,
  schema inventory, session-scoped feature inventory.
- Spikes: `docs/porting/spikes/db-connection.md`, `signing.md`,
  `streaming.md` with runnable scripts.
- CI: `.github/workflows/judge.yml` (Node + Bun judge, black-box self-test,
  Go fixture cross-check, DB contract, spikes).

## Measured results (2026-12-31, Node 24.22.1 / Bun 1.4.4)

- Golden checks: 8,424/8,424 on both runtimes.
- Mutations detected: 18/18 (salt separator, comparison operator, empty
  client ID, uint64 conversion order, endianness, signature byte tamper,
  RSA-PSS substitution, JSON HTML escaping, nil-vs-empty, map key order,
  update-salt Number rounding, ignored sign/verify key, int-key numeric
  sort, astral UTF-16 sort, invalid-UTF-8 replacement, `\b`/`\f` long escapes,
  empty RawMessage).
- Black-box self-test: 24/24 cases; identical-wrong targets fail protocol
  assertions, wrong key ID and missing signature fail invariant checks,
  missing targets report NOT RUN (exit 2), never a pass.
- DB contract: migration directory 57/57 files, ClickHouse 4/4, queries
  2/2, generated pgdb 4/4, executable SQL 176/176, inline SQL 6 sites,
  all hash-identical to the pin. Schema: 29 unique tables, 38 indexes,
  32 foreign keys (14 inline), 8 NO TRANSACTION migrations.
- Session-scoped features: advisory locks only on startup/migration paths;
  no LISTEN/NOTIFY, SET SESSION, temp tables, or SQL PREPARE in MIT
  production code. Request path is transaction-pooler compatible by
  inventory; see the spike for the two hidden consumers (pgx prepared
  statement cache, River).
- Signing spike: 10/10 on Node and Bun. WebCrypto rejects PKCS#1 DER;
  a ~20-line dependency-free DER wrap to PKCS#8/SPKI fixes it and produces
  byte-identical signatures.
- Streaming spike: 11/11 on Node (Bun also passes). Multipart byte layout
  reproduced, including Go's duplicate part Content-Type headers.

## Adversarial review

An independent xhigh review reproduced false passes in the first judge
version (absolute assertions absent, three wrong JSON fixtures, multipart
normalization too permissive, key selection undetectable, fixture
shrinkage undetectable, DB gate bypass via non-14-digit migration names,
fail-open authorization contradiction). Those were addressed in a fix
round covered by new mutations/self-tests. Review cost: 205,976 tokens.
Note: the stage-2 adversarial re-review later found further false
passes in the gate harnesses built on this judge (see
`docs/porting/stage2.md`); the gate items below are therefore stated
as local evidence with closure pending, not as closed.

## Remaining stage-1 gate items (block stage 2 fan-out, not this merge)

1. Seeded Go-vs-Go black-box run — **local evidence 2026-12-31;
   closure pending first CI execution and the stage-2 re-review
   second fix round.**
   `scripts/judge/live.mjs` (+ Go `seed/`/`livekit/`) seeds two independent
   databases and local buckets deterministically (fixed ids/UUIDs/row and
   object timestamps, fixture signing keys `main` + `secondary` sealed via
   the production key-store path, fixed public `BASE_URL`, per-process
   caches, telemetry/device check-in disabled), proves the seeds identical
   (bucket objects exactly; DB rows modulo the complete
   seed-normalization exclusion list below), boots two Go servers and runs the
   frozen 24-case sequence, then repeats from fresh state requiring
   identical per-case results (verdict, HTTP status, boundary-normalized
   body digest). Local evidence (Go 1.26.0, Postgres 16.4): 24/24 both
   cycles, identical results; negative controls red (mutated absolute
   expectations → protocol diffs, swapped key registry → invariant diffs).
   Every absolute expectation derived from handler code matched the live
   server (405 empty body, 204 headers, mux 404, duplicate part
   Content-Type, signature keyids); one was tightened from live evidence —
   the 204 case now pins `Content-Type: text/plain; charset=utf-8`, set by
   `http.Error` before `WriteHeader(204)` and kept by net/http while the
   body is suppressed. Wired into CI as the `live-judge` job
   (Postgres 16-alpine service), **not yet executed in CI**; the port
   replaces one Go instance when it exists. Limits: local bucket
   storage only; all evidence above is a local run.
   Seed-normalization exclusions (complete list — every other value
   in every table is compared exactly; excluded values are replaced
   by shape-checked markers, so the value itself is not compared):
   (i) sealed signing keys in `apps` (main + additional keys) are
   compared by SHA-256 of the *decrypted* PEM, not by ciphertext;
   (ii) `users` rows: `id`, `password_hash`, `created_at`,
   `updated_at`, `last_connected_at` (email, admin/enabled flags and
   session version compare exactly); (iii) `server_instance` rows
   created at boot: `id`, `instance_id`, `created_at`, `updated_at`,
   `last_seen_at`, `heartbeat_at`; (iv) River bookkeeping tables
   (`river_leader`, `river_migration`, `river_queue`, `river_job`,
   `river_notification`): `created_at`, `updated_at`, `elected_at`,
   `expires_at`, `paused_at`, `scheduled_at`, `attempted_at`,
   `finalized_at`, and `leader_id` (names, versions, lines, metadata
   and pause state compare exactly). The same normalization applies
   to the post-boot snapshot comparison.
2. Stateful judge sequences with negative controls — **local
   evidence 2026-12-31; closure pending first CI execution and the
   stage-2 re-review second fix round.** DB rows and bucket objects
   compared per step.
   (a) Rollout promotion failure rolls back (`scripts/judge/stateful/`):
   trigger fails the rollout-row delete after the channel repoint executed
   inside the promotion transaction; state byte-identical afterwards, then
   promotion succeeds once the fault is removed (exactly the channel and
   rollout tables change). Per-update rollout finish judged the same way
   across both platform rows. Negative control: simulated partial
   promotion is detected by the same comparison.
   (b) Transient publish failure, exercised at two distinct points:
   a staged-acceptance failure (a directory where the accepted
   `expoConfig.json` belongs, so `AcceptUploads` cannot copy the
   staged file into place) and the deployment service's
   verification-failure branch (unreadable `expoConfig.json`
   classifies `ErrExpoConfigUnreadable`). In the acceptance case
   state is not untouched:
   exactly one accepted object (`metadata.json`) appears in the
   bucket and `runtime_versions.updated_at` may move; both are
   pinned exactly, every staged upload is retained byte-identical,
   and the update stays invisible through the real manifest-serving
   read path (`GetLatestUpdateForClient` over the cached rollout
   envelope, checked cached and after cache clear — not the separate
   repository `GetLatestUpdate`). A premature-check mutation proves
   the invisibility assertion can go red; retry after recovery
   publishes the same staged upload and invalidates the cached
   envelope.
   (c) Unauthorized publish, zero side effects (`live.mjs`): 25
   attempts — 5 routes (`requestUploadUrl`/`markUpdateAsUploaded`/
   `rollback`/`republish`/`uploadLocalFile`) x 5 bad credential
   kinds (none, wrong, revoked, other app's key, valid key on the
   other app's path), each attempt individually bracketed by its own
   snapshot — all answer 401 with zero DB-row (all public tables)
   and zero bucket-object change; valid key + garbage upload token
   answers 403 (guard cannot resolve a branch from the token —
   observed live, not the handler's 400) and changes only the key's
   own `last_used_at` auth touch, checked field by field.
   Authorized control publishes end-to-end and becomes the served
   manifest, proving the snapshot comparison can go red. Limits: one
   transient sentinel exercised (`ErrExpoConfigUnreadable`);
   telemetry/device check-in writes disabled and out of scope.
3. Postgres-backed verification — **local evidence 2026-12-31;
   closure pending first CI execution and the stage-2 re-review
   second fix round** (`scripts/porting/postgres-contract/`, CI
   `.github/workflows/postgres-contract.yml` wired but not yet run):
   apply + replay, catalog
   snapshot, seeded upgrade, rollback, lock contention, driver type
   round-trips, transaction-pooler checks — 53/53 in the round-1
   local run on PG 16.4 +
   PgBouncer 1.22 after D4-review strengthening (exact applied sets
   asserted after both concurrent-migration race outcomes,
   blocker-graph deadlock proof, compelled pooler backend
   reassignment, ownership-checked disposable databases; mutation
   controls run locally and red — they are not committed as a
   suite, and not every review mutation was re-executed).
   Measured upstream defect: concurrent migrators
   deadlock (blocking advisory lock vs CREATE INDEX CONCURRENTLY);
   the harness simulates the 5-minute lock timeout by terminating
   the waiter's backend rather than observing it fire; see
   `docs/porting/spikes/db-connection.md` §7. Supavisor/Hyperdrive
   deployed smokes remain runtime-stage verification.
4. Edge streaming proof: bounded-memory hashing strategy **designed and
   locally measured 2026-12-31, not decided** (PORTING.md D-9
   unresolved) (`docs/porting/spikes/streaming-bounded-memory.md`,
   `scripts/porting/spike-bounded-hash.mjs`: pure-TS incremental
   SHA-256+MD5, 11/11 checks incl. pre-aborted/stalled abort
   rejection and bounded abort latency on a 12 MiB chunk; the RSS
   delta is a historical local measurement, not an enforced bound —
   no test asserts a memory ceiling). Real HTTP-to-storage path with slow consumers,
   cancellation, and peak-memory measurement per deployed edge runtime
   is still unproven. Edge feasibility stays explicitly unresolved
   until then.

## Effort measurements (pilot-gate input)

- Wall clock: ~50 minutes for three parallel implementation shards plus
  two fix shards and integration (2026-12-31 18:27–19:20 KST approx.).
- Codex: one xhigh adversarial review, 205,976 tokens. Weekly quota
  percentage could not be read from the TUI; implementation stayed on
  Muse and Codex was used only for the D4 review.
- Rework: one full review-fix round; 13 must-fix findings, 11 fixed in
  this stage, 2 converted to the gate items above (stateful sequences,
  live Go baseline) plus Postgres and streaming proofs.
