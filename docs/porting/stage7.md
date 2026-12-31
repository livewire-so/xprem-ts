# Stage 7: gate closure, upstream sync loop, distribution readiness

Base: `main` dab9d1f (ported 200/207, stub 0, pending 0 for MIT
production Go). No deployment, resource creation, billing, or public
publish was performed in this stage.

## Documents

- `stage7-gates.md` — remaining development gates driven locally:
  eoas publish/republish, mixed concurrency, load sanity, recovery
  rehearsal, local shadow, D-17 limit rows.
- `upstream-sync.md` — weekly upstream check procedure, ledger rules,
  security-emergency pre-approval scope, ee change handling.
- `upstream-check-20270101.md` — first check report: upstream HEAD is
  identical to pin 6c8db84 (0 new commits, 0 changed files, no security
  commits). No sync PR and no SYNC_LEDGER row for this check.
- `stage7-distribution.md` — Docker/npm/template verification and the
  ee distribution gate state.
- `version-compatibility.md` — semver policy draft and upstream-pin
  compatibility table.
- `mit-parity-residual.md` — residual scope to full MIT parity,
  measured from MAPPING.tsv and the inventory.

## Gate outcomes (summary; evidence in stage7-gates.md)

| Gate | Outcome |
|---|---|
| 3 eoas E2E | closed (development): unmodified eoas publish / no-change republish / rollback / interactive republish driven locally; CI inclusion is an open decision (heavy fixture) |
| 4 mixed operation | invariants closed; no-5xx half open: concurrent publish/republish can hit `pk_updates` duplicate key (23505) in both Go and TS, reproduced Go-vs-Go — upstream parity, closing needs an upstream ID-generation change (DB contract) or an explicit criterion narrowing |
| 11 load sanity | local sanity done (20/50 RPS, 0 errors; signed fixed-device p99 TS 23.4ms vs Go 16.4ms); hosted numbers still open (release gate) |
| 12 recovery | local rehearsal done (restore + consistency + timed emergency rollback/republish); pg_dump/PITR, signing-key loss/rotation, CDN switch not rehearsed |
| 14 shadow | local diff 0 incl. byte-identical signatures; shadow convergence after rollback measured 60.3s (local cache TTL) — shared Redis required if instant invalidation is needed; production-shaped run still open |
| 15/16 ops/retention, D-17 | in progress: D-17 limit rows asserted on TS (36 rows); two findings recorded (admin-only signing-key add/retire also 403 in DB mode vs §7 wording; stateless AnyViewer read hangs on external Expo provider lookup); staged-upload cleanup job still absent, gate 16 stays open |

## Distribution readiness (summary; detail in stage7-distribution.md)

- No TS Dockerfile yet (existing Dockerfile is the Go image); local
  environment has no Docker, so image build/size are unmeasured.
- Version stamp is not wired (`internal/version` stays "development",
  no entrypoint passes `deps.version`) — release blocker.
- npm: root package correctly unpublishable; eoas/control-center pack
  clean after build (ee files 0). eoas semver must be split from the
  server tag before any release workflow run.
- ee gate: plain boundary check passes; `--distribution` fails as
  expected with 266 ee originals remaining. Stub replacement order and
  legal-review points are documented; no ee file was read or modified.

## Residual to full MIT parity (summary; detail in mit-parity-residual.md)

Pending 617 rows are not 617 translations: MIT production Go pending is
0. Residual work is ledger disposition, dashboard ee-import removal,
eoas/auxiliary apps, test disposition, distribution assets, hosted P1
verification, and the distribution boundary — estimated 6.5–13.5
person-weeks (estimate).

## Ledger

SYNC_LEDGER.tsv unchanged: the 2027-01-01 upstream check found no new
commits, so there is nothing to apply or record as a sync decision.
