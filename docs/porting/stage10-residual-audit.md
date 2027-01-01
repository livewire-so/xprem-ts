# Stage 10 shard C: residual verification audit (locally closable remainder)

Base: `main` 29bf281 (PR #31 merged). Scope: every document under
`docs/porting/` (stage 6 gate table, `stage7-gates.md`, `stage8.md`,
`stage9.md` and its four ledger shards, `legal-review-checklist.md`,
`stage6-hosting.md`, plus the supporting inventories) and the 5
`pending` rows in `MAPPING.tsv`, audited for verification items that
are not yet closed. This shard changes no code, no database, and no
ledger row; items needing code are listed, not implemented. No public
publish, real deployment, billing, or legal judgment was performed.
ee originals were not read.

Classification:

- **(a) Closable locally now** — code, test, CI-wiring, review, or
  documentation work on a local/CI stack. Concrete method included.
  Items closed by documentation alone are declared closed in
  section (d) with evidence; code items note overlap with the other
  stage-10 shards where the branch names indicate it
  (`stage10/ui-e2e`, `stage10/mixed-race`; shard assignment inferred
  from branch names, no open PR existed at audit time).
- **(b) Real hosting / device / cloud required** — release gates in
  the `stage6.md` sense; local green does not close them.
- **(c) Legal / owner decision required** — no engineering conclusion
  is drawn on these.
- **(d) Already closed, document stale** — closed here by declaration
  with the evidence pointer, so the stale wording stops being read
  as an open item. The historical documents are not rewritten; this
  section is the correction record.

Headline: production-code translation residual is **0** (MIT
production Go pending 0 since stage 5; ledger `pending` is exactly
the 5 external-gate rows below). Locally closable *verification*
residual is **not 0**: section (a) lists 18 items, of which the only
missing production behaviour is the gate-16 cleanup job (A-1); the
rest are harness/CI/review/documentation gaps. Everything else is
(b) real-environment verification or (c) owner/legal decisions.

## Ledger pending 5 (measured at base)

`MAPPING.tsv`: ported 730, stub 266, excluded 87, pending 5,
generated 4, ts-only 144.

| Row | Gate that ends it | Class |
|---|---|---|
| `.github/img/dashboard-sso.jpg` | legal retain/remove (checklist item 5) | (c) C-5 |
| `.github/img/dashboard-token-restrictions.jpg` | legal retain/remove (checklist item 5) | (c) C-5 |
| `.github/img/observe-metrics.png` | legal retain/remove (checklist item 5) | (c) C-5 |
| `.github/img/observe-overview.png` | legal retain/remove (checklist item 5) | (c) C-5 |
| `test/load/loadtest.js` | hosted load gate runs it as-is, or a replacement supersedes it | (b) B-5 |

No other ledger row is pending. In particular the 68 eoas rows, 137
dashboard/control-center rows, 151 Go-test rows, and 34 deployment
rows dispositioned in stage 9 are terminal; their recorded residuals
are re-listed below under (a)/(b) so they are not lost.

## (a) Closable locally now — 18 items

### A-1. Gate 16: staged-upload cleanup job + retention tests (code; no shard overlap)

Still open exactly as `stage7-gates.md` left it: no cleanup job in
`internal/jobs/` (periodic infrastructure only, re-checked at base);
incomplete uploads never become visible (staged → hash-verify → CAS
promote), but stale staged objects are never reaped, and rollback /
old-runtime / incomplete-download reference protection is not
evidenced in code or tests. This is the only missing production
behaviour found by this audit. Method: periodic job over the staged
prefix with an age threshold, reference check against update/asset
rows before delete, retention tests (rollback target, old-runtime
asset, in-flight download reference all survive; unreferenced stale
staged object reaped), single-fire via the existing periodic
contract. No DB schema change is implied; if the reference check
needs a new index that is a separate decision.

### A-2. Gate 15 remainder: emergency-block equivalence + incident-trace statement (documentation; declared here)

`stage6.md` gate 15 stays "in progress" until (i) the emergency
publish block equivalence is recorded as intentional in operator
docs and (ii) gate 16 lands. (i) is closed by this declaration:
there is no dedicated emergency publish-block switch (re-checked at
base; the only publish-block mechanism is the active-rollout guard),
and the intentional community-mode equivalent is rollout stop +
known-good republish, timed at 75–81 ms in the stage-7 recovery
rehearsal. Incident trace in community mode rests on structured
logs + `/hc`/`/ready`/`/metrics`; the audit-log surface is a 501
stub by design and no audit trail is promised. Remaining mechanical
step: mirror these two sentences into the operator-facing deployment
docs (`platform/node/README-deploy.md` or README) — a documentation
edit outside this shard's file scope. Gate 15 then closes when A-1
lands.

### A-3. Stateless AnyViewer read hangs on external provider lookup (code + recorded divergence; no shard overlap)

`stage7-gates.md` finding 2 remains: stateless dashboard reads
depend on an external Expo provider app-name resolution with no
tight timeout (`internal/providers/expo/expo.ts` records "no GraphQL
timeout, matching Go" at base). Method: either add a bounded
timeout + cached fallback on the dashboard read path and record it
as an intentional divergence in `compatibility.md`, or record the
hang as accepted Go parity with an operator note. The choice is a
small owner-visible divergence decision (see C-7); the
implementation and a stubbed-provider test are local either way.

### A-4. `mixed-race.mjs` adoption into CI (CI wiring; overlaps `stage10/mixed-race`)

`conformance.yml` seeded job runs `mixed.mjs` but not
`mixed-race.mjs` (re-checked at base); stage 9 left adoption as a
follow-up decision. The narrowed upstream-defect-parity criterion is
already fixed in the harness and evidenced 7 clean local runs.
Method: add the harness to the seeded conformance job (or a
manual/weekly job like `eoas-e2e.yml` if runtime cost argues for
it), with the tolerated-collision count surfaced in job output.
Presumed to be the `stage10/mixed-race` shard's scope; do not
duplicate.

### A-5. Real-UI management E2E harness, dashboard gate (c) (harness; overlaps `stage10/ui-e2e`)

Stage 9 promoted the 127 dashboard rows on handler tests (33/33)
with gate (c), real-UI management E2E, explicitly unmet: no browser
harness exists in the tree. This is closable locally — seeded
server + database + browser harness against the MIT screens
(apps/branches/channels/rollouts/API keys/signing keys/auth) — and
needs no hosting. Presumed to be the `stage10/ui-e2e` shard's
scope; do not duplicate. Note the D-17 limits: in DB mode most
app-scoped dashboard routes refuse 403 by design, so the harness
must assert the section-7 contract, not Go-dashboard behaviour.

### A-6. `scripts/test-docker-nonroot.sh` CI wiring (CI wiring; no shard overlap)

Verified by reading in stage 9, never executed: no Docker locally
and `docker.yml` does not run it. Method: run it in `docker.yml`
against the built image (uid/gid, `/hc`, migration-history
expectations). One workflow step; closes the last unexecuted
deployment script.

### A-7. Bun CI list omits `internal/services/stage9_p0_gaps.test.ts` (CI wiring; no shard overlap)

Stage 9 recorded Bun coverage of the new P0-gap file as not claimed:
the Node list globs `internal/services/*.test.ts`, the Bun list in
`judge.yml` names three services files explicitly (re-checked at
base). The file passes under Bun locally (5/5). Method: add the
file to the Bun list.

### A-8. Security F-5 remainder: signing-key load warning + judge fixture (code/test; no shard overlap)

`stage6-security-review.md` F-5 (low) recommendation not yet
evidenced: operator-visible warning/metric when a configured
signing key fails to load, and a judge fixture asserting
"key configured but unreadable ⇒ manifest 500, never unsigned".
The fail-closed behaviour itself is already in code; this is the
alarm + regression fixture. Method: warning log/metric at the
key-store load site, blackbox or unit fixture with an unreadable
key.

### A-9. Security F-1 remainder: D-17 differential fixtures on Go-written restriction rows (harness; no shard overlap)

F-1 is closed in code (community policy proves no restriction rows
before allowing a key), but the review's remaining line stands:
differential fixtures against Go-written restriction rows in the
seeded conformance gate are not yet evidenced. Method: seed
restriction rows exactly as the Go build writes them (allowed-IPs
and branch-rule rows), assert TS refusal for restricted keys and
allowance for unrestricted keys in the seeded job.

### A-10. Security review "not covered" items that are local (review; no shard overlap)

Three of the four uncovered areas in `stage6-security-review.md`
are local work: (i) fresh adversarial pass over the wired
composition root (F-1/F-2 were its acceptance criteria; the root
itself was out of scope), (ii) dashboard SPA XSS surface (only
server headers were checked), (iii) dependency supply-chain /
lockfile review as a release-process step. The fourth, live-cloud
credential handling, is B-1. Method: read-only review shard in the
stage-6 format; findings filed, not silently fixed.

### A-11. Dashboard whole-app lint: 51 pre-existing problems (code hygiene; no shard overlap)

Recorded in stage 9; lint is not a CI gate for the dashboard, so
nothing enforces the count going down. Method: fix or explicitly
baseline the 51, then decide whether lint joins `push.yml`. Not a
parity gate; listed so the number is not rediscovered as news.

### A-12. eoas test flake hardening (test infra; no shard overlap)

Two recorded flakes, both local: (i) eoas unit suite under the
default parallel pool failed 6/209 on the small VM, 209/209 serial;
whether the `test-eoas` CI job flakes on runners is an observation
item — method: pin the pool config or record a clean observation
window. (ii) Cold-cache first-export byte difference in
`eoas-publish.mjs` (first run 3/14 fail, second run 14/14; CI first
run passed). Method: warm-up export or hash-stability retry inside
the harness so the documented re-run-once guidance can be retired.

### A-13. Partial-coverage Go-test rows (test additions, optional; no shard overlap)

Stage 9 closed the 94 counterpart-less Go tests as judge-replaced
(5), consolidated-covered (71, partiality recorded per row), P0 gaps
closed with new tests (5 files), P1 excluded (13). The "partial"
rows keep un-asserted Go cases (matrices, races, real-DB
concurrency; 15 partial markers in `stage9-gotest-audit.md`). These
are closed as `ported` on main-behaviour coverage; closing the
remainder is optional local test work, prioritised by P0 rows
first. Not a ledger blocker.

### A-14. P1 excluded test rows: reopening candidates (decision-gated; no shard overlap)

13 P1 files excluded, not translated: audit-event emission (4),
helm template rendering (1), Azurite integration (1), audit catalog
ee parity (1), GCP app-creation refusal (1), helpers/harnesses (5,
no behaviour of their own). If audit emission or helm rendering
enters the parity guarantee, those rows reopen — the guarantee
decision is C-7, the test work itself is local. Helm template
assertions are partly superseded by `release-dry-run.yml` helm
lint/template/package (green, stage 9 addendum); assertion-level
rendering tests remain unwritten.

### A-15. Two by-design unported test cases (optional; no shard overlap)

`TestLargeBundles` (bsdiff; env-gated and skipped in Go itself) and
the logging-middleware flush case (no TS surface; divergence
recorded in-file). Listed for completeness; closing either needs a
reason beyond parity bookkeeping.

### A-16. Shadow shared-cache isolation evidence (local harness; no shard overlap)

Stage-7 shadow run used process-private caches, so shared-cache
isolation (distinct namespace or disabled cache on the shadow leg;
cross-client manifest confusion = 0) is not evidenced. Method:
re-run `shadow.mjs` with both legs on one local Redis, separate
namespaces, assert diff 0 and no cross-client envelope leakage,
including the convergence-lag measurement under shared Redis
(local-cache lag was 60.3 s). Production-shaped shadow stays B-6.

### A-17. Local recovery depth: pg_dump restore rehearsal (local procedure; no shard overlap)

Stage-7 recovery used a template-database copy because the embedded
Postgres shipped no `pg_dump`. Method: rehearse restore from a real
`pg_dump` artifact locally (client tools installed) with the same
reference-consistency checks. PITR, signing-key loss/rotation, and
CDN switch remain hosted rehearsal items (B-6).

### A-18. Recurring upstream check (procedure; no shard overlap)

`upstream-check-20270101.md`: pin equals upstream HEAD, next check
one week from 2027-01-01 or immediately on a security advisory.
Not a defect; listed because it is the only dated open item in
`docs/porting/`. Method: `upstream-sync.md` procedure; a sync PR
needs human approval to merge (C-7) and ee paths stay
metadata-only.

Also local but already evidenced, so not residual: full judge
Node/Bun lists and live/stateful judge run in CI (stage 9 shard C
did not re-run them end-to-end locally; CI is the gate and is
green on `main`).

## (b) Real hosting / device / cloud required — 8 items

These are the `stage6.md` release gates. Until each closes on at
least one real deployment per runtime claimed as supported, that
runtime stays experimental and must not be advertised as supported.
Account/credential/billing separation per step is already tabled in
`stage6-hosting.md` section 1; creating any of it needs owner
approval (C-8).

- **B-1. Gate 7 live cloud data planes.** S3 / GCS / Azure object
  store + presign, CDN signed URLs (CloudFront, GCS direct), Expo
  provider calls, AWS/GCP secret-manager key storage — against real
  accounts including error paths. Fetch data planes + unit tests
  exist; no live run recorded. Includes the security review's
  live-cloud credential-handling gap.
- **B-2. Gate 13 per-runtime hosted conformance.** Workers +
  Hyperdrive (pooler identity, prepared statements under churn,
  cron single-fire racing, D-9 CPU-ms on the paid plan); Vercel
  (transaction-mode pooler, cron secret path, function
  duration/body limits, cold-start readiness); Supabase Edge
  (Supavisor transaction mode, deno timestamptz fidelity, CPU/wall
  limits — and the scheduler gap: periodic jobs enqueue but do not
  execute because pg_cron cannot invoke `scheduledHandler`; closing
  it needs an authenticated cron-dispatch design plus hosted
  proof); Node/Bun self-host (proxy header depth, graceful drain,
  bucket-migration probe semantics). Seeded ready-mode on edge
  runtimes has never run with platform bindings.
- **B-3. Hosted halves of gates 5/6/9.** Periodic single-fire on
  hosted multi-instance; Redis Sentinel/TLS topologies; edge
  streaming CPU/memory numbers on hosted plans.
- **B-4. Real-device verification.** Per supported runtime, iOS +
  Android dev/internal builds: initial update, publish pickup,
  signed-manifest verification, rollback directive, embedded
  fallback, emergency republish, key rotation with old/new builds
  coexisting (`stage6-hosting.md` section 3). Includes
  control-center runtime verification against a real Expo app
  (stage 9: typecheck + pack only) and example-app smoke use.
- **B-5. Gate 11 hosted load.** 20–50 RPS sustained + burst on a
  hosted/production-shaped stack, Go baseline first, including
  running `test/load/loadtest.js` as-is (flips its ledger row) or
  formally superseding it. Local sanity numbers exist and are not
  capacity evidence.
- **B-6. Gate 12/14 hosted halves.** Recovery rehearsal on staging:
  backup/PITR restore, hosted object-store outage semantics,
  signing-key loss/rotation, cache flush, CDN/origin switch, timed
  emergency procedure. Shadow run against production-shaped data
  over an agreed window (minimum one full publish + rollback cycle)
  with CDN/proxy in path. Shared-Redis instant invalidation and
  two-instance rate-limit counter sharing (security F-4) are proven
  here, not locally.
- **B-7. P1 feature E2E on real hosting (mit-parity R6 remainder).**
  MCP OAuth live flow, bsdiff generation/serving end-to-end,
  stateless mode with secret-manager key storage, expo-import live
  run, multi-storage semantics per provider. Code exists for all;
  evidence does not.
- **B-8. Release execution verification (publish-adjacent).**
  Prerelease-tag dry run in an owner namespace, multi-arch image
  build, cosign sign + independent verify, npm provenance identity,
  post-release pull/boot/chart-install/`npm view` checks per
  `version-compatibility.md`. Blocked behind (c) items; no publish
  is authorized by this audit.

## (c) Legal / owner decision required — 8 items

- **C-1. Legal checklist item 1:** ee license substitution clause vs
  community fallbacks (deny/no-op surfaces and user-visible
  wording). Publish-blocking for any public distribution.
- **C-2. Legal checklist item 2:** clean-room provenance record
  sufficiency; whether per-stub author/date logs or contributor
  attestations are required before outside contributors touch stub
  areas.
- **C-3. Legal checklist item 3:** license notices — root
  `LICENSE.md` dual-license preamble rewrite, third-party notices,
  and the measured gap that neither npm tarball contains
  `LICENSE`/`NOTICE` (mechanically gated in the publish workflows;
  engineering applies the decided text).
- **C-4. Legal checklist item 4:** names/namespaces — trademark
  review for the npm names and image/chart names, registry state
  (in-tree versions already exist on the registry below its latest;
  downgrade guard refuses), provenance `repository` identity, GHCR
  namespace including the `ghcr.io/OWNER/xprem` placeholder in
  `helm/values.yaml`, and whether deprecated-name copies continue.
- **C-5. Legal checklist item 5:** retain/remove for the 4
  ee-feature screenshots (the 4 pending ledger rows) and fixture
  confirmation for `test/keys/` and example-app certificates
  (artifact scans already block them mechanically).
- **C-6. Tag-protection ruleset:** extend the GitHub ruleset to
  `eoas-v*` and `control-center-v*` (owner setting, noted in
  `create-tag.yml`; stage 9 remainder). Read-only ruleset listing
  at audit time returned nothing usable, so current coverage is
  unverified here — owner to confirm.
- **C-7. Product/guarantee decisions:** literal-zero dashboard
  ee imports vs the confirmed stub boundary (31 import sites in 19
  MIT files, all resolving to stubs); audit-emission / helm-rendering
  entering the parity guarantee (A-14); stateless provider-timeout
  divergence vs Go parity (A-3); Go community-mode differential —
  the Go oracle is the full upstream build and the MIT config
  surface has no community toggle, so "matches Go community mode"
  cannot be evidenced locally and the criterion either narrows
  explicitly or waits for an upstream toggle; Supabase cron-dispatch
  design (B-2); first-tag versions and the 1.0.0 criteria in
  `version-compatibility.md`; human approval of any upstream sync
  PR (A-18).
- **C-8. Accounts, credentials, billing approvals** for every (b)
  item, per the `stage6-hosting.md` section 1 table (paid plans are
  realistically required for CPU/connection-sensitive measurements;
  free-tier numbers do not close gates).

## (d) Already closed, document stale — 14 declarations

Each item below reads as open in an older document and is closed by
later evidence. Declared closed here; the historical text is left
as the record of its stage.

- **D-1. Stage-6 gate 3 (eoas E2E) "in progress"** — closed
  (development) in `stage7-gates.md` (publish/republish/rollback/
  group/runtimeVersions driven unmodified, 14/14 + 8/8), and the
  separate CI job's first run is green (`stage9.md` addendum,
  `eoas-e2e.yml` run 53033416791).
- **D-2. Stage-6 gate 4 (mixed operation) "in progress"** — closed
  under the stage-8 narrowed criterion (upstream-defect parity for
  the `pk_updates` 23505 collision, Go-vs-Go reproduced); sequential
  13/13 twice and race 16/16 in 7 clean runs re-evidenced in stage
  9. Only CI adoption of the race harness remains (A-4).
- **D-3. Stage-6 gates 11/12/14 "hosting-wait, no rehearsal
  recorded"** — local halves done in stage 7 (load sanity 20/50 RPS
  0 errors; recovery rehearsal 13/13; shadow diff 0, 21/21). The
  hosted halves remain open as B-5/B-6; the gate rows' "nothing
  recorded" wording is stale.
- **D-4. Stage-6 gate 18 (config compatibility) "in progress,
  DB-mode seeded boot is the CI gate"** — that CI gate exists and
  runs: `conformance.yml` seeded ready-mode for Node and Bun plus
  seeded eoas/mixed harnesses. Closed (development).
- **D-5. Stage-6 gate 8 wording "seeded ready-mode on edge runtimes
  NOT RUN until platform bindings land"** — still true, but it is a
  (b) item (B-2), not a development-gate remainder; boot conformance
  on all 5 runtimes is closed. Reclassified, not closed.
- **D-6. `stage7.md` distribution readiness** (no TS Dockerfile,
  version stamp unwired, `--distribution` failing with 266 ee
  originals, eoas semver overwritten by server tag, pending 617) —
  all closed by stage 8 (TS image, stamp wired, 266 stubs,
  `--distribution` green, semver guard) and stage 9 (release matrix
  split, pending 5). `stage7.md` gate table rows for gates 3/4 are
  likewise superseded by D-1/D-2; its gate 15/16 row is superseded
  by A-1/A-2 (finding 1 was resolved by the stage-8 section-7 doc
  correction).
- **D-7. `stage7-distribution.md` verdict and gap list** ("no
  artifact distributable", Dockerfile/version/helm gaps, stub
  replacement plan, "what remains before publish" 1–7) — items 1,
  3, 4, 5 closed by stages 8–9 (helm lint/template/package and
  no-push docker build measured green in `release-dry-run.yml` run
  53033419985); items 2, 6, 7 survive as C-1..C-5, B-8, B-2.
- **D-8. `mit-parity-residual.md` pending-617 analysis and R1–R7
  estimates** — R1 ledger sweep, R2 dashboard, R3 eoas/auxiliary,
  R4 test disposition, R5 deployment/docs, R7 distribution boundary
  are done (pending 617 → 5); only R6 live verification remains
  (B-7). The document's counts (excluded 271, dashboard ee imports
  34, ClickHouse test inconsistency) are stage-7 measurements, not
  current state.
- **D-9. `stage9.md` body remainders** ("first CI execution still
  owed", eoas 68 pending, pending 395 → 73 table) — superseded by
  its own addendum and PR #31: both first CI executions green, 68
  rows flipped, final pending 5. The body is the pre-addendum
  record.
- **D-10. `stage9-dashboard-ledger.md` CommandPalette follow-up**
  (Observe destinations still listed) — removed in stage 9
  integration; re-checked at base, no ee destination strings remain
  in `CommandPalette.tsx`. Its gate (c) residual survives as A-5.
- **D-11. `stage9-eoas-ledger.md` "Remaining"** (first CI run +
  ledger flip) — done (D-1/D-9). Its optional items survive as A-4
  and A-12.
- **D-12. `stage8.md` "Remaining before publish"** — Go-test cap
  decision and gated ledger promotions done in stage 9; helm
  lint/template not-run note superseded by the release-dry-run CI
  evidence (D-7). Legal review and real-hosting conformance survive
  as (c)/(b).
- **D-13. Inventory/license narrative staleness** —
  `inventory.md` reconciliation note ("ee originals remain in the
  tree at stage 0 (266 files)") and `license-inventory.md` stage-0
  state / future-tense dashboard-screen removal describe stage 0,
  while the regenerated counts in the same inventory are current
  (pending 5). Current state: 0 ee originals, 266 stubs,
  `--distribution` green. `compatibility.md` import-site counts
  (23 Go + 34 dashboard) are likewise stale: dashboard is 31 sites /
  19 files after the sidebar cleanup, all resolving to stubs.
- **D-14. `stage5.md` open-gates list** (composition root still
  `pendingCompositionRoot`, real Redis, periodic single-fire) —
  closed (development) in stage 6 gates 1/5/6. `gap-inventory.md`
  G-items and `stage4-freeze.md` decisions are frozen stage-0/4
  records, not open residuals; their live consequences are tracked
  as gates above.

## Answer to the shard question

- Code translation residual: **0**. No pending production file, no
  unimplemented MIT surface found.
- Locally closable verification residual: **not 0** — 18 items in
  (a), one of which (A-1 gate-16 cleanup) is missing production
  behaviour, two of which overlap the other stage-10 shards by
  branch name (A-4, A-5), and one of which is closed by declaration
  in this document (A-2, documentation mirror step excepted).
- Everything else is real-environment verification (b, 8 items) or
  legal/owner decisions (c, 8 items). The 5 pending ledger rows map
  to C-5 (4 screenshots) and B-5 (loadtest) with no other gate.
- 14 stale-document items are declared closed/reclassified in (d)
  so they stop being carried as open work.
