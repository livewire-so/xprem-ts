# Stage 10 shard D2: CI residuals A-6, A-7, A-8, A-9, A-12, A-16, A-17

Base: `main` 29bf281 (PR #31 merged). Branch `stage10/ci-residuals`.
Item definitions: `stage10-residual-audit.md` (PR #32). Scope is the
seven items assigned to this shard; no other shard's files were
touched (`conformance.yml`, `tests/e2e-ui`, `ui-e2e.yml` unchanged).
No public publish, real deployment, billing, or legal judgment.
ee originals were not read; no database schema was changed (seeded
fixture rows only, in databases the harnesses create and drop).

Local evidence below was measured 2027-01-01 on the small arm64 VM
(2 CPU) against Docker Postgres 16.14 / Redis 7 and the prebuilt
seed/oracle binaries, Node 24.15.0, Bun 1.5.0 (via npx). CI
evidence is the PR's workflow runs; see the PR for run links.

## A-6. `scripts/test-docker-nonroot.sh` CI wiring — closed

`docker.yml` now runs the script against the image it already
built (`XPREM_NONROOT_SKIP_BUILD=1`, new script flag; the stamped
`xprem:ci` image is the one judged, not an unstamped rebuild), and
the script path joined the workflow's path filters.

First real execution found the script itself broken — it had only
ever been read, never run: stateless boot exited during
composition (`mode=local requires publicPath and privatePath`)
because the script supplied no `EXPO_APP_ID` / `KEYS_STORAGE_TYPE`
/ signing-key vars, so `/hc` never answered. The script now
generates a throwaway RSA pair per run (openssl, fail-closed if
absent), passes it via the environment keys mode, and polls
`/ready` (boot-complete) instead of `/hc` (answers from bind).
Health wait raised 10s → 60s for cold CI runners.

Measured locally: image built with `VERSION=v0.0.0-ci`, script
PASS 3/3 — uid 100/gid 101, default local mode boots and
`/app/updates/.migrationhistory` is owned by uid 100, unwritable
bind mount refused.

## A-7. Bun CI list omits `stage9_p0_gaps.test.ts` — closed

Added `internal/services/stage9_p0_gaps.test.ts` to the Bun list in
`judge.yml` (the Node list already globbed it). Measured locally:
Bun 5/5 pass, Node 5/5 pass (within the 81-test services/keyStore/
router run).

## A-8. Security F-5 remainder: warning + judge fixture — closed

`internal/keyStore/signing_keys.ts`: a configured signing-key
source (non-empty) that fails to load — unreadable local file,
invalid base64, sealed blob that does not open, secret-manager
refusal — now emits one operator warning per (app, key, half,
mode) per process:

```
⚠️  [SIGNING KEY] configured <half> signing key for app <id> (key <keyId>, mode <mode>) could not be loaded; requests needing it fail closed (manifest 500, never unsigned). Check the key source.
```

Key material and secret names are never logged. An unconfigured
(empty-source) key stays silent, so the alarm means exactly
"configured but unreadable". Once-per-tuple bounds log volume
under manifest polling.

Fixtures: `keyStore.test.ts` (unconfigured silent; configured-
but-unreadable warns exactly once across retries; missing local
file alarms; material not in the line) and the judge fixture in
`protocol.test.ts` ("key configured but unreadable ⇒ manifest
500, never unsigned, with one warning", asserted twice). The
pre-existing invalid-PEM 500 test remains. Measured: keyStore +
protocol 21/21, `tsc --noEmit` clean.

## A-9. Security F-1 remainder: D-17 differential fixtures — closed

New harness `scripts/conformance/d17-restrictions.mjs`, wired into
the `judge.yml` live-judge seeded job (same Postgres + seed +
oracle shape as the conformance seeded job; `conformance.yml`
itself is another shard's file and was not modified).

It seeds Go-shaped restriction rows into a real seeded database —
`api_keys.allowed_ips` as `CIDR[]` (20260718000000) and
`api_key_branch_rules` `(pattern, actions)` rows with
`read|publish|rollback` actions (20260729120000) — and asserts on
the wire: unrestricted key read+publish allowed; allowed-IPs key
refused 403 for read and publish; empty `allowed_ips` allowed
again; branch-rule key (including a rule granting every action on
the very branch read, plus a wildcard rule) refused 403; row
removal restores allowance; device manifest unaffected
throughout; revoked/other-app/wrong keys still refused. The Go
dashboard write API for restrictions is an ee surface and is not
driven; the row shapes are the migration-defined contract the
enforcement read judges. No schema change.

Measured locally: 18/18 checks pass.

## A-12. eoas test flake hardening — closed

(i) Unit pool: `apps/eoas/vitest.config.mjs` pins
`pool: 'forks', singleFork: true`. The default parallel pool
failed 6/209 on the small VM; serial passed 209/209. Measured
after the pin, on the same 2-CPU VM: 209/209 in 3.77s (build and
lint also green), so serial execution costs seconds.

(ii) Cold-cache export: `eoas-publish.mjs` now runs a warm-up
export — the exact export eoas publish runs (same platforms, same
TMPDIR Metro cache, `EXPO_NO_DOTENV=1`, and `--dump-sourcemap`,
which eoas defaults on) into a throwaway
`dist-warmup` — before publish v1, so v1 is already warm-cache
bytes and the unchanged publish is a strict no-change assertion.
Warm-up failure fails the harness, never skips. The re-run-once
guidance in `eoas-e2e.yml` is retired in favour of this note: a
no-change failure is a real defect again.

Measured locally: a first warm-up attempt without
`--dump-sourcemap` still failed 3/15 (warming the no-sourcemap
transform does not warm the sourcemap transform publish runs;
without a source map Hermes bakes a random temp path into the
bytecode). With the exact export, dist hashes were identical
across warm-up, publish v1, and the unchanged publish, the
no-change wording was present, and the harness passed 15/15
(warm-up export 43s on the 2-CPU VM).

## A-16. Shadow shared-cache isolation evidence — closed

`shadow.mjs --shared-redis` (wired into judge live-judge with a
Redis 7 service): both legs `CACHE_MODE=redis` against one Redis,
distinct `CACHE_KEY_PREFIX` namespaces (run-unique suffix).
Assertions: manifest/branch_lists/asset/CLI diffs 0 on converged
legs; both namespaces populated in the shared keyspace; namespaces
disjoint with no cross-leg keys (raw RESP `KEYS` read); two device
ids through the shadow leg get the same envelope (no cross-client
leakage).

Measured finding, recorded in the harness header: separate
namespaces deliberately break cross-leg cache invalidation.
First local run without a convergence wait failed the iOS diff —
after the shadow published v3 the primary kept serving its cached
v2 envelope, and symmetrically the shadow lagged the primary's
rollback. The harness therefore polls for convergence and reports
the lag, bounded by the 60s envelope TTL: measured convergence
57.5s after cross-leg publish and 59.6s after primary rollback,
26/26 checks pass. That lag is the cost of namespace isolation; a
shadow that must never lag disables its cache or shares the
primary namespace and accepts the pollution risk. Production-
shaped shadow remains B-6.

## A-17. Local recovery depth: pg_dump restore rehearsal — closed

`recovery.mjs --pg-dump` (wired into judge live-judge, with a
postgresql-client install step): backup is a real `pg_dump -Fc`
custom-format artifact (asserted readable via `pg_restore --list`
with TABLE entries), disaster drops the live database and bucket,
restore is `CREATE DATABASE` (empty) + `pg_restore
--exit-on-error --no-owner`, then the existing reference-
consistency checks run unchanged (manifest identical modulo
createdAt, launch asset resolves, publish works, bucket outage,
emergency rollback+republish, cache loss). Missing client tools
are NOT RUN (exit 2), never a pass. PITR, signing-key
loss/rotation, and CDN switch remain hosted items (B-6).

Measured locally (pg_dump/pg_restore 16.14): artifact 103,342
bytes, 70 TABLE entries; backup 440ms, restore 1,154ms, boot to
/ready 1,048ms; 15/15 checks pass. CI pins the client major to
the service server major (postgresql-client-16): the runner's
preinstalled 18.7 client emits `SET transaction_timeout`, which
the 16 server rejects under `--exit-on-error` — measured on the
first CI run, a client/server skew failure, not a restore
defect; `postgresql-client-16` is not installable on the runner
image, so CI execs the service container's own 16 tools through
thin wrappers (artifact via stdout/stdin). Operators rehearsing
for real should likewise match client and server majors.

## CI wiring summary

- `docker.yml`: non-root script step against the built image (A-6).
- `judge.yml`: Bun list + stage9 file (A-7); live-judge gains a
  Redis service, pinned-dependency install, postgresql-client
  install, and the A-9/A-16/A-17 harness steps.
- `eoas-e2e.yml`: comment only (re-run-once guidance retired, A-12).
- `push.yml` test-eoas picks up the pinned vitest pool via
  `apps/eoas/vitest.config.mjs` (A-12) with no workflow change.

## Not closed here

Nothing in this shard's seven items remains open locally. The
hosted halves they point at stay where the audit put them:
production-shaped shadow and hosted recovery (B-6), and the
legal/owner items (c). The A-16 convergence lag is a measured
property of namespace isolation, not a defect this shard fixes by
widening the cache sharing.
