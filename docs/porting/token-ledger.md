# Token ledger: caps, checkpoint, and row format (stages 4–6)

Status: **adopted 2026-12-31** with the stage-4 interface freeze
(`docs/porting/stage4-freeze.md` §14). Basis: stage-3 pilot
measurements and cap proposal (`docs/porting/stage3.md` §§2–4).
This document is normative for how fan-out spend is recorded; the
caps are planning bounds with checkpoints, not promises.

## Caps

| Cap | Value | Scope |
|---|---|---|
| Translation | **9.0M tokens** | Implementer tokens for the 203-file MIT production population (D1 60 / D2 72 / D3 71 after D-19 regrade). Basis: p80 median-sum 8.78M (8.93M at 71-file D3), rounded up. |
| All-in, stages 4–6 | **18M metered-equivalent tokens** (defined below) | Translation + opposite-family review + fix rounds + P0 test translation + generators + platform/entry code + glue + failed attempts. Basis: 8.8M × ~1.5 review/fix × ~1.25 test/generator/platform ≈ 16.5M, rounded up with failed-attempt margin. The multipliers are estimates; the checkpoint replaces them with measurements. |
| Escalation trigger | **12M all-in** | Exceeding 12M before core parity is demonstrably close triggers a scope/pace decision by the coordinator/owner. Silent continuation past the trigger is a process defect. |

Scope boundaries inside the all-in cap:

- **Test translation is plan §4.3 scope only**: P0 core packages'
  tests (protocol/bucketing/signing/publishing) port to `*.test.ts`;
  the rest are replaced by the blackbox judge with a replacement or
  exclusion reason per test. Translating the whole MIT test
  population (153 files / 27,950 LOC, ≈8.9M tokens at the pilot's
  measured 319 tokens/LOC) is **outside** the 18M cap and requires
  its own cap decision if ever wanted.
- Both model families count. A cap that binds only the metered
  implementer side while review/coordination runs unmetered is not
  a cap (stage3.md §4 condition).
- Failed attempts count. The pilot excluded one hung attempt only
  because its cost was unobservable, and said so; fan-out rows
  record failed attempts with cost or `unknown` explicitly.

## Checkpoint rules

1. **100 files or 4.5M translation tokens, whichever first:**
   re-fit per-grade rates (median and p80 tokens/file and
   tokens/accepted-LOC) from fan-out ledger rows, re-estimate both
   caps including metered reviewer tokens and the test-translation
   scope actually being ported, and report before spending the
   second half.
2. **Stage-4 exit:** re-estimate again with skeleton/freeze actuals
   included.
3. Quota bands (plan §7, stage3.md §5): shared-subscription quota
   <40% normal model allocation; 40–70% reserved for key work
   (astra xhigh/high); ≥70% fan-out stops, integration/security
   reserve excepted. Quota state is recorded per batch (below), so
   a paused week is visible in the ledger, not folklore.

## Metered-equivalent, defined

One metered-equivalent token is one token as reported by the
running family's own session meter (input + output), summed across
families with **no cross-family weighting or conversion rate**.
Quota percentages are recorded beside the counts for the quota
bands and are never converted into tokens. Where a meter reports
only a combined total, the total is the metered-equivalent count
and the split is `unknown`.

## Row format (required fields)

One row per batch/shard run, appended to the batch's ledger TSV
under `docs/porting/` (`ledger-stage4.tsv` for stage 4; pilot
ledgers under `docs/porting/pilot/` predate this format). The
header is frozen and enforced by
`scripts/porting/check-token-ledger.mjs` in CI: every field
present, numeric fields numeric or the literal `unknown`, and a
row whose token fields are unknown must state why in `notes`.
Such a row is incomplete and excluded from checkpoint
re-estimation until completed. This rule exists because the pilot
shipped without these measurements (stage3.md §2 "Measurement
limits"); it applies where measurement is possible. Fields no
meter exposes are **optional recordings**, marked as such below —
requiring the unmeasurable manufactures estimates, which is worse
than an explicit unknown. Stage-4 actuals were recorded
retroactively in `ledger-stage4.tsv` with unknown values explicit,
never back-estimated.

| Field | Content |
|---|---|
| `batch` | Batch/shard identifier and branch |
| `date` | Run date |
| `role` | `implement` / `review` / `fix` / `integration` / `coordination` |
| `model` | Model + reasoning level actually used |
| `files` | Files in scope, with difficulty grade each (D1/D2/D3/D4) |
| `go_loc` | Go LOC in scope; `accepted_loc` = Go LOC accepted after judge/review |
| `quota_before_pct` / `quota_after_pct` | Shared-subscription quota % immediately before and after the run. Optional recording: no meter exposes it to the run itself, so `unknown` is normal and never estimated |
| `context_rulebook_tokens` | Context tokens spent on rulebook/freeze excerpts. Optional: no meter reports context composition |
| `context_signatures_tokens` | Context tokens on stub/interface signatures (signatures only, per D-20; bodies here are a process smell to flag). Optional, as above |
| `context_source_tokens` | Context tokens on Go source + existing TS. Optional, as above |
| `context_other_tokens` | Remaining context (judge output, review findings, tool results). Optional, as above |
| `input_tokens` / `output_tokens` / `total_tokens` | Metered counts for the run. **Required** as split or total, whichever the meter reports; all three `unknown` only with the reason in `notes`, and the row is then incomplete |
| `reviewer_tokens` | Opposite-family/coordinator review tokens for the batch, metered the same way. **Required** on review rows (or `unknown` with reason); implement rows reference the review row |
| `wall_minutes` | Implementer/reviewer execution wall time |
| `first_judge` | pass/fail at first coordinator-side submission |
| `rework_rounds` | Fix rounds after first submission |
| `outcome` | `accepted` / `rework` / `failed` / `abandoned`, with failure mode for non-accepted (hang, quota stop, judge red) |
| `allocation` | How per-file figures were derived when the run was a bundle: `metered` per file, or `loc-proportional` estimate (the pilot's method — declared, because it understates fixed overhead for small files) |
| `notes` | Failure mode, unknown-value reasons, and anything the checkpoint re-estimation must know |

Rules:

- Estimates are labeled estimates. LOC-proportional per-file
  allocations, quota readings taken late, and session-report token
  counts all say so in `allocation`/notes; they are never presented
  as metered per-file truth.
- When context composition is recorded, it must sum plausibly
  against `input_tokens`; it is never required.
- The checkpoint re-estimation uses accepted-LOC rates and
  median/p80 per grade from completed rows only, and states how
  many rows were excluded as incomplete.

## Pilot baseline (for checkpoint comparison)

From stage3.md §2, Codex-metered implementation only:

| Grade | Tokens/file median | p80 | Tokens/accepted Go LOC |
|---|---:|---:|---:|
| D1 (regraded subset) | 4,346 (allocation artifact; use LOC rate) | 5,368 | 256 |
| D2 | 51,416 | 72,470 | 248 |
| D3 | 43,565 | 47,695 | 142 |
| Test files | 14,336 | 20,707 | 319 |

Extrapolation: median-sum 6.93M, p80 8.78M, LOC-rate cross-check
6.10M — the band the 9.0M translation cap rounds up from.

## Wave-2 (seam-closure follow-up) actuals, 2027-01-01

Five shards (jobs-mcp, cache-redis, platform, dataplane, wire)
promoted the final 78 pending MIT production files. Codex-metered
runs total **757,917 tokens** (jobs-mcp 205,884 = sol 163,793 +
terra 42,091; cache-redis 87,386 = terra 30,117 + astra 57,269;
platform 145,799 = astra 77,462 + 51,645 + terra 16,692
quota-stopped; dataplane 177,740 = sol 128,687 + 49,053
quota-stopped; wire 141,108 = astra 59,708 + 36,248 + 45,152
quota-stopped). Each shard also has at least one Codex run whose
tokens are `unknown`, and dataplane/wire remainder plus the whole
integration were implemented directly with Muse, unmetered in this
environment — a recorded deviation from the model-routing and
opposite-family review rules, same as waves 2–5. The Codex
subscription quota was exhausted at 9:37 PM (timezone unstated)
during wave-2. Cumulative metered Codex subset is therefore
321,060 + 757,917 = **1,078,977 tokens**; this is a floor, not
total spend, and the 12M escalation trigger still cannot be
evaluated until metering is restored or unmetered continuation is
explicitly accepted. Ledger: 52 rows, 42 incomplete.
