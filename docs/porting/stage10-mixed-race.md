# Stage 10: mixed-race conformance adoption

Decision (2027-01-01): **adopt** `scripts/conformance/mixed-race.mjs`
into the seeded job of `.github/workflows/conformance.yml`, as a
step after `mixed.mjs`, on the existing workflow triggers
(every branch push and every pull request). The harness and its
criterion are unchanged. This closes the stage-9 follow-up
("`mixed-race` is not yet in `conformance.yml`", stage9.md;
"the race harness remains a local gate until a workflow adopts
it", stage9-eoas-ledger.md).

## Why it was not adopted before

Not a stability finding: stage 9 recorded 16/16 in seven clean
local runs and explicitly left workflow adoption as a
coordinator decision. The three invalid stage-9 runs were an
environment failure (shared `/tmp` tmpfs filled by another
shard, ENOSPC mid-run, mass 500s on both servers), recorded so
the signature is not mistaken for a mixed-operation defect.

## Flakiness measurement (stage 10, before adopting)

Re-ran the harness seven consecutive times from `origin/main`
(29bf281) on a 2-vCPU arm64 host, Postgres 16 (docker
`postgres:16-alpine`), seed tool built from this repo, Go oracle
built from the pinned upstream commit
(6c8db842db761fffe1c755247623b8df1b59048c, build only, same
provenance as the oracle-build job in the workflow), TS side on
the Node entry (the harness default).

| Run | Exit | Checks | Wall | Tolerated pk_updates collisions |
|---|---|---|---|---|
| 1 | 0 | 16/16 | 10s | none |
| 2 | 0 | 16/16 | 10s | R1 1/8, R3 publish 1/4 |
| 3 | 0 | 16/16 | 7s | R3 publish 1/4 |
| 4 | 0 | 16/16 | 7s | none |
| 5 | 0 | 16/16 | 7s | R1 1/8, R5 1/4 |
| 6 | 0 | 16/16 | 8s | R1 1/8, R5 1/4 |
| 7 | 0 | 16/16 | 10s | none |

No non-tolerated 5xx, no torn manifest, UUID uniqueness held in
every run (21-23 update rows, all distinct). Combined with the
stage-9 record: **14 clean runs, 16/16 each**, collisions never
above 1 per raced section against success floors of half the
raced operations (R1 >= 4/8, R3 publish >= 2/4 plus at least one
rollback, R5 >= 2/4). The margin between observed collisions
and the floors is the flakiness headroom; the assertions are
state invariants, not timing assertions, so runner load shifts
collision counts within the tolerated signature rather than
breaking checks.

Cost: 7-10s per run locally. The seeded job completed in ~62s
on the last main run before this change (run 53034794041), so
the step adds well under a fifth to the job.

## Adoption shape

- **Trigger**: unchanged workflow triggers (push to any branch,
  pull request). The seeded job already provisions everything
  the harness needs (`CONFORMANCE_PG_ADMIN_URL`,
  `CONFORMANCE_SEED_BIN`, `CONFORMANCE_GO_BIN`); no new service,
  secret, or permission. `contents: read` stands.
- **Criterion**: unchanged, fail-closed. In the concurrent
  sections only (R1-R5), a failure is tolerated iff it is
  exactly one of the three known `pk_updates` SQLSTATE 23505
  collision signatures (exact HTTP 500 plus exact handler body,
  at the insert-issuing stage) and the section success floor
  and all state invariants hold. Every other 5xx, any
  tolerated signature outside a concurrent section, and any
  invariant violation fail the step. Tolerated collisions stay
  counted and logged (INFO) so the upstream defect stays
  visible.
- **Timeout**: step-level `timeout-minutes: 10` inside the
  existing 30-minute job timeout. Measured runtime is ~10s;
  the bound exists to fail a hang fast, not to accommodate
  expected duration.
- **Retry**: deliberately none in the workflow. An automatic
  retry would mask exactly the race regressions this gate
  exists to catch, and the tolerated-collision criterion
  already absorbs the known nondeterminism. Manual re-run is
  the triage tool, per below.

## Failure triage

A red mixed-race step is one of:

1. **Invariant or non-tolerated-5xx failure** (torn manifest,
   duplicate UUIDs, invalid key succeeding, 5xx body other
   than the three exact collision signatures, success floor
   missed): a real defect until proven otherwise. Do not
   re-run to green; reproduce locally with the same env names
   and fix or revert the offending change.
2. **Infrastructure signature** (ENOSPC, Postgres service
   failure, oracle artifact download failure, step timeout
   with no check output): re-run the job once manually. A
   repeat with the same signature is an infra problem to fix,
   not a harness weakening.
3. **Collision count above the floors** (e.g. R1 successes
   below 4/8 with only tolerated signatures): not observed in
   14 runs; treat as a signal to investigate update-id
   generation contention before touching the floors. The
   floors encode the Go-vs-Go control behaviour and are not
   to be lowered to make a run pass.

## Limits, stated plainly

- CI exercises the Node TS entry only (harness default,
  `CONFORMANCE_RACE_TS_KIND` unset). The Bun entry is covered
  for ready conformance in the same job but not raced; adding
  a Bun race step is a possible follow-up, not done here to
  keep the adoption diff to the measured configuration.
- Local measurement host is arm64/2-vCPU; CI runners are
  x86_64. The invariant-based assertions and collision floors
  are architecture-independent, but the first CI runs are the
  confirmation on runner hardware, as with any adoption.
- `CACHE_MODE=local` per process: cross-process manifest-cache
  invalidation is not asserted (shared-Redis shape, covered by
  `redis.ts`); DB/bucket interop under concurrency is what
  this gate proves.
