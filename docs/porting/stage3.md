# Stage-3 shakedown pilot: measured results, extrapolation, gate judgment

Run 2026-12-31, branch `stage3/shakedown-pilot`. Sample and method:
`docs/porting/stage3-pilot-selection.md`. Ledgers:
`docs/porting/pilot/ledger-{d1,d2,d3,probes,prereq,integration}.tsv`.
Findings: `notes-d1.md`, `double-d2.md`, `double-d3.md`, `probes.md`.
Rulebook amendments from those findings are applied in `PORTING.md`
(marked *(pilot: …)*); D-19 regrade is applied to `MAPPING.tsv`
(`docs/porting/difficulty-regrade.md`).

**Judgment up front: no blocker found in the translation structure
itself. Fan-out may start after the stage-4 interface freeze
(D-20/D-21/D-22), not before.** That is narrower than "no structural
blocker": the service/keyStore logic (proven only through glue
reimplementation, §1), hosted/device behavior, the bzip2 codec,
history-import memory, and the D-5 session-lock replacement are all
**unproven**. Every probe/integration that needs a hosted runtime or
a real device is still **blocked** on that environment, with local
evidence stated separately; nothing below upgrades a local result
into a release-gate pass. (The live judge's 32 cases have since
passed in CI — §7 item 4 — so that one item is live-proven.)

## 1. Per-file verdicts

### D1 (10 files, gpt-6.1-terra medium)

| File | Go LOC | First judge | Rework | Verdict |
|---|---:|---|---:|---|
| internal/version/version.go | 3 | pass | 0 | accept |
| internal/helpers/url.go | 12 | fail (stub) | 0 | accept |
| internal/helpers/string.go | 17 | pass | 0 | accept |
| internal/helpers/time.go | 21 | pass | 0 | accept |
| internal/types/update_feed_cursor.go | 63 | pass | 0 | accept |
| internal/validation/validation.go | 206 | fail | 1 | accept, recorded divergence (collision; now §1 rule) |
| internal/types/types.go | 496 | fail | 1 | accept as regrade probe → D2 |
| internal/metrics/metrics.go | 278 | pass | 0 | accept as regrade probe → D2 |
| internal/types/update_feed_cursor_test.go | 65 | pass | 0 | accept |
| internal/types/asset_mapping_test.go | 25 | pass | 0 | accept |

### D2 (8 files, gpt-6.2-sol medium; router + localCache double-translated)

| File | Go LOC | First judge | Rework | Verdict |
|---|---:|---|---:|---|
| config/config.go | 445 | pass 13/13 | 0 | pilot-pass |
| internal/repository/channel_postgres.go | 196 | pass 10/10 | 0 | pilot-pass (fake executor; real DB in integration 3) |
| internal/handlers/branch_list_handler.go | 112 | pass 29/29 | 0 | pilot-pass |
| internal/router/router.go | 72 | pass 8/8 | 0 | pilot-pass, double |
| internal/cache/localCache.go | 271 | pass 11/11 | 1 (test-side Bun String.raw) | pilot-pass, double |
| internal/jobs/client.go | 178 | pass 14/14 | 0 | pilot-pass (River seam, D-10) |
| internal/objectstore/s3.go | 229 | pass 14/14 | 0 | pilot-pass (fake client seam) |
| internal/middleware/logging_middleware.go | 111 | pass 11/11 | 0 | pilot-pass |

### D3 (5 files, gpt-6.3-astra high; all double-translated)

| File | Go LOC | First judge (rulebook) | Rework | Verdict |
|---|---:|---|---:|---|
| internal/rollout/bucketing.go | 35 | 262/262 | 0 | pass 263/263 |
| internal/crypto/crypto.go | 314 | 87/93 (binary-body sign input) | 1 | pass 93/93 |
| internal/update/updates.go | 580 | 20/20 | 0 | pass 20/20 |
| internal/repository/rollout_postgres.go | 186 | 20/21 (NULL bind) | 1 | pass 21/21 (mock tx; real DB in integration 3) |
| internal/handlers/manifest_handler.go | 287 | 25/25 | 0 | pass 25/25 |

One failed attempt is in the ledger and excluded from unit costs only
because its cost is unobservable: bucketing attempt 0 hung on stdin
and was killed (tokens unknown). Excluding failed attempts understates
cost; the cap in §4 carries margin for this class.

### Integration (3, this shard; `scripts/porting/pilot/integration.test.ts`)

| # | Composition | Verdict | Evidence |
|---|---|---|---|
| 1 | manifest_handler + bucketing + updates + crypto | **pass** (Node + Bun, 4 tests) | Signed multipart manifest byte-equal to the pre-signed fixed body and served from the signature cache (no second signing); rollout boundary devices within 1% of the 50% threshold split in/out, empty client id out; surf honoured, surf-refused stamp (`extra.branchSurfingRefused`) signed as a distinct body + `expo-server-defined-headers` verdict, plain poll afterwards unstamped; signed noUpdateAvailable and rollback directives. |
| 2 | crypto + sealed key store (AAD) + pre-sign/rotation | **pass** (Node + Bun, 2 tests) | Main-key AAD (`<appId>\|<half>`) vs additional-key AAD (`<appId>\|<keyId>\|<half>`) cross-context blobs refuse to open (wrong app/half/key-id and the "fixed" main shape all rejected); rotation key added after publish signs at request time and verifies only under the new key; unknown key 406, retired key 406, corrupt sealed blob 500 — no unsigned body in any failure. |
| 3 | channel_postgres + rollout_postgres on real Postgres | **pass** (Node + Bun, 1 test, local PG 16) | Executed SQL from both pilot repositories run against a schema built from 6 upstream migration files (init, progressive rollouts, publish group, branch surfing ×2, signing keys): channel insert/unique-violation→domain error, mapping/surfing reads, malformed app id binds NULL and matches nothing, channel rollout create/read/percentage, `getChannels` join shape, transaction rollback after repoint leaves mapping + rollout intact, promote commits repoint+delete together, empty promote commits, delete-rollout rollback path, per-update rollout monotonic guard (decrease = 0 rows) and clear. |

Planned but **not done** (recorded as gates in §7, not silently
dropped): integration 2's Go↔TS cross-verify (a Go-sealed blob opened
by TS and vice versa — only TS-sealed/TS-opened AAD refusal is proven
above), and integration 3's job enqueue, Go-writes→TS-reads, and
pooler-path variants (only TS repository SQL on a locally built
schema is proven).

Integration limits, stated plainly: the service/key-registry/multipart
assembly in integration 1–2 is glue standing in for untranslated
`internal/services` + `internal/keyStore`; the DB driver in
integration 3 is a psql-session stub (textual parameter literals,
timestamptz text normalization), so it proves SQL/schema/transaction
behavior on the Go schema, **not** a real driver's type mapping
(D-4), pooler behavior, or the full 52-unit migration chain
(57 files; needs the Go goose runner). Glue/stub cost is separated: the integration file is
1,144 LOC of glue + tests, Claude-authored, tokens unknown.

### Portability probes (5)

All five **blocked** on hosted/device environments; local
sub-results pass and none exposed a translation-structure blocker
(`probes.md`), which does not prove the hosted/device behavior:
signed manifest (Node+Bun pass; Workers/Vercel/Supabase Edge + real device not run), Postgres
pooler (local PgBouncer pass incl. demonstrated session-advisory-lock
leak; Supavisor/Hyperdrive not run), large transfer interruption
(streaming/hash spikes pass; real store/device not run),
stateless/bsdiff/history-import (JS diff golden-exact; bzip2 codec
undecided, G-17), dashboard/MCP auth (analysis only; real domain not
run).

## 2. Measured unit costs

Codex-metered tokens only. Per-file tokens in D1/D2 are
LOC-proportional allocations of bundle/batch totals (estimates; fixed
bundle overhead is understated for small files). Wall time is
implementer execution, not coordinator/review time. p80 is
nearest-rank. "Accepted LOC" = Go LOC of accepted files.

**Measurement limits — a shortfall against the pilot plan, declared:**
quota before/after each shard was not captured (ledgers record quota
% as unknown), context composition per bundle (rulebook excerpts vs
stub signatures vs source) was not broken out, the input/output token
split is unknown in the ledgers, and reviewer (opposite-family /
coordinator) tokens were not metered at all. The rates below
therefore support the translation cap in §4 but cannot validate the
all-in cap's review multiplier; fan-out ledgers must capture all
four (quota delta, context components, in/out split, reviewer
tokens) from the first batch, or the 100-file checkpoint in §4
cannot re-estimate the all-in cap.

| Grade (basis) | n | Tokens/file median | p80 | Wall/file median | p80 | Tokens/accepted Go LOC | First-pass | Rework |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| D1 regraded subset (version, helpers ×3, cursor) | 5 | 4,346 | 5,368 | 0.19 min | 0.24 min | 256 | 4/5 | 0/5 files |
| D1 all production sampled | 8 | 10,737 | 38,884 | 0.48 min | 1.42 min | 132 | 5/8 | 2/8, 2 rounds |
| D1 test files | 2 | 14,336 | 20,707 | 0.38 min | 0.55 min | 319 | 2/2 | 0/2 |
| D2 rulebook | 8 | 51,416 | 72,470 | 3.82 min | 5.18 min | 248 | 8/8 | 1/8, 1 round (test-side) |
| D3 rulebook | 5 | 43,565 | 47,695 | 3.20 min | 4.88 min | 142 | 3/5 | 2/5, 2 rounds |

Reading notes:

- D1 cost is overhead-dominated, as hypothesized: a 3-LOC file rides a
  ~30k-token bundle (rulebook excerpts + stub bodies re-read per
  bundle). The regraded-subset median (4,346) is an allocation
  artifact, not a marginal cost; tokens/LOC (256) is the honest D1
  rate, and bundling by package with signature-only context is the
  lever. The cheaper model did not raise rework on leaf files
  (terra/medium rework only where semantics were subtle).
- D2 first-pass 8/8 at sol/medium, but internal fix iterations inside
  each Codex batch are unobservable; "first judge" means first
  coordinator-side submission.
- D3 failures were rulebook gaps, not model misses: both editions
  (astra rulebook and Claude idiomatic) failed the same two points
  (binary sign input, pgtype NULL), now §9/§10 rules. That is the
  double-translation instrument working as designed.
- TS expansion: D1 production 1.49x, D2 1.77x, D3 rulebook 1.80x
  (idiomatic D3 0.84x of Go LOC — 1,176 idiomatic TS LOC vs 1,402 Go
  LOC over the 5 D3 files; rulebook/idiomatic = 2,531/1,176 = 2.15x
  at D3 — measured, not a defect).
- `any` count 0 in all pilot translations. `TODO(port)`: D1 2, D2
  3–7/file (seams for undecided D-items), D3 0.
- Stub/judge cost, separated: D1 stubs 939 LOC + judge tests 593 LOC
  (Claude, tokens unknown); D2/D3 seams embedded as `TODO(port)`
  interfaces; integration glue 1,144 LOC (Claude, unknown). None of
  this is in the token rates above.

### Review detection (provisional — adversarial review not yet run)

Double translation classified 21 D2 findings (7 rulebook-correct, 10
missing, 2 wrong — one root cause, §11 SkipClean — 2 style) and 8 D3
missing + 0 wrong; D1 notes list 10 rulebook defects. Judge detection
at first submission caught the 3 D1 failures and both D3 rulebook
gaps (in both editions). The idiomatic lone-surrogate bug was **not**
a first-submission detection: it surfaced only after a judge check
was added during rework (`double-d3.md` missing 3), so it must not be
counted in any first-pass catch rate. These are
**provisional** detection numbers: the follow-up adversarial review
of the pilot shards has not run yet, so defects neither judge nor
double translation caught are uncounted by construction. Do not cite
a review catch rate from this pilot until that review lands.

## 3. Extrapolation to the regraded population

Population after D-19 (MIT production Go, 203 files / 30,960 LOC):
D1 60 / 2,711 LOC, D2 72 / 14,293, D3 71 / 13,956. Test-support
files (`test/helpers.go`, `test/expo_multipart_parser.go`,
`pgtest.go`; 804 LOC, all D3) are excluded from the extrapolation
population — rationale in `difficulty-regrade.md` — so D3 is
extrapolated as 68 production files, with the 71-file figure as
sensitivity.

Median-sum method (grade median tokens/file × population):

| Grade | Median × files | p80 × files |
|---|---:|---:|
| D1 | 4,346 × 60 = 0.26M | 5,368 × 60 = 0.32M |
| D2 | 51,416 × 72 = 3.70M | 72,470 × 72 = 5.22M |
| D3 (68 prod.) | 43,565 × 68 = 2.96M | 47,695 × 68 = 3.24M |
| **Total translation** | **6.93M** | **8.78M** |

Sensitivity: D3 at 71 files → 7.06M median / 8.93M p80. LOC-rate
cross-check (tokens/accepted-LOC × population LOC): D1 256 × 2,711
= 0.69M + D2 248 × 14,293 = 3.54M + D3 142 × 13,152 = 1.86M =
**6.10M**, inside the median–p80 band. The D3 LOC premise is
13,152 = 13,956 population LOC − 804 test-support LOC (the same
68-file production basis as the median-sum; at the full 13,956 LOC
the D3 term would be 1.98M and the total 6.22M). The two methods
disagree per grade for known reasons (D1 allocation artifact
understates the median method; D2/D3 samples are larger than their
population medians — sample median LOC 187/287 (conventional median
of the 8/5 sampled files) vs population upper-median 164/140 —
overstating it), and bracket the same total.

Implementer wall time, same method: median-sum ≈ 8.4 h serial,
p80 ≈ 12.0 h serial. Translation execution is not the calendar
bottleneck; review, integration, and gates are.

### What this does not cover

- **Claude tokens are unknown everywhere** (idiomatic editions, stubs,
  judge tests, probes, prereq, integration, coordination). The rates
  above are Codex-metered implementation only; total program tokens
  are strictly larger by an unmeasured amount.
- Review/fix rounds by the opposite family, adversarial review,
  test-file translation beyond the 2 sampled, the sqlc generator +
  generated layer, platform/entry-point code, dashboard/eoas
  adjustments, ee clean-room stubs, hosted conformance, and failed
  attempts (one observed, cost unknown).
- **Sample bias**: D1 sample exhausted the old D1 population (the
  regraded subset is 5 of the new 60, all from helpers/types/version —
  no router/mcptools/services leaves sampled); D2/D3 samples are
  purposive, risk-weighted, and larger than population medians;
  throwaway quality bar (no tsc in pilot env, seams instead of real
  dependencies) vs merge bar. Rates will move; the cap below is a
  planning bound with checkpoints, not a promise.

## 4. Token cap proposal

- **Translation (Codex-metered, 203-file population): cap 9.0M
  tokens** — the p80 median-sum (8.78M, 8.93M at 71-file D3) rounded
  up. Checkpoint at 4.5M or 100 files, whichever first: re-fit grade
  rates from fan-out ledgers and re-forecast before spending the
  second half.
- **All-in program cap: 18M metered-equivalent tokens** for stages
  4–6 (core parity): translation p80 8.8M × ~1.5 for opposite-family
  review + fix rounds × ~1.25 for test translation, generator,
  platform, and glue ≈ 16.5M, rounded up with failed-attempt margin.
  The multipliers are estimates, not measurements — the pilot's
  review side was Claude and unmetered (§2 measurement limits).
  **Test-translation scope inside this cap is the plan §4.3 scope
  only:** in core parity, only the P0 core packages' tests
  (protocol/bucketing/signing/publishing) are ported to `*.test.ts`;
  the rest are replaced by the blackbox judge, with a replacement or
  exclusion reason recorded per excluded test. Translating the whole
  MIT test population (153 files / 27,950 LOC) is **outside** the
  cap: at the pilot's measured test rate (319 tokens/LOC, §2) it
  alone would cost ≈8.9M tokens. If that scope is ever wanted, it
  needs its own cap decision, not absorption into the 18M.
  Condition: fan-out ledgers must meter the Claude side (session
  token reports per shard) or the cap only binds half the spend.
  **Cap verification condition:** at the 100-file checkpoint (or
  4.5M translation tokens, whichever first), re-estimate both caps
  from fan-out ledgers *including the test-translation scope actually
  being ported* and the now-metered reviewer tokens, before spending
  the second half; re-estimate again at the stage-4 exit. Exceeding
  12M before core parity is demonstrably close triggers a scope/pace
  decision, not silent continuation.
- For scale: this replaces the plan's pre-pilot Astra range (core
  26M–96M tokens) with a measured basis roughly 3–5x lower, mostly
  because per-file implementation cost measured far below the
  assumption. The remaining uncertainty is review/integration, not
  translation.

## 5. Calendar estimate (updated)

Assumptions: 4–6 parallel implementer shards with disjoint package
ownership, 1 integrator/coordinator, quota bands as in the plan
(<40% normal, 40–70% astra reserved, ≥70% fan-out stops), hosted/
device gates pursued in parallel and not blocking translation.

| Milestone | Plan estimate | Updated estimate |
|---|---|---|
| Stage 4 skeleton + interface freeze (D-20/21/22, D-4 driver spike) | 2–3 person-weeks | 1–2 calendar weeks |
| Stage 5 fan-out translation + review/integration | 2.5–4.5 person-weeks | 3–6 calendar weeks (execution ≈12 h p80 serial; review queue and seam reconciliation dominate) |
| Stage 6 core parity (conformance, shadow, hosted gates) | 2–3 person-weeks | 2–4 calendar weeks, gated on hosted/device access |
| **Core parity from now** | 11–18 weeks (stages 0–6) | **6–10 calendar weeks** |
| Full MIT parity (stages 8–9 included) | 24–40 weeks | **16–28 calendar weeks** |

These are estimates contingent on quota availability (shared
subscription) and on hosted environments being provisioned when
stage 6 needs them; a ≥70% quota week pauses fan-out by rule.

## 6. Model allocation (confirmed from pilot evidence)

| Grade | Implement | Review | Evidence |
|---|---|---|---|
| D1 | terra medium, bundled by package (4–8 files), signature-only context | Sample deep review (≥25%) + all files with risk signals | Overhead-dominated; rework only on subtle semantics, not leaves |
| D2 | sol medium | Opposite family, 100% | 8/8 first-pass; defects found were rulebook gaps review/double-translation surfaces |
| D3 | astra high | Opposite family, 100%; dual review (equivalence + failure/security) for signing/rollout/manifest/SQL-tx | Failures were shared rulebook gaps; dual review is where they surface |
| D4 / rulebook / freeze | astra xhigh + Claude cross-check | Coordinator gate | Amendments and interface freezes are not implementer discretion |

Double translation was a pilot instrument; in fan-out it is replaced
by dual review, and re-used only where a rulebook ambiguity is
suspected. Quota bands unchanged.

## 7. Structural blockers and remaining gates

**Translation-structure blockers: none found. That is the whole
claim.** Bucketing, signing (incl. sealed-key AAD asymmetry and
rotation fallback), manifest composition with surf stamp,
channel/rollout SQL on the Go schema with transaction atomicity,
bsdiff diff core, stateless wiring, and pooler transaction semantics
all have local evidence. Unproven, and not covered by that claim:
service/keyStore logic (integration 1–2 ran on glue reimplementation
standing in for the untranslated packages), hosted/device behavior,
the bzip2 codec (G-17, undecided), history-import memory at real
scale, and the D-5 session-lock replacement. The one demonstrated
failure mode (session advisory lock leaking through a transaction
pooler) is the already-inventoried G-05, with D-5 as its decision
item — a design constraint whose replacement is still unproven, not
a resolved non-blocker.

Remaining gates before/within stage 4–6:

1. **Edge streaming proof** — multipart flush/backpressure and
   bounded-memory hashing on a real edge runtime (local spikes pass;
   D-9 still open).
2. **Real hosting** — Workers/Vercel/Supabase Edge deploys: signed
   manifest/directive, Postgres via Hyperdrive/Supavisor (integration
   3 repeated per pooler), dashboard/MCP auth on a real domain,
   staged-upload kill/retry against a real store.
3. **Real devices** — iOS + Android apply an update from at least the
   edge deployment; download interruption on device.
4. **Live judge 32 cases — live-proven.** `scripts/judge/live.mjs`
   against the Go oracle + Postgres passes all 32 cases in CI
   (including the 8 rollout/surf cases), so rollout/surfing coverage
   no longer waits on this. Still open beside it: the full 52-unit
   migration chain (57 files) under the goose runner and the D-17
   fail-closed fixtures.
6. **Integration cross-verify and shared-DB direction** (planned,
   not done in the pilot): Go-sealed key blob opened by TS and
   TS-sealed opened by Go (integration 2 cross-verify); job enqueue
   through the real queue path, Go-writes→TS-reads on a shared
   database, and integration 3 repeated through a transaction
   pooler (integration 3 remainder).
7. **Unproven subsystems** named in the judgment above: real
   `internal/services` + `internal/keyStore` translation replacing
   the integration glue, bzip2 codec choice (G-17) with
   history-import memory measured at real scale, and the D-5
   session-lock replacement proven on a pooled path.
5. **Stage-4 freezes** — stdlib home/API (D-20), marshal/decode
   generation (D-21), async-coloring inventory (D-22), driver choice
   (D-4), router implementation (D-6), River replacement (D-10),
   bcrypt (D-11), X.509 (D-12), bzip2 codec (G-17).

Stage-4 readiness: rulebook amended, difficulty population fixed,
unit costs measured, integration composition proven locally. What
stage 4 must produce first is the frozen interface set (errors,
stdlib, clock, stub shapes, generated-layer type table) — fan-out
before that freeze would re-create the pilot's per-shard inventions
at scale.

## 8. Regression re-run (post-integration, 2026-12-31)

- Pilot tests + integration: Node 158 tests, 156 pass, 2 skipped
  (known idiomatic divergences C-1/R-1), 0 fail; Bun 151 tests
  (counting differs), 149 pass, 2 skipped, 0 fail.
- D3 judge (`judge-d3.mjs`), both editions, Node and Bun: 422/422
  each, bulk bucketing 2,000 devices × 2 salts, 0 mismatches.
- Stage-1 judge (`scripts/judge/run.mjs`), Node and Bun: GREEN,
  mutations 18/18 detected. Black-box self-test: 45/45 GREEN.
- No regression from the integration shard (it added tests and docs;
  pilot translations untouched).
- Pilot tests and `judge-d3.mjs` are deliberately **not** wired into
  CI: the pilot is throwaway, discarded after this PR merges, and
  stage 4 replaces it with a judge over the real translated code.
  Known pilot defects that must not be copied into fan-out code are
  listed in `scripts/porting/pilot/README.md` ("Do not copy").
