# Stage 2 (rulebook + gap inventory) and stage-1 gate closure: status

Date: 2026-12-31. Base: stage 1 merged at `f61ac5c`. Upstream pin:
`6c8db842db761fffe1c755247623b8df1b59048c`.

## Delivered

- `PORTING.md` — finalized rulebook (structure correspondence, Go-to-TS
  semantics, single thrown-typed-error convention, budgets, forbidden
  APIs, ee clean room, judge comparison rules, decision table D-1..D-19
  with unresolved items explicitly marked do-not-decide-arbitrarily).
- `docs/porting/gap-inventory.md` — 30 items measured by grep over MIT Go
  (361 files; ee metadata only): 19 not structurally impossible,
  9 impossible on edge alone but possible in the deployment composition,
  2 intentional divergences (Prometheus runtime metrics, graceful
  shutdown). Absences verified: no `hash/maphash`, production
  `reflect`, cgo, WebSocket, LISTEN/NOTIFY, or `math/rand`.
- `docs/porting/stage3-pilot-selection.md` — shakedown sample: D1 10
  files, D2 8, D3 5, integration 3, portability probes 5, with
  measurement plan. Finding: only 8 production D1 Go files exist, so the
  sample exhausts the population; re-grading (D-19) is required before
  fan-out.
- Stage-1 gates 1-3 closed with live evidence (below); gate 4 designed
  and locally measured, explicitly still open.

## Gate evidence (2026-12-31, local; CI first run pending this PR)

1. Seeded Go-vs-Go black-box: two independent databases/buckets, fixed
   timestamps/URL, fixture keys `main`+`secondary`, isolated caches;
   24/24 cases, two fresh cycles with identical per-case fingerprints
   (status + headers + framing-normalized body). Every absolute
   expectation matched the live server; the 204 `Content-Type` was
   tightened from live evidence. CI `live-judge` job builds the oracle
   from a separate checkout of the upstream pin.
2. Stateful sequences: rollout promotion failure rolls back (channel and
   per-update, both platform rows, order-independent fault injection);
   transient publish-verification failure retains staged uploads, stays
   invisible on the real manifest-serving path, retry publishes;
   unauthorized publish matrix 5 routes x 5 credential kinds = 25
   attempts, zero DB/object diff each. Negative controls are real
   mutations and go red.
3. Postgres contract: 53/53 locally (PG 16.4 + PgBouncer 1.22) —
   migration apply/replay, catalog snapshot (incl. index validity,
   triggers, functions, sequences), seeded upgrade with intermediate
   assertions, production `SetEngine` backfill actually executed,
   out-of-order `WithAllowMissing`, rollback, lock contention,
   parameterized type round-trips, transaction-pooler smoke with
   verified `pool_mode=transaction` and forced backend reassignment.
   Measured upstream defect: concurrent migrators deadlock (blocking
   advisory lock vs `CREATE INDEX CONCURRENTLY`), resolved only by the
   5-minute lock timeout; single-migrator enforcement is load-bearing.
   Supavisor/Hyperdrive deployed smokes remain runtime-stage work.
4. Edge streaming: bounded-memory strategy decided (pure-TS incremental
   SHA-256+MD5 single pass on edge, native `createHash` on Node/Bun,
   128 KiB slices, periodic yield, abort always rejects). Local:
   64 MiB streamed at <=2.4 MiB peak-RSS delta vs 66 MiB buffered,
   abort latency 646 ms -> 14 ms after slicing. Real HTTP-to-storage
   proof per deployed edge runtime remains open (6 items listed in
   `docs/porting/spikes/streaming-bounded-memory.md`).

## Adversarial review

Independent xhigh review (different model family) returned
do-not-merge with 30 findings, including reproduced false passes in the
protocol judge (JSON null bypass, non-canonical signature base64,
unpinned seeded identity, fixture coverage loss, header/digest
normalization holes), authorization assertions, stateful sequences, and
the Postgres harness. All must-fix and should-fix findings were fixed
in three parallel shards, each fix verified by re-running the original
mutation to red. Review cost: 348,817 tokens.

## Effort measurements (pilot-gate input)

- Wall clock: ~2 h for three parallel implementation shards
  (19:28-20:50 KST approx.), plus one review-fix round in three
  parallel shards (~35 min).
- Codex: one xhigh adversarial review, 348,817 tokens. Weekly quota
  percentage still not readable from the TUI; implementation stayed on
  Muse, Codex used only for the D4 review.
- Rework: 30 review findings (19 must-fix), all addressed; notable
  discoveries were the concurrent-migrator deadlock and the
  CPU-bound-hash abort starvation, both now pinned by tests.

## Stage-3 readiness

Pilot selection and measurement plan are fixed. Preconditions recorded
in the selection doc: seed extension for rollout/surf-block integration
cases, D-19 difficulty re-grading before fan-out, and the unresolved
decision items (driver choice, advisory-lock replacement, router
implementation, River replacement, bcrypt, x509 issuance, Redis runtime
availability, graceful shutdown) stay open until their stage.
