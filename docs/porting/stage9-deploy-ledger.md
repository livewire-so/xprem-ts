# Stage 9 shard E: deployment assets, docs, remaining ledger (39 rows)

Base: `main` 5404ccf. Scope is exactly the 39 `pending` rows in
`MAPPING.tsv` outside `apps/**` and `*_test.go` (stage8-ledger-
disposition.md rules 10, 13, 15, 17, 18, 19, 20). `MAPPING.tsv` is
not edited here; dispositions are in
`docs/porting/stage9-ledger-deploy.tsv`
(`go_path, new_status, notes_append, divergence`) for the
coordinator to apply. No publish, deployment, billing, ee-original
reading, or DB/SQL change. `.github/workflows/release.yml` and the
`helm/` chart body were read-only for this shard (shard A).

## Result: ported 34, pending 5, excluded 0

Pending is kept only where a named external gate decides, per the
stage-8 vocabulary (a keep without a gate is not a disposition):

- 4 ee-feature screenshots (`.github/img/dashboard-sso.jpg`,
  `dashboard-token-restrictions.jpg`, `observe-metrics.png`,
  `observe-overview.png`): pending until the distribution/legal
  review (stage-8 legal item 5) decides retain/remove. The files
  are retained untouched until that decision; retain -> `ported`,
  remove -> the row drops out on inventory regeneration.
- `test/load/loadtest.js`: pending until the hosted load gate runs
  it as-is against a hosted TypeScript deployment (then `ported`)
  or a replacement supersedes it (then `excluded`, replaced-by).
  Its header now states the committed `test/load/results/` numbers
  are Go-era measurements.

## What was already TS-era (verified, no edit)

- `Dockerfile` (stage 8): Node 24, pruned runtime source, non-root
  100:101, `VERSION` -> `XPREM_VERSION`, `/hc` + `/ready`.
- `.github/workflows/push.yml` (Go jobs removed in stage 8),
  `release.yml` (distribution gate, Docker `VERSION` stamp, Helm
  packaging, npm downgrade guard), `create-tag.yml` and
  `promote-latest.yml` (runtime-agnostic). The stage-9 release
  matrix split is shard A work; it does not change the
  `release.yml` row's disposition.
- `scripts/test-docker-nonroot.sh`: uid/gid, `/hc`, and
  `.migrationhistory` expectations all match the current
  Dockerfile and bucket code. Not executed here (no Docker in this
  environment); `docker.yml` does not run it yet — wiring it into
  CI is a follow-up, not a ledger gate.
- `grafana/dashboard.json`: every queried metric name
  (`active_users_total`, `global_active_users_total`,
  `update_downloads_total`, `update_error_users_total`,
  `auth_failed_attempts_total`, `auth_throttled_attempts_total`)
  is emitted by `internal/metrics/metrics.ts`.
- `mcp.json`, `.cursor-plugin/plugin.json`: the operator-supplied
  URL targets the `/mcp` route that exists in
  `internal/router/routes_mcp.ts`; docs MCP unchanged. The plugin
  manifest still names the upstream homepage/repository —
  namespace/trademark is the stage-8 legal-review item.
- `skills/xprem-configure-expo`, `skills/xprem-publish`:
  eoas-facing, no Go-runtime assumption.

## Helm chart (12 rows): verified, no chart edit

Code comparison only; shard A adds `helm lint/template` CI.

- Image: `values.yaml` repository + empty tag defaulting to chart
  `appVersion` in `deployment.yaml`; chart/appVersion placeholder
  pair stamped from the git tag (version-compatibility.md).
- Port/probes: containerPort and service port 3000; liveness
  `/hc`, readiness `/ready`, matching `routes_infra.ts`/`boot.ts`.
- Env: names unchanged in TS config; `PROMETHEUS_ENABLED` wired
  from the scrape annotation; fsGroup 101 / runAsUser 100 examples
  match the Dockerfile uid/gid.
- `CLICKHOUSE_URL` remains in values for config parity, but
  Observe ingestion refuses explicitly in this distribution
  (`cmd/api/compose.ts`); setting it does not enable telemetry.

### Shard A collision points

1. `helm/values.yaml` image repository (stage-8 value) embeds
   the owner name the porting rules keep out of the repo, and the
   final namespace is a legal-review item. Shard E did not edit
   the chart; shard A/coordinator should decide the repository
   value when adding helm CI, since template assertions may pin
   it.
2. If shard A's helm CI asserts rendered env, expect
   `CLICKHOUSE_URL` and the commented securityContext examples
   above; neither was changed here.
3. `release.yml` row is dispositioned `ported` with a
   "stage9 release matrix split" note; shard A's split should
   append its own note rather than re-disposition the row.

## What was updated (Go-era residue removed)

- `Dockerfile-dev`: golang + reflex + `COPY ee` -> Node 24,
  `npm ci` (root + dashboard), `node --watch cmd/api/main.ts`.
- `docker-compose.yml`: ClickHouse service removed (Observe
  excluded), `ota-server` on the new dev image with
  `node_modules` anonymous volumes, `PROMETHEUS_ENABLED=true`
  (so the `prometheus.yml` scrape target exists — `/metrics` is
  only registered with it, `routes_infra.ts`), `.env` optional,
  test profile runs typecheck. Hardcoded DB passwords became
  `${VAR:-default}`.
- `Makefile`: build = typecheck + dashboard build, up =
  `node --watch`, `docker compose` v2, lint = typecheck +
  ee-headers (Go staticcheck/deadcode removed — the Go tree no
  longer builds as a whole), test_app = typecheck + gostd + entry
  suites (full suite stays enumerated in `judge.yml`). `sqlc`
  target retained: schema codegen is still Go-tool based.
- `.cursor/environment.json` / `install.sh` / `start.sh`: api
  terminal `node --watch`; ClickHouse install/startup, reflex,
  and `go mod download` removed; root `npm ci` added;
  `CLICKHOUSE_URL` dropped from the generated `.env`. Postgres
  setup and the secret-persistence logic are unchanged.
- `.dockerignore`: comment corrected (only `Dockerfile-dev`
  copies `updates/` now); `node_modules`, `apps/*/node_modules`,
  `.git`, `.env` excluded.
- `prometheus.yml`: annotated with the `PROMETHEUS_ENABLED`
  precondition; scrape config itself was already correct.
- `README.md`: TypeScript-port status up top (Node 24/Bun, same
  env/HTTP/Postgres surface, Enterprise features are stubs,
  hosted runtimes emulator-verified only, no public release
  yet); Deployment/Observability/MCP feature lines corrected
  (no single Go binary, no ClickHouse ingestion); benchmark
  explicitly labeled Go-era, not re-measured on TS, hosted load
  gate pending; version policy linked.
- `skills/xprem-quickstart`, `skills/xprem-connect-mcp`:
  distribution note (image/port/env unchanged; Enterprise/
  Observe features and MCP tools are stubs in this distribution).
- `test/load/loadtest.js`: hosted-load-gate header (above).

## Verification performed

- YAML parse: `docker-compose.yml`, `prometheus.yml`,
  `helm/Chart.yaml`, `helm/values.yaml`, all four workflows.
- JSON parse: `mcp.json`, `.cursor-plugin/plugin.json`,
  `.cursor/environment.json`, `grafana/dashboard.json`.
- `bash -n` on both `.cursor` scripts; `node --check` on
  `loadtest.js`; `make -n` dry runs for build/up/test_app
  (`make lint` dry run reaches typecheck; `tsc` is not installed
  in this worktree, so the compiler itself was not run here).
- Metric-name, `/mcp`, `/hc`, `/ready`, `/metrics` claims checked
  against the TS sources named above.
- Not run: Docker build / nonroot script (no Docker), helm
  lint/template (shard A CI), k6 load test (hosted gate).
