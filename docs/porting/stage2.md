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
- Stage-1 gates 1-3 have local live evidence (below) but are **not
  yet closed**: first CI execution is still pending, and the stage-2
  re-review (below) found material false passes that a second fix
  round addresses. Gate closure is claimed only after those fixes
  re-run green locally and the first CI run passes. Gate 4 is
  designed and locally measured, explicitly still open (D-9
  unresolved).

## Gate evidence (2026-12-31, local measurements; CI first run pending)

All figures in this section are local runs on 2026-12-31, not CI
results. The CI jobs are wired but have not executed yet; nothing
here is a CI-verified claim.

1. Seeded Go-vs-Go black-box: two independent databases/buckets, fixed
   timestamps/URL, fixture keys `main`+`secondary`, isolated caches;
   24/24 cases, two fresh cycles with identical per-case fingerprints
   (status + headers + framing-normalized body). Every absolute
   expectation matched the live server; the 204 `Content-Type` was
   tightened from live evidence. The CI `live-judge` job is wired;
   its first execution is pending, so this gate is not closed yet.
2. Stateful sequences: rollout promotion failure rolls back (channel and
   per-update, both platform rows, order-independent fault injection).
   Transient publish failure is exercised at two distinct points and
   the two must not be conflated: (a) a staged-acceptance failure
   (`AcceptUploads` cannot copy the staged `expoConfig.json` into
   place) retains every staged upload byte-identical — the one
   accepted object (`metadata.json`) and a possible
   `runtime_versions.updated_at` touch are pinned exactly, state is
   not untouched — and (b) the deployment service's
   verification-failure branch, where a transient verification error
   (`ErrExpoConfigUnreadable` classification) retains the staged
   upload. In both cases the update stays invisible on the real
   manifest-serving read path (`GetLatestUpdateForClient`, cached
   and uncached), a premature-check mutation proves that invisibility
   assertion can go red, and retry after recovery publishes.
   Unauthorized publish matrix 5 routes x 5 credential kinds = 25
   attempts, each individually bracketed, zero DB/object diff each.
   Negative controls are real mutations and go red.
3. Postgres contract: 53/53 in the round-1 local run (PG 16.4 +
   PgBouncer 1.22; round-2 harness additions must re-run green
   locally and in the first CI run before closure is claimed) —
   migration apply/replay, catalog snapshot (incl. index validity,
   triggers, functions, sequences), seeded upgrade with intermediate
   assertions, production `SetEngine` backfill actually executed,
   out-of-order `WithAllowMissing`, rollback, lock contention,
   parameterized type round-trips, transaction-pooler smoke with
   verified `pool_mode=transaction` and forced backend reassignment.
   Measured upstream defect: concurrent migrators deadlock (blocking
   advisory lock vs `CREATE INDEX CONCURRENTLY`). The harness proves
   the deadlock by blocker graph and then *simulates* the 5-minute
   lock timeout by terminating the waiter's backend — it does not
   observe the real five-minute timeout firing. Both race outcomes
   are asserted: the deadlock branch and the successful-concurrent-
   completion branch each verify the exact applied version set and
   resulting schema afterwards. Single-migrator enforcement is
   load-bearing. Supavisor/Hyperdrive deployed smokes remain
   runtime-stage work.
4. Edge streaming: bounded-memory strategy **proposed and locally
   measured, not decided** — PORTING.md D-9 remains unresolved
   (do-not-decide-unilaterally; pilot streaming proof still owed).
   The measured candidate is pure-TS incremental SHA-256+MD5 single
   pass on edge, native `createHash` on Node/Bun, 128 KiB slices,
   periodic yield, abort always rejects. Local measurement
   (2026-12-31): 64 MiB streamed at <=2.4 MiB peak-RSS delta vs
   66 MiB buffered, abort latency 646 ms -> 14 ms after slicing.
   The RSS figure is a historical local measurement, **not an
   enforced bound** — no test asserts a memory ceiling. Real
   HTTP-to-storage proof per deployed edge runtime remains open
   (6 items listed in
   `docs/porting/spikes/streaming-bounded-memory.md`).

## Adversarial review

Independent xhigh review (different model family) returned
do-not-merge with 30 findings, including reproduced false passes in the
protocol judge (JSON null bypass, non-canonical signature base64,
unpinned seeded identity, fixture coverage loss, header/digest
normalization holes), authorization assertions, stateful sequences, and
the Postgres harness. A first fix round in three parallel shards
addressed them. Review cost: 348,817 tokens.

An adversarial **re-review** of that fix round (Astra, high) again
returned **do-not-merge**: of the original findings 15 closed,
13 partially closed, 1 not closed, plus new findings (clean-room
oracle build still consuming excluded source, stateful mutation
isolation, database-ownership target verification, a transient-
verification regression the acceptance-failure case does not reach,
the successful-concurrency branch skipping version verification,
execution-time fixture-integrity bypass, null authorized UUID,
SQL-normalization hang/literal collision, fail-closed evidence
gaps). A **second fix round** in parallel shards addresses the
re-review findings; this document's gate claims were corrected to
match what is actually proven (local evidence, CI first run
pending, D-9 unresolved). Re-review cost: 206,041 tokens.
Mutation verification is limited to the committed self-tests and
the controls actually re-run; not every original review mutation
was re-executed, and the Postgres mutation controls are not
committed as a suite, so no "every mutation verified" claim is
made.

## Effort measurements (pilot-gate input)

- Wall clock: ~82 min for three parallel implementation shards
  (19:28-20:50 KST approx.), plus one review-fix round in three
  parallel shards (~35 min) and a second fix round after the
  re-review.
- Codex: one xhigh adversarial review, 348,817 tokens, plus one
  high adversarial re-review, 206,041 tokens (554,858 total).
  Weekly quota
  percentage still not readable from the TUI; implementation stayed on
  Muse, Codex used only for the D4 reviews.
- Rework: 30 review findings (19 must-fix) in round 1; the
  re-review left 13 partially closed and 1 not closed, addressed
  in round 2 — closure is established by the re-run evidence and
  first CI run, not asserted here. Notable
  discoveries were the concurrent-migrator deadlock and the
  CPU-bound-hash abort starvation, both now pinned by tests.

## Stage-3 readiness

Pilot selection and measurement plan are fixed. Preconditions recorded
in the selection doc: stage-1 gates 1-3 actually closed (second
fix round re-run green locally + first CI execution green),
seed extension for rollout/surf-block integration
cases, D-19 difficulty re-grading before fan-out, and the unresolved
decision items (driver choice, advisory-lock replacement, router
implementation, bounded-memory edge hashing D-9, River replacement,
bcrypt, x509 issuance, Redis runtime
availability, graceful shutdown) stay open until their stage.
