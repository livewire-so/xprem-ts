# Dashboard UI E2E

Real-browser (Playwright + Chromium) checks of the built dashboard
served by the TS server, in stateless and seeded-DB community
shapes. Flow list, measured results, and limits:
`docs/porting/stage10-ui-e2e.md`. The harness header in `run.mjs`
is the contract (exit codes, required env, browser resolution).

```sh
# Prerequisites: root deps, a dashboard build, harness deps, a
# Chromium (Playwright's bundled one or a system Chrome), Postgres
# for the seeded half, and the judge seed tool.
npm ci --ignore-scripts
(cd apps/dashboard && npm ci && npm run build)
(cd tests/e2e-ui && npm ci --ignore-scripts && npx playwright install chromium)
go build -o /tmp/ui-e2e-seed ./scripts/judge/seed

CONFORMANCE_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/ui_e2e_admin?sslmode=disable \
CONFORMANCE_SEED_BIN=/tmp/ui-e2e-seed \
  node tests/e2e-ui/run.mjs

# Partial local run without Postgres/seed (prints the DB half as
# NOT RUN; not full evidence):
node tests/e2e-ui/run.mjs --stateless-only
```

CI: `.github/workflows/ui-e2e.yml` (path-filtered PRs, weekly,
manual). Failure screenshots land in `artifacts/` here (or
`UI_E2E_ARTIFACT_DIR`).
