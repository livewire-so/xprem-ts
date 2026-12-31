# Stage-3 shakedown pilot: sample selection and measurement plan

Stage 2 output, 2026-12-31. The pilot is a prediction gate, not the start of
fan-out: its output is (a) rulebook amendments, (b) per-grade measured
token/time/rework distributions that replace the plan's estimates, and
(c) a go/no-go input. Pilot code is throwaway by default and does not merge
as-is. Rules: `PORTING.md`; gaps referenced as G-xx:
`docs/porting/gap-inventory.md`.

## Sample composition vs plan

Plan §6 stage 3 requires D1 8–12, D2 6–10, D3 3–5, cross-package
integration 2–3, mandatory bucketing/hashing + signing/JSON + SQL-handler
files, double translation concentrated on D3 and some D2, and the
portability pilot combined. Selected: **D1 10, D2 8, D3 5, integration 3**,
plus 5 structural probes that are feasibility checks, not translation
samples.

### Grading caveat that shapes the D1 sample (decision item D-19)

`MAPPING.tsv` grades only **8 MIT production Go files as D1** (the other
343 D1 rows are tests and already-TypeScript apps). A D1 sample of 8–12
therefore exhausts the D1 production population and cannot be extrapolated
as a random sample; two of the eight (`types.go` 496 LOC with 34
`omitempty` fields, `metrics.go` 278 LOC with the Prometheus registry) are
also implausible as "simple leaf" files. The pilot takes all 8 plus 2 D1
test files, treats `types.go`/`metrics.go` as **regrade probes**, and
reports D1 statistics with and without them. Before fan-out the coordinator
should regrade small D2 leaf files into D1 (or accept that D1 unit costs
describe almost no remaining work). D2/D3 selections below are purposive
(risk-weighted), not random; the measurement plan states the resulting
bias instead of hiding it.

## D1 sample (10 files, 1,186 LOC)

| File | LOC | Why |
|---|---:|---|
| `internal/version/version.go` | 3 | Floor cost: smallest possible file, measures fixed per-file overhead (context, review) |
| `internal/helpers/url.go` | 12 | URL escaping semantics (§3) in miniature |
| `internal/helpers/string.go` | 17 | String predicate translation |
| `internal/helpers/time.go` | 21 | Time formatting (§8) |
| `internal/types/update_feed_cursor.go` | 63 | Base64 cursor encoding, byte-exactness (G-30) |
| `internal/validation/validation.go` | 206 | Regex/Unicode validation surface |
| `internal/types/types.go` | 496 | **Regrade probe**; also the JSON struct/`omitempty`/RawMessage definition site the encoder must match (§4) |
| `internal/metrics/metrics.go` | 278 | **Regrade probe**; Prometheus registry/global state (G-12, G-21) |
| `internal/types/update_feed_cursor_test.go` | 65 | Test-translation cost baseline (§1) |
| `internal/types/asset_mapping_test.go` | 25 | jsonb asset-mapping assertions (G-30) |

## D2 sample (8 files, 1,614 LOC)

| File | LOC | Why |
|---|---:|---|
| `config/config.go` | 445 | Env/defaults/fatal-startup surface, 110-key compatibility (G-22); largest D2, tests size scaling |
| `internal/repository/channel_postgres.go` | 196 | Standard SQL repository handler (mandatory SQL-handler class, D2 instance) |
| `internal/handlers/branch_list_handler.go` | 112 | Standard HTTP handler, request-ID/time direct calls (G-20) |
| `internal/router/router.go` | 72 | gorilla/mux `SkipClean`, middleware order (G-23, D-6 evidence) — **double translation** |
| `internal/cache/localCache.go` | 271 | Mutex/TTL sweep/map-range (G-02, G-04, G-09) — **double translation** |
| `internal/jobs/client.go` | 178 | River construction, queues, periodic jobs (G-07, D-10 evidence) |
| `internal/objectstore/s3.go` | 229 | SigV4 presign, SDK replacement (G-18) |
| `internal/middleware/logging_middleware.go` | 111 | Panic recover site, log contract, redaction (G-21) |

## D3 sample (5 files, 1,402 LOC) — all double-translated

| File | LOC | Why |
|---|---:|---|
| `internal/rollout/bucketing.go` | 35 | **Mandatory bucketing/hashing**: SHA-256 → BE uint64 → float division order (§2); tiny file, extreme correctness density |
| `internal/crypto/crypto.go` | 314 | **Mandatory signing**: RSA PKCS#1 v1.5, PEM DER dispatch, AES-GCM seal, MD5/SHA-512, x509 minting, keygen (G-13–G-15) |
| `internal/update/updates.go` | 580 | **Mandatory signing/JSON body composition**: manifest shaping, RawMessage, errgroup blob verification, channel+WaitGroup site (G-03) |
| `internal/repository/rollout_postgres.go` | 186 | **Mandatory SQL handler, hard instance**: rollout transactions — guarded insert, percentage updates, and the `WithTx` promote path (repoint + delete in one transaction). There is no `FOR UPDATE` in the rollout queries; row-locking coverage comes from the queries that actually use it (admin-user and device-identity paths), not from this file (G-06) |
| `internal/handlers/manifest_handler.go` | 287 | Protocol surface: headers, httpsfv manifest filters, directive selection (G-23) |

Alternates if a selected file proves unrepresentative or blocked:
`internal/services/signing_keys.go` (196, D3, key rotation),
`internal/bucket/upload.go` (201, D3, staged upload + `WithoutCancel`
cleanup), `internal/crypto/password.go` (83, D3, bcrypt G-14),
`internal/oauth/token.go` (317, D3, JWT/refresh rotation). Substitution
keeps the mandatory classes covered and is recorded with the reason.

## Cross-package integration (3)

Integration runs on the pilot translations plus minimal glue/stubs for
untranslated dependencies; stub cost is measured separately and never
counted as translation cost.

1. **Manifest read path** — `manifest_handler` + `bucketing` + `updates`
   composition + protocol-cache behavior, against the stage-1 judge
   fixtures (signed multipart, directive). The seed prerequisite for the
   rollout-boundary and surfing-refusal cases has landed (fixture
   version 3): a separate `rollout` channel with an active 50% rollout
   (fixed rollout-row UUID as the known salt, boundary client ids within
   1e-6 of the threshold) and a `surf-blocked` channel, plus surf
   honoured/refused cases on the production channel; the plain
   production cases are unchanged. The eight new cases are
   handler-derived and self-test-pinned but **not yet live-verified**
   against the Go oracle, so this integration may claim
   rollout/surfing coverage only after `scripts/judge/live.mjs` passes
   the 32-case sequence. Proves the P0 read contract end to end for the
   seeded cases.
2. **Signing-key lifecycle** — `crypto` + key-store sealing (AAD main vs
   additional key) + pre-sign/rotation fallback, cross-verified Go↔TS.
   Proves §9 including the main-key AAD trap.
3. **Shared-database publish/rollback** — `channel_postgres` +
   `rollout_postgres` + job enqueue semantics on one Postgres, Go writes →
   TS reads and reverse, through a transaction pooler. Proves §10/G-05–G-07
   assumptions or falsifies them before fan-out.

## Portability structural probes (combined pilot, plan §6)

Feasibility only; full implementation stays in its scheduled stage.
Each probe ends in a written pass/fail with evidence, not code to keep.

| Probe | Evidence required | Gap |
|---|---|---|
| Signed manifest on every runtime + real device | Deploy pilot read path to Node, Bun, Workers, Vercel, Supabase Edge; iOS+Android device applies update from at least the edge deployment | G-13, §11 |
| Postgres transaction/lock through poolers | Integration 3 repeated direct vs PgBouncer/Supavisor transaction mode vs Hyperdrive; advisory-lock failure mode demonstrated, not assumed | G-05, G-06 |
| Large upload/download interruption + retry | Staged upload killed mid-transfer and at mark; no incomplete update visible; retry idempotent | G-11, G-13 |
| stateless / bsdiff / expo-import structure | Production patch path `bsdiff.Diff` (`internal/bsdiff/bsdiff.go`, 223) + its k-gram index `newKgramIndex` (`internal/bsdiff/sparse.go`, 104) + bzip2 codec spike with CPU/memory numbers on representative bundles, patch bytes compared against Go `Diff` — not `qsufsort.go`, which only `DiffReference` uses and production never calls; expo-import history download path (`expoimport/history.go` excerpt) bounded-memory check; stateless wiring inventory | G-17, G-13 |
| Dashboard/MCP auth on a real domain | HS256 session + OAuth token verification and MCP tools/list per principal on a deployed domain (cookies, CORS, audience) | G-16, §9/§11 |

Real-device and real-hosting probes need coordinator-provided
environments/accounts; the pilot must not substitute local emulators and
call it a pass (emulator = development gate, real hosting = release gate).

## Double translation

All 5 D3 files and 2 D2 files (`router.go`, `localCache.go`): one
translation strictly by the rulebook, one by a senior-style implementer
given the same inputs but told to write idiomatic TypeScript. The diff is
classified line-by-line into: rulebook correct / rulebook missing /
rulebook wrong / style-only. Every non-style finding becomes a `PORTING.md`
amendment or a gap-inventory item before fan-out; repeated findings are
fixed in the rulebook and the affected sample regenerated, per plan §6.

## Model allocation hypothesis (to be tested, plan §7.2)

| Grade | Implement | Review | Hypothesis under test |
|---|---|---|---|
| D1 | Codex sol/terra medium, parallel | Muse subagent, sample deep review | D1 unit cost is overhead-dominated; cheaper model does not raise rework |
| D2 | Codex sol medium–high or Muse subagent | Opposite family, 100% | Review catches more than a model upgrade would |
| D3 | Codex astra high | Opposite family; 2 reviewers for signing/rollout/manifest/SQL-tx (equivalence vs failure/security) | Double translation + dual review is worth its cost only at D3 |
| D4 | astra xhigh + Muse cross-check | Coordinator gate | Rulebook amendments from pilot diffs need D4, not implementer discretion |

Quota bands (plan §7.2/§11.10): <40% weekly — as above; 40–70% — astra
xhigh only for D4/core review, rest sol-medium/Muse; ≥70% — stop Codex
fan-out, integration/security xhigh reserve only. Record quota before/after
each batch; a pilot run that cannot state its token cost has failed its
purpose regardless of code quality.

## Measurement plan

Per file, record in a pilot ledger (one row per attempt, including failed
and abandoned attempts — excluding them understates cost):

- identity: file, grade, LOC, mandatory class, double-translation side;
- context: input tokens by component (rulebook excerpt / source /
  dependency signatures / tests), so context packaging (§7.4) can be tuned;
- cost: implementer tokens in/out, reviewer tokens, fix-round tokens,
  wall-clock per phase, model + reasoning level, quota delta;
- outcome: first-submission judge result, review findings by severity and
  class (rulebook missing/wrong, semantics, style), rework rounds,
  `TODO(port)`/`any` counts, final acceptance or abandonment reason.

Aggregation: per grade, report median and 80th-percentile tokens/file,
tokens/accepted-LOC, wall-clock/file, first-pass rate, rework rate;
D1 reported with and without the two regrade probes. Re-estimate fan-out
as Σ over remaining files by (regraded) difficulty of the grade median,
with the p80 as the planning upper bound, plus measured integration/stub
overhead as a separate line. State the biases explicitly in the gate
report: D1 population exhausted, D2/D3 purposive risk-weighted selection,
dependency stubbing, throwaway-code quality bar vs merge bar.

## Sequencing and gates

1. Prerequisites: stage-1 remaining gate items that the pilot depends on
   (seeded Go-vs-Go black-box baseline; Postgres-backed judge cases) —
   pilot results measured against an unverified judge are not evidence.
2. D1 batch first (calibrates overhead and context packaging cheaply),
   then D2 and D3 in parallel disjoint ownership, integration last,
   portability probes alongside D3.
3. Exit: rulebook amendments merged, per-grade measured distributions and
   revised fan-out estimate + model allocation presented, structural
   probes pass/fail with evidence, unresolved structural blockers named.
   Fan-out does not start with an unresolved structural blocker
   (plan §6 stage 3).
