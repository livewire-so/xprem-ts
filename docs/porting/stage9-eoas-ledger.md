# Stage 9 shard D — eoas ledger gate, fixture CI readiness, mixed re-run

Date: 2027-01-01 (KST). Base: `5404ccf` (stage8 merge, PR #29),
branch `stage9/d-eoas`. Scope: the 68 `pending` rows under
`apps/eoas/**` (stage-8 ledger rule 7), local execution of the
eoas conformance harnesses, a seeded mixed/mixed-race re-run, and
first-CI-run readiness for `.github/workflows/eoas-e2e.yml`.
`MAPPING.tsv` is not edited here; the disposition fragment is
`docs/porting/stage9-ledger-eoas.tsv`
(`go_path, new_status, notes_append, divergence`).

## Disposition: 68 pending, one gate left

All 68 rows stay `pending` in the fragment. Stage-8 rule 7
promotes them when (a) the manual/weekly `eoas-e2e.yml` job is
green on a runner, (b) the full command/option/exit-code surface
is checked, and (c) release packaging is settled. (b) and (c) are
closed locally by this shard (evidence below); (a) cannot close
until the coordinator integrates and triggers the first CI run.
Promoting before that green run would falsify the ledger, so the
fragment records the local evidence and names the sole remaining
gate in every row's notes. After the first green CI run the
coordinator flips all 68 to `ported` (no per-file re-review owed:
every file is already TypeScript upstream, keep-as-is, present on
disk, MIT except one asset row; 16 test files, 8 command files,
the rest lib/config/docs).

One divergence: `apps/eoas/package.json` had
`"main": "index.js"` pointing at a file that exists neither in
the repo nor in the packed tarball (`require` of the package
failed `MODULE_NOT_FOUND`). Stage 9 removes the `main` field;
eoas is a CLI-only package (`bin: eoas -> bin/run.js`, oclif
commands in `./dist/commands`) with no library entry point. The
bin/oclif surface is unchanged.

## CLI surface verification (built `dist/`, Node v24.22.1)

`npm ci && npm run build` and `npm run lint` pass in `apps/eoas`.
Executed surface, exit codes measured:

| Invocation | Exit | Notes |
|---|---|---|
| `--help`, `--version` | 0 | `eoas/2.3.0`; commands: doctor, generate-certs, init, publish, republish, rollback; topic `server` |
| `doctor/publish/republish/rollback/init/generate-certs/server:init/server:validate --help` | 0 | required flags shown: doctor `--channel`; publish `--branch`; republish `--branch --platform` (default all); rollback `--branch`; server:validate positional `FILE` |
| unknown command | 2 | oclif `command nosuchcmd not found` |
| `publish` / `doctor` missing required flag | 2 | `Missing required flag branch/channel` |
| `publish --nosuchflag` (with token) | 2 | `Nonexistent flag` |
| `publish --nosuchflag` (no token) | 1 | credentials check runs before flag parsing (upstream behaviour, recorded not "fixed") |
| `rollback --platform windows` | 2 | enum validation `android, ios, all` |
| `server:validate /nonexistent/.env` | 1 | `File not found` |

README surface: `apps/eoas/README.md` is a 17-line pointer to the
upstream documentation; it names no commands, so nothing in it
contradicts the measured surface. It ships in the tarball (npm
always includes README + package.json) despite not being in the
`files` whitelist.

Unit tests: `npm test` under the default parallel pool failed
6/209 on this 1.5-CPU VM (5s timeouts, shared-cwd interference
between command test files); isolated files pass, and the full
suite serially (`--pool=forks --poolOptions.forks.singleFork=true`)
passes 209/209 in 4.4s. The existing `test-eoas` CI job
(push.yml, Node 18) runs the default pool on a 4-CPU runner;
whether it flakes there is a CI observation item, not changed
here (test infra is upstream keep-as-is).

## Packaging (`npm pack`, no publish)

After build, `npm pack --dry-run`: 79 files, 71,851 B packed /
291,915 B unpacked. Contents: `bin/` (run/dev .js+.cmd),
`dist/**`, `THIRD_PARTY_NOTICES`, plus npm-mandated `README.md`
and `package.json`. Zero ee files, zero test/source files, no
`index.js` (see divergence above). Tarball smoke: packed
`eoas-2.3.0.tgz` installed into a clean directory
(`npm install --ignore-scripts`), installed
`node_modules/.bin/eoas --help` and `publish --help` exit 0 with
the full command list. Unbuilt-tree pack remains broken by
construction (stage-7 finding); the release workflow builds
first.

## Fixture harnesses locally (Postgres 16.4, seeded)

Local embedded Postgres 16.4 on loopback, seed tool built from
this repo (`go build ./scripts/judge/seed`, Go 1.26), TS Node
entry booted by the harnesses. Same env contract as CI:
`CONFORMANCE_PG_ADMIN_URL`, `CONFORMANCE_SEED_BIN`.

- `eoas-e2e.mjs`: **8/8 pass** (doctor, rollback directive,
  wrong-token negative, wire unchanged after failure).
- `eoas-publish.mjs`: **14/14 pass on the second run**, 2m11s
  wall including the 33s fixture install (~860 packages) and
  real ios+android `expo export` publishes (v1 47s, unchanged
  19s no-change, v2 13s, rollback, pty interactive republish,
  wrong-token negative).
  - First run failed 3/14: the cold-cache first export produced
    different bundle bytes than the warm unchanged export
    (AppEntry hash `67d19f…` vs `53adad…`), so the unchanged
    publish created a new ios update (2 -> 3), and the pty
    republish picker then selected that extra update instead of
    v1, cascading into the two hash checks. The second run's v1
    bundle hash equals the first run's unchanged hash, i.e. the
    warm-cache bytes are the stable ones. This is a
    first-export determinism flake in the fixture/Metro cache,
    not an eoas or server defect; the harness was not weakened
    to mask it. The workflow header now records the signature
    and the re-run-once guidance for the first CI run.

## Mixed re-run (stage-8 criterion)

Go oracle: the prebuilt local binary from stage tooling
(built 2026-12-31, full upstream build; same provenance caveat
as stage 7). Criterion: only the `pk_updates` SQLSTATE 23505
collision surfacing as each handler's exact generic 500 body is
tolerated; any other 5xx or invariant violation fails.

- `mixed.mjs`: **13/13 pass, twice** (Go publish -> TS join/read/
  publish/rollback -> Go return without restore -> Go republish
  of the TS-written update -> Go publish).
- `mixed-race.mjs`: **16/16 pass in 7 clean runs** (runs 1, 2, 3,
  7, 8, 9, 10). Tolerated collisions observed: R1 1/8 in two
  runs, R5 1/4 in one run, otherwise 0; no non-tolerated 5xx, no
  torn manifest, UUID uniqueness held (22 rows/22 distinct in
  run 1). Three further runs (4, 5, 6) are invalid evidence:
  the shared `/tmp` tmpfs filled (another shard's scratch),
  Postgres and the harness hit ENOSPC mid-run, producing mass
  500s on both Go and TS sides. They are recorded here so the
  failure mode is not mistaken for a mixed-operation defect;
  clean re-runs after freeing space are the runs counted above.
- CI note: `conformance.yml`'s seeded job runs `mixed.mjs` but
  not `mixed-race.mjs`; the race harness remains a local gate
  until a workflow adopts it. That is a coordinator decision,
  not changed in this shard.

## `eoas-e2e.yml` cross-check and first-run checklist

Harness/workflow agreement verified by reading both: env names
(`CONFORMANCE_PG_ADMIN_URL`, `CONFORMANCE_SEED_BIN`) match what
the harnesses require; seed path `./scripts/judge/seed` builds;
eoas build step mirrors `test-eoas`; `python3` is provisioned
for `pty-drive.py`; Postgres 16 service with health check;
`workflow_dispatch` + weekly cron; `contents: read` only;
45-minute timeout vs ~3 minutes of local harness+build time
(fixture install on a cold runner cache is the variable, still
an order of magnitude under the timeout). No path/env/timeout
defect found; the only workflow edit is the first-run caveat
comment (flake signature + re-run guidance above).

First CI run checklist for the coordinator:

1. Trigger `eoas-e2e.yml` via `workflow_dispatch` after
   integration (no push/PR trigger by stage-8 design).
2. Expect: root `npm ci`, seed build, eoas build, `eoas-e2e`
   8/8, then `eoas-publish` fixture install + 14/14. Total well
   under 45 minutes.
3. If `eoas-publish` fails only the unchanged-publish check with
   differing `dist after v1` vs `dist after unchanged publish`
   INFO hashes, re-run the job once (cold-cache flake, see
   above). A repeat on re-run, or any other check failing, is a
   real defect: keep the 68 rows `pending` and file it.
4. On green: flip the 68 fragment rows to `ported` in
   `MAPPING.tsv` (notes already carry the evidence), closing
   stage-8 rule 7.

## Remaining

- First `eoas-e2e.yml` CI run (coordinator, after integration)
  and the ledger flip it gates.
- Optional coordinator decisions, not blockers: adopt
  `mixed-race.mjs` into a workflow; watch `test-eoas` parallel
  pool flakiness on runners.
