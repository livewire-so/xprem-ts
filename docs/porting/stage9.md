# Stage 9: release dry run and ledger disposition close-out

Base: `main` 5404ccf (PR #29 merged). No public publish, real
deployment, or billing was performed. ee originals were not read;
the sidebar/command-palette cleanup removed MIT-side menu entries
that pointed at ee stub pages, leaving routes and stubs untouched.

## Decisions applied

- **Release matrix split**: server, eoas, and control-center each
  release on their own tag namespace (`v*`, `eoas-v*`,
  `control-center-v*`) and their own semver. Package versions come
  only from the reviewed `package.json`; a tag must match it
  exactly, and the registry guard fails closed on an existing
  version or a dist-tag regression. The server workflow no longer
  publishes npm packages. See `version-compatibility.md`.
- **Go tests**: judge replacement plus P0 gaps only, no full
  translation. Audit in `stage9-gotest-audit.md`.
- **Legal review**: the five stage-8 points are a checklist in
  `legal-review-checklist.md`, with no engineering conclusion
  drawn on any of them.

## Release dry run (local, 2027-01-01)

`node scripts/release/dry-run.mjs --build-eoas --registry`:
**10 pass, 0 fail, 4 blocked (owner/legal), 2 skipped.**

- Pass: 13 workflow YAML files parse; tag namespaces each trigger
  exactly one workflow; tag simulation accepts valid tags and
  refuses a server tag / downgrade at the package gates; ee
  boundary plain and `--distribution` (0 ee originals); version
  stamp (`development` default, `XPREM_VERSION` injection,
  version-embedded cache key); eoas `npm ci` + build; npm pack
  eoas (79 files) and control-center (9 files).
- Blocked (mechanism works, owner/legal decision required): both
  tarballs lack LICENSE/NOTICE (checklist item 3, hard gate in
  the publish workflows); `eoas@2.3.0` and
  `@xprem/control-center@0.1.0` already exist on the registry
  under the current namespace (checklist item 4).
- Skipped locally (no helm/docker binary): helm lint/template/
  package and the no-push docker build with version stamp and
  artifact scan run in CI via `release-dry-run.yml`
  (`workflow_dispatch`). First CI execution is still owed.

Hosted templates (workers/vercel/supabase-edge) and platform
READMEs now document `XPREM_VERSION`: how each entrypoint reads
it, the `development` default when unset, and the cache-key
rotation consequence. Entrypoints were verified against the
documentation; no code change was needed.

## MIT sidebar cleanup

Observe, License, Roles, SSO, and Audit log entries, the
Enterprise badges, and the license query are removed from the
sidebar; the command palette no longer lists those destinations
either. Users is a single top-level entry. Dashboard build
(tsc + vite, 1,846 modules), ee boundary, and `--artifact` bundle
scan pass. Routes and stub pages remain, so deep links still
resolve to the community-semantics stubs.

## Ledger disposition: pending 395 -> 73

All 395 pending rows were dispositioned from the four shard
fragments (`stage9-ledger-*.tsv`), applied centrally, and the
inventory regenerated deterministically.

| Status | Before | After |
| --- | ---: | ---: |
| ported | 358 | 662 |
| stub | 266 | 266 |
| excluded | 69 | 87 |
| pending | 395 | 73 |
| generated | 4 | 4 |
| ts-only | 144 | 144 |

- Dashboard 127 + control-center 10: all `ported`. Gate (c),
  real-UI management E2E, has no harness; handler tests 33/33
  stand in and the residual is recorded per row. Control-center
  typecheck + pack verified; real-device runtime unverified.
- Go tests 151: 57 counterpart-gated rows verified and promoted
  (616/616 tests pass; three suites added to the CI list); of the
  94 counterpart-less, 5 judge-replaced, 71 covered by
  consolidated TS suites (partial coverage marked), 5 P0 gaps
  closed by `internal/services/stage9_p0_gaps.test.ts`
  (mutation-red verified), 13 P1 gaps `excluded` with reasons.
  Result: ported 133, excluded 18, pending 0.
- Deployment/docs/other 39: ported 34, pending 5 (4 ee-feature
  screenshots awaiting the legal retain/remove decision, files
  untouched; `test/load/loadtest.js` awaiting the hosted load
  gate). Go-era deployment files were refreshed to the TS era
  (Dockerfile-dev, compose, Makefile, cursor, README, skills).
- eoas 68: all remain `pending` with exactly one gate left —
  the first green `eoas-e2e.yml` run on a CI runner. Local
  evidence is complete (below); promoting before that run would
  falsify the ledger. On green, flip all 68 to `ported`.

## eoas fixture and mixed re-runs (local)

- eoas surface: 6 commands + `server` topic, help/version exit
  0, error exit codes measured; unit tests 209/209 serial
  (parallel pool flakes under this VM's CPU limit, recorded).
  `npm pack` 79 files, ee 0; tarball install smoke passes. The
  broken `main: index.js` field (file absent from repo and
  tarball) was removed — CLI-only package, bin/oclif unchanged.
- `eoas-e2e.mjs` 8/8; `eoas-publish.mjs` 14/14 on the second
  run. The first run failed 3/14 from a cold-cache first-export
  byte difference (unchanged publish created a new update, the
  republish picker then chose it); not an eoas/server defect.
  The failure signature and one-rerun guidance are recorded in
  the `eoas-e2e.yml` header. The workflow itself needed no fix.
- `mixed.mjs` 13/13 twice; `mixed-race.mjs` 16/16 in seven
  clean runs, with only the tolerated `pk_updates` 23505
  collision observed. Three runs invalidated by a saturated
  shared /tmp are recorded as void evidence in
  `stage9-eoas-ledger.md`. `mixed-race` is not yet in
  `conformance.yml`; adopting it is a follow-up decision.

## Remaining before publish

- Legal checklist 5 items, all open. Mechanically blocking:
  tarball LICENSE/NOTICE (item 3) and npm namespace/version
  (item 4). The helm image repository is a placeholder
  (`ghcr.io/OWNER/xprem`) until the namespace decision.
- GitHub tag-protection ruleset must be extended to `eoas-v*`
  and `control-center-v*` (owner setting, noted in
  `create-tag.yml`).
- First CI executions owed: `release-dry-run.yml` (helm/docker
  jobs) and `eoas-e2e.yml` (flips the 68 eoas ledger rows).
- Real-hosting conformance and the hosted load gate, unchanged
  from stage 8.

## Addendum: first CI executions (2027-01-01, after PR #30 merge)

Both owed first executions ran on `main` (87d20e2) via
`workflow_dispatch` and passed:

- `release-dry-run.yml` run 53033419985: dry-run, docker, and
  helm jobs all success — helm lint/template/package and the
  no-push docker build with version stamp and artifact scan are
  now measured, not just defined.
- `eoas-e2e.yml` run 53033416791: success on the first attempt
  (no cold-cache flake). That closes the last eoas ledger gate:
  the 68 `apps/eoas/**` rows flip `pending` -> `ported` in the
  follow-up change carrying this addendum.

Final ledger after the flip: ported 730, stub 266, excluded 87,
pending 5, generated 4, ts-only 144. The 5 remaining pending
rows are the 4 ee-feature screenshots (legal retain/remove) and
`test/load/loadtest.js` (hosted load gate) — both external
gates, recorded per row.
