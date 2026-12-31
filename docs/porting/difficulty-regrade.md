# D-19 difficulty regrade: applied

Stage-3 prerequisite, 2026-12-31. Decision item D-19 (`PORTING.md`): only
8 MIT production Go files were graded D1 in `MAPPING.tsv`, so a D1 pilot
sample exhausted the population and per-grade unit costs extrapolated to
almost nothing; two of the eight (`types.go`, `metrics.go`) were also
implausible leaves. This document proposed a regrade that makes D1 a
representative leaf population. **Status: applied** — the proposal was
written into `MAPPING.tsv` in the stage-3 integration shard (see
"Applied" at the end); the proposal text below is kept as the record of
the criteria. Median LOC figures in this document use the script's
upper-median convention (`sorted[n >> 1]`, so for even n the upper of
the two middle values), not the conventional averaged median.

Reproduce with:

```sh
node scripts/porting/regrade-difficulty.mjs            # this report's tables
node scripts/porting/regrade-difficulty.mjs --format tsv  # per-file proposal
```

Deterministic, no LLM, no writes. Population: MIT production Go files
(`license=mit`, `*.go`, not `*_test.go`, `status=pending`); generated D0
sqlc files, tests and already-TypeScript rows are excluded.

## Criteria

Per file: size points (LOC <=40:0, <=80:1, <=120:2, <=250:3, >250:4) +
import points (<=3:0, <=6:1, <=12:2, >12:3) + risk-signal points, where
signals are grepped over comment/string-stripped code plus imports:

| Signal | Points | Detection |
|---|---:|---|
| concurrency | 2 | `go func`, `chan`, `sync.`, `atomic.`, errgroup, WaitGroup |
| transaction | 2 | `WithTx`, `BeginTx`, `FOR UPDATE`, advisory lock |
| crypto | 2 | `crypto/*` or `x/crypto` import |
| unsafe | 2 | `unsafe`/`reflect` import, `//go:` directive |
| sql | 1 | pgdb / `database/sql` / pgx |
| process | 1 | `os/exec`/`syscall`/`os/signal` import, `os.Exit`, `log.Fatal` |
| network | 1 | `http.Client`, `ListenAndServe`, websocket (a bare `net/http` import is handler surface, not counted) |
| panic | 1 | `panic(`, `recover()` |
| timers | 1 | `time.After`, `NewTicker`, `NewTimer`, `time.Sleep` |
| filesystem | 1 | `os.Open/Create/ReadFile/WriteFile/MkdirAll/Remove/Rename`, `filepath.` |
| domain | 1 | path or internal import in crypto/oauth/auth/bucket/rollout/keyStore/bsdiff |
| globals | 1 | >=5 package-level `var` declarations |
| json-shape | 1 | >=10 `omitempty`/`RawMessage` occurrences |

Grade: score <=3 and LOC <=130 -> D1; score >=9 -> D3; else D2.
**Existing D3 is a floor** — the proposal never demotes D3. The current
D3 assignment encodes domain risk (auth, storage, binary algorithms)
that these signals demonstrably miss: score alone would demote 47 of the
58 D3 files (5,274 LOC), including `internal/rollout/bucketing.go`
(score 3, mandatory D3 pilot file). Demoting any D3 file needs per-file
human review; the script's TSV `score_grade` column lists the
candidates.

## Result

Population: 203 MIT production Go files, 30,960 LOC.

| Grade | Before: files | Before: LOC | Before: median LOC | After: files | After: LOC | After: median LOC |
|---|---:|---:|---:|---:|---:|---:|
| D1 | 8 | 1,096 | 63 | 60 | 2,711 | 44 |
| D2 | 137 | 21,398 | 104 | 72 | 14,293 | 164 |
| D3 | 58 | 8,466 | 104 | 71 | 13,956 | 140 |

Transitions (current -> proposed):

| Transition | Files | LOC |
|---|---:|---:|
| D1 -> D1 | 5 | 116 |
| D1 -> D2 | 3 | 980 |
| D2 -> D1 | 55 | 2,595 |
| D2 -> D2 | 69 | 13,313 |
| D2 -> D3 | 13 | 5,490 |
| D3 -> D3 | 58 | 8,466 |

Proposal diff: 71 of 203 rows change difficulty (9,065 LOC); MAPPING.tsv itself is not modified.

Current D1 files under the proposal:

| File | LOC | Imports | Score | Signals | Proposed |
|---|---:|---:|---:|---|---|
| `internal/helpers/string.go` | 17 | 0 | 0 | - | D1 |
| `internal/helpers/time.go` | 21 | 1 | 0 | - | D1 |
| `internal/helpers/url.go` | 12 | 1 | 0 | - | D1 |
| `internal/metrics/metrics.go` | 278 | 8 | 8 | concurrency | D2 |
| `internal/types/types.go` | 496 | 5 | 7 | sql, json-shape | D2 |
| `internal/types/update_feed_cursor.go` | 63 | 5 | 2 | - | D1 |
| `internal/validation/validation.go` | 206 | 6 | 4 | - | D2 |
| `internal/version/version.go` | 3 | 0 | 0 | - | D1 |

D2 -> D3 promotions:

| File | LOC | Imports | Score | Signals |
|---|---:|---:|---:|---|
| `config/apps.go` | 518 | 9 | 9 | concurrency, json-shape |
| `internal/cache/redisCache.go` | 204 | 9 | 9 | crypto, panic, domain |
| `internal/database/postgres/migrations/20260613110419_migrate_infra_to_db.go` | 355 | 20 | 11 | transaction, sql, domain |
| `internal/database/postgres/pgtest/pgtest.go` | 93 | 8 | 9 | transaction, sql, process, timers |
| `internal/expoimport/history.go` | 555 | 26 | 10 | concurrency, domain |
| `internal/objectstore/azure.go` | 206 | 14 | 9 | concurrency, timers |
| `internal/ratelimit/ratelimit.go` | 287 | 10 | 9 | crypto, domain |
| `internal/repository/update_postgres.go` | 888 | 14 | 9 | sql, domain |
| `internal/router/wire.go` | 433 | 34 | 9 | process, domain |
| `internal/services/app_service.go` | 348 | 15 | 10 | crypto, domain |
| `internal/services/deployment_service.go` | 892 | 24 | 10 | concurrency, domain |
| `test/expo_multipart_parser.go` | 140 | 14 | 9 | crypto, domain |
| `test/helpers.go` | 571 | 22 | 12 | concurrency, panic, filesystem, domain |

Score-only D3 demotion candidates (kept D3 by the floor, human review only): 47 files, 5,274 LOC.

Sensitivity of the D1 boundary (score cutoff, LOC cap 130 kept):

| D1 score cutoff | D1 files (excl. D3 floor) | D1 LOC |
|---:|---:|---:|
| <=2 | 51 | 2,015 |
| <=3 | 60 | 2,711 |
| <=4 | 68 | 3,448 |

## Reading the result

- D1 becomes 60 files / 2,711 LOC (median 44 LOC; 29 files <=40 LOC,
  25 at 41-80, 6 at 81-130), spread across router (8), mcptools (8),
  services (6), middleware (6), repository/handlers/bucketmigration (4
  each) and smaller groups. A D1 pilot sample of 8-12 can now be drawn
  from it without exhausting it, and D1 unit costs describe a real
  remaining population. The five surviving original D1 files stay in.
- The oversized D1 files move up: `types.go` (496 LOC, sql + json-shape)
  and `metrics.go` (278 LOC, concurrency) and `validation.go` (206 LOC)
  all become D2 — none is promoted to D3, so the regrade probes in the
  pilot selection can be reclassified rather than treated as outliers.
- D2 shrinks to 72 files with a higher median (164 LOC): the small-leaf
  tail that made D2 bimodal is now D1, and 13 large/high-signal files
  move to D3 (composition root `wire.go`, `deployment_service.go`,
  `update_postgres.go`, import history, and similar). Three of the 13
  are test-support files (`test/helpers.go`, `test/expo_multipart_parser.go`,
  `pgtest.go`); they are in the population because `MAPPING.tsv` grades
  them pending production rows, and the coordinator may prefer to
  exclude test support from the grade population entirely.
- D3 grows to 71 files but its median LOC (140) stays below D2's (164):
  D3 difficulty is domain risk per line, not size. Per-grade cost
  extrapolation should therefore use tokens/file by grade as planned,
  not tokens/LOC across grades.
- Sensitivity: moving the D1 score cutoff by one point changes the D1
  population to 51 files (<=2) or 68 files (<=4); the conclusion (D1 is
  a representative population, `types.go`/`metrics.go` are not D1) does
  not depend on the exact cutoff.

## Limitations

- Grep signals are presence-only and syntactic: a mutex around a counter
  and a lock-ordering protocol score the same; algorithmic density
  (bsdiff, pattern matching) and protocol correctness density
  (bucketing) are invisible except through the domain point and the D3
  floor. That is why D3 demotion is excluded from the proposal.
- LOC counts comments and blank lines; declaration-heavy files
  (`types.go`, auditlog-style constant blocks) score by size even though
  their per-line translation cost is low. The json-shape point partly
  compensates for `types.go`; nothing compensates in the other
  direction.
- Import count proxies coupling, not dependency difficulty: a file
  importing one hard internal package can outrank a file importing six
  stdlib packages. Internal-import counts are in the TSV for review.
- The domain point fires on importing a domain package, so composition
  and wiring files accumulate it without containing domain logic
  (`wire.go`). For those files D3-by-accumulation is arguably right
  (integration risk), but it is a judgement, not a measurement.
- Thresholds are calibrated to the stated goal (representative D1,
  oversized D1 promoted, no D3 demotion), not fitted to measured
  translation cost — no such measurements exist yet. After the pilot,
  re-fit the cutoffs against measured per-file cost and re-run; the
  script is the regression test for the criteria.

## Applied (stage-3 integration, 2026-12-31)

The proposal above was applied to `MAPPING.tsv` in the stage-3
integration shard: the script's `--format tsv` output was written into
the `difficulty` column for the 203 population rows only. Verified:
71 rows changed, every other column byte-identical, row count and
order unchanged. Resulting production populations: D1 60 files /
2,711 LOC, D2 72 / 14,293, D3 71 / 13,956. Re-running the script now
proposes no further change to those rows (the proposal is a fixed
point under its own criteria, D3 floor included). `PORTING.md` D-19
is marked decided/applied.

### Test-support files: excluded from the extrapolation population

Three of the 13 D2→D3 promotions are test-support files, graded D3 in
`MAPPING.tsv` like everything else in the population, but **excluded
from the per-grade cost extrapolation population** in
`docs/porting/stage3.md`:

| File | LOC | Why excluded from extrapolation |
|---|---:|---|
| `test/helpers.go` | 571 | Test harness, not shipped code; ported only as far as ported tests need it (PORTING.md §1), so its cost is test-translation cost, not D3 production cost. |
| `test/expo_multipart_parser.go` | 140 | Test-only parser for asserting multipart responses; same reasoning. |
| `internal/database/postgres/pgtest/pgtest.go` | 93 | Test database helper; its process/timer signals score D3, but it is never in a production binary. |

Rationale: the extrapolation answers "what does translating the
remaining production tree cost per grade". Including 804 LOC of
test-support in D3 would inflate the D3 population with files whose
translation is partial-by-design and already budgeted under
test-translation/judge work; counting them in both places would
double-count. They keep their D3 grade in `MAPPING.tsv` (the grade
still describes their difficulty when someone does port them), and
the stage-3 report extrapolates on the 68 production-only files as
the basis, with the full 71 files as the sensitivity line.
