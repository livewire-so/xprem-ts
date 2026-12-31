# Stage 7 shard A: in-progress gate closure attempts (local)

Scope: stage6.md gates 3 (eoas), 4 (mixed), 11 (load), 12
(recovery), 14 (shadow), 15/16 (operations/retention), plus the
D-17 community-mode limits from stage6-hosting.md section 7. Every
gate was driven locally as far as a local stack allows; this
document records method, measured numbers, evidence level, and
what remains open and why. Nothing here is a deployment claim:
hosted/release halves stay open exactly as stage6.md defines them.

## Run environment (2027-01-01 KST)

- Base `dab9d1f` (stage7/coordinator), Node v24.22.1.
- Postgres 16.4, local embedded cluster on loopback; each harness
  seeds its own owned database via the judge seed tool built from
  this repo (`go build ./scripts/judge/seed`, Go 1.26).
- Go oracle: prebuilt local binary from the previous stage's
  tooling (built 2026-12-31), not rebuilt from the upstream pin in
  this shard. It is the full upstream build, ee included (see
  gate 15/16). Treat Go-side numbers as baseline-shaped, with that
  provenance caveat.
- eoas 2.3.0 built unmodified from `apps/eoas` (`npm ci && npm run
  build`, as the test-eoas CI job does). No eoas patch anywhere.
- New harnesses (all under `scripts/conformance/`, exit 0/1/2
  contract as in the README): `eoas-publish.mjs` (+ `pty-drive.py`),
  `mixed-race.mjs`, `shadow.mjs`, `load-sanity.mjs`,
  `recovery.mjs`, `d17-limits.mjs`. `lib.mjs` gained a
  `selfBaseURL` option (server mints upload URLs under its own
  loopback origin; needed because eoas refuses non-HTTPS
  non-loopback upload origins such as the judge's fixed
  `judge.invalid` BASE_URL — correct CLI security behaviour,
  recorded here so nobody "fixes" it in eoas).

## Gate 3 — eoas unmodified E2E: CLOSED (development)

Method: existing `eoas-e2e.mjs` (doctor, rollback, wrong-token)
plus new `eoas-publish.mjs`: a minimal real Expo project fixture
(expo ~52.0.0, react 18.3.1, react-native 0.76.9, expo-asset,
expo-constants, babel-preset-expo; ~860 packages / ~320MB install,
~60s) generated in a temp dir, driven by the shipped eoas binary
against the seeded TS server.

Results: `eoas-e2e` 8/8, `eoas-publish` 14/14.

- publish v1 `--platform all --nonInteractive --emitMetadata`:
  real `expo export` for ios+android (Hermes `.hbc` bundles),
  47s end to end, exit 0. Publish group acknowledged by the
  server; emitMetadata lists ios+android updates sharing one
  group id; manifest serves the ios update id from the metadata.
- publish unchanged: exit 0, no-change wording present, ios
  update count unchanged (2 -> 2). (Fixture note: a Metro cache
  carried over from another project poisons the first export's
  bundle bytes and defeats no-change detection; the harness starts
  cold with a project-local TMPDIR.)
- publish v2 after an App.js change + commit: 13s, manifest id
  and launch hash change.
- rollback ios: manifest becomes the rollBackToEmbedded
  directive.
- republish ios: interactive-only CLI driven under a pty
  (`pty-drive.py` expect/send; runtime-version picker, then
  update picker, arrow-down to v1). Exit 0; manifest serves v1's
  launch hash again. This also exercises the runtimeVersions and
  updates read models through the real CLI.
- publish with a wrong token: non-zero exit, wire unchanged.

Evidence level: full CLI against the TS server with a real Expo
export — the strongest form of this gate short of a hosted
deployment and a real device. CI wiring (stage-8 decision): the
fixture install is heavy, so it stays out of the default seeded
CI job and runs as a separate manual/weekly job,
`.github/workflows/eoas-e2e.yml` (`workflow_dispatch` + weekly
`schedule`), driving `eoas-e2e.mjs` and the heavy-fixture
`eoas-publish.mjs` against the seeded TS server. That workflow
has not yet run on a CI runner; its first dispatch/scheduled run
is the confirmation. The gate criterion itself (publish /
rollback / republish / publish-group / runtimeVersions, error
semantics, no eoas patch) is met locally.

## Gate 4 — Go<->TS mixed operation: sequential CLOSED, concurrency invariants CLOSED, no-5xx criterion narrowed to upstream-defect parity (stage-8 decision)

Sequential: `mixed.mjs` 13/13 re-run green (Go publish -> TS join
-> TS publish/rollback -> Go return without restore -> Go
republish TS update -> Go publish).

Concurrency: new `mixed-race.mjs`, both servers on one
DB/bucket, 7 Go+TS runs:

- R1 8 concurrent publishes (4 Go + 4 TS, same
  branch/platform/runtime): in 5 of 7 runs one publish failed
  with HTTP 500 `Internal server error processing payload URLs`;
  server log root cause: `duplicate key value violates unique
  constraint "pk_updates" (SQLSTATE 23505)` — update-id
  generation collides under same-millisecond concurrent inserts.
  Failures occurred on both Go and TS sides across runs.
- R2 identical-content publish raced Go vs TS: both 200 every run.
- R3 rollback raced against 4 publishes: no torn state; final
  manifest always the directive or a raced update; known-good
  republish restored service every run.
- R4 wrong/revoked/other-app keys raced against valid publishes:
  invalid keys 401 (4/4), valid publishes succeeded, every run.
- R5 same update republished concurrently x4: intermittent single
  500, same `pk_updates` duplicate-key root cause, both sides.
- Invariants held in every run: manifest always served a real
  update with its own launch hash, updates list exact (minus the
  failed publish), no duplicate UUIDs (rollback sentinel rows
  excluded), no corrupted state requiring repair.
- Control: Go-vs-Go (`CONFORMANCE_RACE_TS_KIND=go`, self-test
  knob) reproduced the same 500s, in that run worse (R1 500, R3
  rollback 500 and only 2/4 publishes). The collision is upstream
  Go behaviour preserved by the port, not a port regression.

Verdict: the invariant half of the criterion is evidenced;
"concurrent publish/rollback keep invariants" holds, but
concurrent same-branch publish/republish is not 5xx-free in
either implementation. Periodic-jobs concurrency was not re-run
here (stage-6 gate 5 closed development; mixed ownership rule
unchanged).

Stage-8 decision (coordinator-confirmed): the DB contract is not
changed to fix update-id generation. Instead the no-5xx
criterion is explicitly narrowed to **upstream-defect parity**,
on the evidence above -- the collision reproduces Go-vs-Go (the
control run was worse than Go+TS), occurs on both sides, and
never broke a state invariant in 7 runs. `mixed-race.mjs` now
fixes that narrowed criterion as its expectation:

- Tolerated, in the concurrent sections R1-R5 only: a failure
  that is exactly HTTP 500 with one of the three known collision
  handler bodies -- publish at the `requestUploadUrl` stage
  ("Internal server error processing payload URLs"), rollback
  ("Error creating rollback"), republish ("An unexpected error
  occurred during republish") -- i.e. the `pk_updates` 23505
  insert collision surfacing through that handler.
- Success floors still apply (R1 >=4/8 publishes, R2 >=1/2,
  R3 >=1/2 rollbacks and >=2/4 publishes, R4 >=1/2 valid
  publishes, R5 >=2/4 republishes), so a run where most writes
  collide fails as breakage, not parity.
- Everything else still fails: any other 5xx (different body,
  stage, or status), the tolerated signature outside a
  concurrent section (sequential known-good republish stays
  strict 200), invalid keys succeeding, and every invariant
  check (manifest serves a real update with its own launch hash,
  updates list grows by exactly the successful publishes, UUIDs
  unique, no torn state).
- Tolerated collisions are counted and logged per section, so
  the defect stays visible in harness output; zero collisions
  remains the expected norm.

This closes gate 4 under the narrowed criterion; it does not
claim concurrent publish is 5xx-free. If upstream fixes
update-id generation, the allowance should be removed and the
original no-5xx criterion restored. The narrowed harness has
not been re-run against a live seeded stack in the stage-8
shard that recorded this decision (syntax and signature-matcher
checks only); the next seeded CI/local run is the confirmation.

## Gate 11 — load / latency sanity: local sanity DONE, hosted gate OPEN

Method: `load-sanity.mjs`, open-loop generator, seeded local
stack, 20 and 50 RPS, 15s measured phases after 3s warmup, TS
then Go on the same database/bucket. Manifest signed/unsigned,
fixed device (warm local-cache envelope) and rotating device ids
(cache-miss path), asset fetch, publish throughput at 4-way
concurrency.

Measured (p99; error rate 0 in every manifest/asset phase,
300-750 requests per phase, generator dropped 0):

| Phase @50 RPS | TS p99 | Go p99 | ratio |
|---|---|---|---|
| manifest unsigned, fixed device | 3.9ms | 5.3ms | 0.73 |
| manifest signed, fixed device | 23.4ms | 16.4ms | 1.42 |
| manifest signed, rotating device | 15.0ms | 34.4ms | 0.44 |
| asset fetch | 12.0ms | 53.8ms | 0.22 |

At 20 RPS the same ordering held (TS p99 5.9-18.5ms). Publish
throughput was noisy across two runs (TS 12.4/s vs Go 30.3/s in
one, 17.4/s vs 17.6/s in the other) and error-prone under 4-way
concurrency on both sides (2-3 of 20 publishes failed, the
gate-4 `pk_updates` collision).

Limits: loopback, single host, generator sharing the CPU, local
disk bucket, tiny fixture assets, local-cache envelopes. These
numbers are a regression sanity check and a TS/Go ratio under
identical local conditions — no error-rate or p99 regression vs
Go at gate rates, signed-manifest p99 ~1.4x Go — not hosted
capacity. Burst above 50 RPS, production-shaped data, CDN/proxy,
and pooler behaviour remain the hosted gate
(stage6-hosting.md section 4, `test/load/loadtest.js`).

## Gate 12 — recovery rehearsal: local procedure DONE, hosted rehearsal OPEN

Method: `recovery.mjs`, 13/13. Seeded TS server, known-good
publish, then:

- Backup 73-75ms: Postgres `CREATE DATABASE ... TEMPLATE` copy
  plus bucket directory copy. Not pg_dump/PITR (the local
  embedded Postgres ships no pg_dump); this proves the
  restore-and-verify procedure and reference consistency, not a
  production backup tool.
- Disaster: live database dropped, live bucket deleted.
- Restore 7-8ms (rename backup into place, copy bucket back);
  boot to `/ready` ~1.05s. Manifest identical to pre-disaster
  (createdAt excluded: it is composition time, so byte identity
  across a restart is impossible by design and the signature
  differs with it; id/assets/launch hash/metadata compared
  exactly). Launch asset resolves; publish works.
- Object-store outage while running (bucket renamed away):
  manifest still served complete and signed from the cached
  envelope (never partial/unsigned), asset fetch 404 (no
  fabricated bytes), service recovered without restart when the
  bucket returned.
- Emergency rollback + known-good republish + manifest verify:
  75-81ms end to end.
- Cache loss (restart): both device ids served the known-good
  update, no cross-client confusion on refill.

Not rehearsed: pg_dump/PITR restore, signing-key loss/rotation
(keys live in the DB in DB mode; rotation is a dashboard flow
refused in community DB mode — see gate 15), CDN/origin switch,
hosted object-store outage semantics. Those stay in the hosted
rehearsal (stage6-hosting.md section 5).

## Gate 14 — shadow read parallel: local diff DONE, production shadow OPEN

Method: `shadow.mjs`, 21/21. Go primary and TS shadow on the
same seeded DB/bucket (dataset: seeded update + one publish
through each server), identical read requests to both, multipart
parts compared byte-exactly (signature included), shadow
responses never served.

- Diff rate 0 across 9 manifest variants (ios unsigned, signed
  main keyid, signed secondary keyid, up-to-date client, android,
  unknown runtime, unknown channel, fixed device id) plus
  branch_lists (200, byte-identical), launch asset bytes, and
  the runtimeVersions / updates / publish-groups read models
  (status and parsed JSON identical).
- Convergence lag measured, not assumed: after a rollback
  through the primary, the shadow served the previous envelope
  for ~60.3s (local manifest-cache TTL) before converging
  byte-identically. A mixed/shadow deployment that needs instant
  cross-process invalidation must run shared Redis; with
  `CACHE_MODE=local` a 60s stale window is the measured
  behaviour. Cache namespaces here are process-private by
  construction, so shared-cache isolation is not evidenced.

Remaining: production-shaped dataset, agreed diff window over a
full publish+rollback cycle in source data, CDN/proxy in path
(stage6-hosting.md section 6).

## Gates 15/16 — minimal operations, retention, D-17 limits

Method: `d17-limits.mjs`. Admin dashboard session
(`USE_DASHBOARD=true`), each server on its own seeded database.
36 section-7 rows asserted on TS in DB mode; Go oracle answers
printed as a divergence table.

TS DB-mode results (all as section 7 states, with two findings):

- All 29 app-scoped rows refuse 403 "App visibility cannot be
  verified in this deployment" — reads (branches, channels, api
  keys, signing keys, updates) and writes (branch/channel
  create/delete, surfing, mapping, rollouts, dashboard
  rollback/republish, api-key create/revoke/access, app
  delete/rename/git-url, certificate, identity, observe) alike,
  admin included. The visibility seam fires before any
  permission check.
- Account ee surfaces answer 501 (roles, my permissions, audit,
  licensing, SSO). App listing fails closed 500 rather than
  serving an unfiltered list (documented divergence in wire.ts).
- CLI/API-key flows keep working: publish, rollback, republish
  200; wrong key 401; unauthenticated dashboard read 401;
  dashboard login 200.
- Finding 1: admin-only signing-key add/retire also refuse 403
  in DB mode (same visibility seam). Section 7's "admin-only
  signing-key add/retire [works]" does not hold in DB mode.
  **Resolved (stage-8 decision):** no seam exemption is added;
  `stage6-hosting.md` section 7 was corrected to match the
  actual behaviour (admin-only signing-key add/retire refuse
  403 in DB mode like every other app-scoped dashboard route).
  Signing-key provisioning in DB mode therefore happens outside
  the dashboard (seed/provisioning path), not through it.
- Finding 2 (stateless mode): boot and dashboard login work,
  but the AnyViewer branches read did not answer within 12s
  (probe: `/api/apps` completed in 8.0s after an aborted Expo
  provider app-name resolution; branches never completed in the
  probe window). Stateless dashboard reads depend on an external
  Expo provider call with no tight timeout; the harness records
  this as a failing check rather than hiding it.
- Emergency publish block: still no dedicated switch; the
  equivalence (rollout stop + known-good republish) is timed at
  75-81ms in gate 12. Incident trace remains structured logs +
  metrics; audit log is 501 by design.

Differential caveat: the Go oracle is the full upstream build
(ee included) — branches/channels/api-keys/access/roles/audit/
license/permissions/app-listing answer 200 there, branch/channel
create 200, key create 201 — and the MIT config surface has no
community toggle. "Matches Go community mode" therefore cannot
be evidenced locally; the fixture asserts the section-7 contract
on TS and records Go divergence. (Go rows run sequentially on
one database, so rows after its app-delete answer 404; that is
an ordering artefact of the table, noted here so it is not read
as Go behaviour.) A Go community build would be needed to close
the differential half.

Gate 16 retention: still OPEN. No staged-upload cleanup job was
found in `internal/jobs/` (periodic infrastructure only);
incomplete uploads never become visible (staged -> hash-verify
-> CAS promote), but reaping stale staged objects while
protecting rollback/old-runtime/incomplete-download references
is not evidenced in code or tests. Implementing the cleanup job
+ retention tests, or pointing at an existing job as evidence,
remains stage-7 work outside this shard's harness scope.

Gate 15 verdict: operations surface behaves as section 7
documents (finding 2 aside; finding 1 resolved by the stage-8
doc correction above); the gate stays in progress until the
emergency-block equivalence is recorded as intentional in
operator docs and gate 16 lands.

## Summary

| Gate | Local result | State after shard A |
|---|---|---|
| 3 eoas | publish/republish/rollback/group/runtimeVersions driven unmodified, 14/14 + 8/8 | closed (development); separate manual/weekly CI job added stage 8, first CI run pending |
| 4 mixed | sequential 13/13; race invariants held 7/7 runs; intermittent `pk_updates` 500 both sides, Go-vs-Go control reproduces | closed under stage-8 narrowed criterion (upstream-defect parity); DB contract unchanged |
| 11 load | 20/50 RPS, 0 errors, TS p99 within ~1.4x Go worst phase | local sanity done; hosted open |
| 12 recovery | backup/restore/outage/emergency rehearsed, 13/13, emergency 75-81ms | local procedure done; hosted open |
| 14 shadow | diff 0 over 21 comparisons; 60.3s local-cache convergence lag | local done; production shadow open |
| 15 ops / D-17 | 36 rows as documented; finding 1 resolved by section-7 doc correction (stage 8), stateless-read finding remains | in progress |
| 16 retention | no cleanup job evidenced | open |
