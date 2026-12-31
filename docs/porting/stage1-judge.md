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
fail-open authorization contradiction). All of those are fixed above and
covered by new mutations/self-tests. Review cost: 205,976 tokens.

## Remaining stage-1 gate items (block stage 2 fan-out, not this merge)

1. Seeded Go-vs-Go black-box run in CI: independently seeded databases and
   buckets, fixed object timestamps and public URL, fixture signing keys
   (`main` + `secondary`), isolated caches; run twice, require identical
   results. Until then the absolute expectations derived from handler code
   (405 empty body, 204 headers, mux defaults) are unverified against a
   live Go server.
2. Stateful judge sequences with negative controls: rollout promotion
   failure rollback, transient publish-verification failure retaining
   uploads and staying invisible then retrying, unauthorized publish with
   zero side effects. Compare DB rows and object contents per step.
3. ~~Postgres-backed verification in CI~~ **Done 2026-12-31**
   (`scripts/porting/postgres-contract/`, CI
   `.github/workflows/postgres-contract.yml`): apply + replay, catalog
   snapshot, seeded upgrade, rollback, lock contention, driver type
   round-trips, transaction-pooler smoke — 30/30 locally on PG 16.16 +
   PgBouncer 1.22. Measured upstream defect: concurrent migrators
   deadlock (blocking advisory lock vs CREATE INDEX CONCURRENTLY),
   resolved only by the 5-minute lock timeout; see
   `docs/porting/spikes/db-connection.md` §7. Supavisor/Hyperdrive
   deployed smokes remain runtime-stage verification.
4. Edge streaming proof: bounded-memory hashing strategy **designed and
   locally measured 2026-12-31** (`docs/porting/spikes/streaming-bounded-memory.md`,
   `scripts/porting/spike-bounded-hash.mjs`: pure-TS incremental
   SHA-256+MD5, 64 MiB streamed at ≤2.4 MiB peak-RSS delta vs 66 MiB
   buffered). Real HTTP-to-storage path with slow consumers,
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
