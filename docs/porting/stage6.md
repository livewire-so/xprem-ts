# Stage 6: minimal operations, security, runtime matrix, shadow

Stage 6 closes core parity. This document fixes the exit criteria as a
gate table: every gate names its pass criterion, where the evidence
lives, and its state at the time of writing (base `6176511`, stage 5
wave-2 integration merged; MIT production population 199 ported +
4 generated + 1 stub + 3 excluded, pending 0 — see `stage5.md`).

Companion documents: `stage6-security-review.md` (adversarial review,
read-only), `stage6-hosting.md` (real-hosting templates, procedure,
account/credential/billing separation).

## Core-parity declaration rule

Plan basis: stage 6 exit is "core-parity items of the transition
gates pass in full, DB share/replace criteria proven" (PLAN §6 stage
6; §9 gate table; §4.6 DB criteria; §4.5 conformance). Core parity
is P0 in full plus full-runtime conformance (PLAN §6 milestone
definition; `compatibility.md` P0).

Two gate classes must not be conflated:

- **Development gates** — provable in CI / local emulation: judge
  green with mutation red, package tests, generator `--check`,
  local Postgres/Redis contracts, emulator conformance. Passing them
  proves the code; it does not prove a deployment.
- **Release gates** — provable only on real hosting: real pooler
  (Hyperdrive/Supavisor) behavior, CDN/proxy in path, live cloud
  data planes, real devices. PLAN §4.5 and PORTING.md §13 state this
  explicitly: local-emulator green is a development gate,
  real-hosting green is the release gate.

Declaration rule:

1. **Core parity (code)** may be declared when every development gate
   below is closed, including the composition root (G-22) and the
   security review with no open critical/high finding. This is the
   stage-6 exit for development purposes and the precondition for
   starting release verification.
2. **Core parity (release)** — the claim an operator may rely on —
   additionally requires every release gate below closed on at least
   one real deployment per runtime class claimed as supported. A
   runtime whose release gates are open stays "experimental" and
   must not be advertised as supported (PLAN §4.5: no permanent
   reduced tier; an experimental runtime blocks declaring general
   support complete).
3. Real-hosting gates are therefore **release gates, not development
   gates**: they do not block declaring the port code-complete, and
   code-completeness must never be reported as deployability. Any
   status report states the two declarations separately.

## Gate table

State key: **closed** (evidence exists at base), **in progress**
(work started / partially evidenced), **hosting-wait** (blocked on
real hosting, accounts, or devices; procedure in
`stage6-hosting.md`).

| # | Gate | Pass criterion | Evidence location | State |
|---|---|---|---|---|
| 1 | Composition root (G-22) | Every entry point (`cmd/api/{main,bun,workers,vercel,supabase-edge}.ts`) wires config, DB, object store, cache, services, router, jobs; `pendingCompositionRoot` deleted; `/ready` turns 200 only after migrations + wiring; probe semantics per PORTING.md §14; community-mode injections decided explicitly (RBAC visibility seam, API-key access policy — see security review F-1/F-2) | `cmd/api/boot.ts`, entry points; boot tests | in progress — boot state machine exists, root still pending in all 5 entries |
| 2 | D-21 full `--check` | `generate-marshal.mjs --check` zero-diff over **all** generated marshal files, i.e. every `*.marshal.ts` registered in `MARSHAL_TARGETS` (no `--only` orphans); CI enforces | `scripts/porting/generate-marshal.mjs`, `.github/workflows/judge.yml` | in progress — `--check` green at base, but wave-2 `--only` outputs unregistered (`stage5.md`), so coverage is partial until registered |
| 3 | eoas unmodified E2E | Unmodified eoas CLI (pinned version in `compatibility.md`) completes publish / rollback / republish / publish-group / runtimeVersions against the TS server, error semantics included; no eoas patch | judge live kit (`scripts/judge/livekit`), CI `test-eoas` | in progress — CI job exists against judge fixtures; full E2E needs gate 1 |
| 4 | Go↔TS mixed operation + no-restore return (§4.6 ③④⑤) | Same DB: Go write → TS read/modify → Go re-read and reverse; concurrent publish/rollback/auth/jobs keep invariants; Go→TS→Go return with no restore, conversion, or extra migration; migration checksums/order identical, app SQL diff 0 | `scripts/porting/check-db-contract.mjs`, postgres-contract CI, judge stateful cases | in progress — contract checks in CI; mixed-operation proof needs gate 1 + a Go build side by side |
| 5 | Periodic single-fire on real Postgres | Two+ instances racing periodic jobs produce exactly one firing per bucket (river_job unique index), incl. crash mid-fire and clock skew; mixed Go/TS ownership rule honored | `internal/jobs/client.ts` (design), real-Postgres run log | hosting-wait (real Postgres; local contract is necessary, not sufficient) |
| 6 | Real Redis | RESP wire client against real Redis: cache semantics, rate-limit counters (fixed window, TTL-on-create), startup refusal where Redis unsupported (D-18) | `internal/cache/redisCache.ts`, `platform/*/redisSocket.ts` | hosting-wait — wire client + fake-server tests exist; no real-Redis run recorded |
| 7 | Live cloud data planes | S3 / GCS / Azure object store + presign, CDN signed URLs (CloudFront/GCS direct), Expo provider calls, against real accounts incl. error paths | `internal/objectstore/`, `internal/cdn/`, `internal/providers/` | hosting-wait — fetch data planes + unit tests exist; no live run recorded |
| 8 | 5-runtime conformance | Same runtime-independent judge subset green on Node, Bun, Workers, Vercel, Supabase Edge; per-runtime exclusions recorded with reason in `compatibility.md`; signed/hashed bytes never normalized | conformance runs per runtime; exclusion ledger | in progress — Node/Bun package tests in CI; Workers/Vercel/Deno conformance not yet evidenced; real-hosting half is gate 13 |
| 9 | Edge streaming / bounded memory (D-9) | Large asset upload/download + manifest multipart streaming within Workers/Edge CPU+memory limits; incremental hashers (SHA-256/MD5/SHA-512) golden-verified; no whole-input digest on unbounded paths | `internal/gostd/crypto_sha*.ts`, `scripts/porting/spike-streaming.mjs`, hosted measurements | in progress — hashers + spikes exist; hosted CPU/memory numbers pending gate 13 |
| 10 | Security review | Adversarial review of authn/authz fallback, signing keys, presign scope, admin surface, API keys, rate-limit shared state, secret logging, SQL surface, upload path, CORS/headers, JWT; no open critical/high | `stage6-security-review.md` | closed for this round (review done; findings tracked there — F-1/F-2 must close with gate 1) |
| 11 | Load / latency sanity | 20–50 RPS sustained + burst on manifest/assets/publish paths without error-rate or p99 regression vs Go baseline; then re-baseline on measured peak (PLAN §9) | `test/load/loadtest.js`, run report | hosting-wait — harness exists; meaningful numbers need gate 1 + hosted or production-shaped local stack |
| 12 | Recovery rehearsal | DB restore → object-store / signing-key / update-reference consistency verified; per-failure recovery (DB, object store, signing, cache) rehearsed with timed emergency rollout-stop and known-good republish | rehearsal log (to be added under `docs/porting/`) | hosting-wait — no rehearsal recorded; procedure in `stage6-hosting.md` §5 |
| 13 | Real hosting / pooler / device | Per runtime: deploy via template, pooler identity + prepared-statement behavior under churn (Hyperdrive, Supavisor transaction mode), deno timestamptz fidelity, signed manifest verified on real iOS+Android devices per supported runtime, update + recovery (republish/embedded/emergency) on device | `stage6-hosting.md` checklists + run logs | hosting-wait — templates prepared this shard; no deployment performed |
| 14 | Shadow read parallel | Manifest read path shadowed against production-shaped data (Go primary, TS shadow or reverse): response diff rate 0 on normalized comparison, signatures byte-identical; writes excluded or sandboxed | shadow diff report | hosting-wait — needs gate 1 + production-shaped dataset; design constraints in §Shadow below |
| 15 | Minimal operations (PLAN §6 stage 6) | Without dashboard: app/channel/branch initial setup, publish-key issue/revoke, rollout start/stop/percentage, emergency publish block + known-good republish, deployment history / incident trace, incomplete-upload cleanup — via restricted admin CLI or internal admin API | admin API routes (`internal/router/routes_*.ts`), dashboard handlers | in progress — see audit below |
| 16 | Asset retention | Rollback targets, old-runtime assets, and objects referenced by incomplete downloads are protected from cleanup; retention policy enforced by the cleanup path, not by convention | cleanup job + tests | in progress — see audit below |
| 17 | Judge validity | Judge green on Go original, red on mutated variants (salt, comparison flip, signed-byte change, dropped transaction); rollout assignment mismatch 0 over fixed-input bulk vectors | `scripts/judge/`, mutation report (18/18 at stage-5 checkpoint) | closed (re-run required after any judge change) |
| 18 | Config compatibility | Go config/env keys + defaults boot the TS server; differences listed | `config/config.ts`, `inventory.json` env keys, `compatibility.md` | in progress — keys ported; boot proof needs gate 1 |

## Minimal-operations / retention / recovery audit (PLAN §6 stage 6)

Checked against code at base `6176511`:

- **Initial setup**: first-admin seed migration ported
  (`internal/database/postgres/migrations/20260717100100_seed_first_admin_user.ts`,
  bootstrap password held to the account password policy). App /
  branch / channel creation exists as admin API + dashboard handlers
  (ported). Not yet reachable end-to-end: gate 1.
- **Publish-key issue/revoke, rollout control**: API-key and rollout
  admin routes ported; rollout writes carry the expected-update
  guard in the TS transaction layer (`stage5.md`). Emergency publish
  block as a distinct operator switch: **not found** as a dedicated
  mechanism — today the equivalent is rollout stop + known-good
  republish. Either implement the block or record the equivalence as
  an intentional difference before declaring gate 15 closed.
- **Deployment history / incident trace**: audit-log surface is an
  ee-backed stub answering 501 (`internal/router/wire.ts`
  notSupportedGroup) — by design (clean room), so incident trace in
  community mode rests on structured logs + metrics (`/hc`, `/ready`,
  `/metrics` when enabled). Record this explicitly in operator docs;
  do not promise an audit trail the community build does not have.
- **Incomplete-upload cleanup + retention (gate 16)**: staged-upload
  → hash-verify → CAS promote semantics are ported
  (`internal/bucket/upload.ts`, `blobs.ts`), so incomplete uploads
  never become visible updates. A scheduled cleanup that reaps stale
  staged objects while protecting rollback/old-runtime/incomplete-
  download references was **not evidenced** in `internal/jobs/` at
  base. Gate 16 stays open until the cleanup job + retention tests
  exist or an existing job is pointed to as evidence.
- **Recovery (gate 12)**: no rehearsal recorded. Nothing in code
  blocks it; it is procedure + evidence, specified in
  `stage6-hosting.md` §5.

## Shadow design constraints (gate 14)

- Read path only (manifest, branch_lists, assets metadata); writes
  excluded or sandboxed. Shadow responses are never served.
- Comparison follows PORTING.md §13 normalization: multipart part by
  part, header casing/order ignored, signed/hashed bytes compared
  exactly (RSA PKCS#1 v1.5 is deterministic — a signature diff is a
  defect, not noise).
- Cache isolation: shadow must not share manifest cache entries with
  primary (cross-clientID manifest confusion is a §9 gate: 0 cases).
  Distinct cache namespace or cache disabled on the shadow leg.
- Dataset: production-shaped (real branch/channel/rollout/key
  topology), anonymized where required; device IDs fixed by fixture
  so bucketing is comparable.

## Next-stage preparation

### Upstream sync loop (weekly check procedure)

Per PLAN §8; operated from the migration side chat, not the factory
cycle. Weekly, and immediately for upstream security fixes:

1. Fetch upstream; diff pin SHA (`UPSTREAM.md`) → upstream HEAD.
2. Deterministic filter: changed files × `MAPPING.tsv` → ported
   files only. ee-only and excluded files consume no review budget;
   a new core dependency on an ee interface is recorded as a
   fallback-reconsideration signal.
3. Classify each hunk: protocol/schema/bucketing/signing/security =
   must-apply; eoas API / dashboard MIT = selective; non-core
   refactor = skip. Record apply/skip/reject + reason in
   `SYNC_LEDGER.tsv`.
4. Translate hunks into the existing TS files (never whole-module
   retranslation); scope expands to callers/SQL/tests as needed.
   Rename detection via fingerprint anchors so mappings cannot
   silently orphan.
5. Gate: `tsc` + ported tests + differential judge + golden vectors;
   protocol/security changes get old-Go → new-Go → TS three-way
   comparison. Migration additions: assess schema-compatibility
   impact and deployment order before applying.
6. Human approves the sync PR. Update pin SHA + last-sync SHA in
   `UPSTREAM.md`. CI canary periodically simulates the next sync so
   mapping breakage fails early.
7. Security-emergency path: same steps, expedited; pre-approved
   within this procedure, merge/deploy gates unchanged.

Start condition: gate 1 closed (a runnable server is what sync
regressions are judged against) and core-parity (code) declared.
Until then, upstream drift is tracked by the weekly check only
(steps 1–3), without translation.

### Deployment artifacts (Docker / npm / templates)

Start conditions, in order:

1. **Templates** (this shard): example configs under `platform/`
   plus `stage6-hosting.md`. Startable now; they describe shape, not
   a supported deployment, and say so.
2. **Docker image** (Node/Bun): after gate 1 + gate 3. The repo
   `Dockerfile` still builds the Go binary + dashboard; the TS image
   is a new artifact (dashboard static build + TS server), version-
   stamped so cache keys rotate per release. Non-root, healthcheck
   on `/hc`, readiness on `/ready`.
3. **npm package / CLI distribution**: after core-parity (release)
   for at least the Node runtime; version policy maps package
   version ↔ upstream pin (PLAN §8 stage 8). Publishing credentials
   and provenance are a separate decision, not assumed here.
4. **Helm-equivalent / grafana**: stage 8 scope (PLAN §6); start
   after Docker image stabilizes. Existing `helm/` and `grafana/`
   remain sync references until then.
