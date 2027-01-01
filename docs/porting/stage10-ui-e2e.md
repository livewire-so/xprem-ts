# Stage 10 shard A: dashboard real-UI E2E harness

Base `29bf281`, measured 2027-01-01 on kr-arm-c (Node 24.15.0,
system Chrome 158 via Playwright 1.66.1, Postgres 16-alpine in
Docker, seed tool built with Go 1.26.0). This closes the residual
recorded in `stage9-dashboard-ledger.md` gate (c): no browser E2E
existed; management handler tests were the substitute evidence.

## 1. Harness shape

- `tests/e2e-ui/run.mjs` — the harness. It boots the real TS
  server (`node cmd/api/main.ts`, `USE_DASHBOARD=true`) serving the
  real dashboard build (`apps/dashboard/dist` under `/dashboard`)
  and drives it in Chromium. No mocking of the API or the UI.
- `tests/e2e-ui/package.json` — one pinned devDependency,
  `playwright` 1.66.1 (exact). The repo had no browser-automation
  dependency before this shard; it is scoped to this directory so
  the server/dashboard dependency trees are untouched.
- Server lifecycle, seeded-DB ownership, checker, and exit-code
  contract (0 pass / 1 fail / 2 NOT RUN) are reused from
  `scripts/conformance/lib.mjs`; no existing file was modified.
- Browser resolution: `UI_E2E_CHROMIUM_PATH`, else Playwright's
  bundled Chromium when installed, else a system Chrome/Chromium.
  CI installs the bundled Chromium (`playwright install
  --with-deps chromium`, browser cache keyed by the harness
  lockfile); locally a system Chrome is enough.
- Failure screenshots go to `tests/e2e-ui/artifacts/` (or
  `UI_E2E_ARTIFACT_DIR`); CI uploads them on failure.

Two server shapes, because community mode behaves differently in
each (stage6-hosting.md section 7, D-17/F-2) and both are real
deployment shapes:

1. **Stateless** (flat-env app, local bucket seeded from the
   repo's `test/test-updates/test-app-id` fixture, environment
   signing keys generated per run). The single-tenant assertion
   vouches for the configured app, so this is the community read
   path with real seeded data.
2. **DB / control-plane** on an owned judge-seeded database
   (`createSeeded`/`dropSeeded`, same lifecycle as the conformance
   harnesses; needs `CONFORMANCE_PG_ADMIN_URL` +
   `CONFORMANCE_SEED_BIN`). Community DB mode injects no
   app-visibility seam, so the dashboard must fail closed.

`--stateless-only` skips the DB half for a partial local run and
prints it as NOT RUN; the full run refuses (exit 2) without the
seeded-DB configuration, a dashboard build, or Playwright.

## 2. Verified flows (30 checks)

Stateless (21):

- Unauthenticated root lands on the login form; wrong password is
  rejected in the UI; correct admin login lands on `/branches`.
- App selector shows the configured app; community nav shows
  Channels / Branches / App info; Observe, Roles, SSO, Audit log,
  License, Users, API tokens, and Updates entries are absent.
- Branch detail (`branch-1`) renders channel-mapping shell and
  runtime versions; the runtime-`1` update list shows the seeded
  update id/UUID; app info shows the app id and environment key
  storage.
- Channels page shell renders with no rollout controls;
  `/updates` and `/observe` redirect to `/branches`;
  `/license` and `/roles` explain community limits in the UI.
- Rollout mutation through the logged-in browser session is
  refused: channel rollout start 403, update rollout percentage
  403, update rollout read 400 naming the control-plane
  requirement, license API 501.
- Logout returns to login and clears the session token; no
  uncaught page errors in either half.

Seeded DB (9):

- Login form, wrong-password rejection, then the fail-closed
  surface after a correct login ("Could not reach the server" /
  settings detail) instead of a half-authorized dashboard.
- Through the browser session: app listing 500 (fail-closed,
  never unfiltered), branch/channel reads 403, adjusting the
  seeded channel rollout 403, update rollout percentage 403.

## 3. Measured results

- Three consecutive full local runs: **30/30 checks passed**,
  19s and 26s wall for the timed repeats (excluding installs and
  the dashboard build, ~7s). One flake was found and fixed during
  bring-up: the branches heading renders before the app list
  resolves, so the sidebar asserts raced the settings/apps fetch;
  the harness now waits for the selector value.
- The DB half's fail-closed assertions are the documented D-17
  behaviour, asserted deliberately. If a DB-mode visibility seam
  ever lands, these checks must be rewritten to assert the new
  read flows — a red run here is then the intended signal, not a
  harness bug.

## 4. Limits (recorded, not hidden)

- **Stateless branches/channels lists depend on Expo GraphQL.**
  In stateless mode those list endpoints resolve channel mapping
  through `api.expo.dev` with the configured access token; the
  harness token is a fixture, so the lists answer 500 and the
  tables show their error state. Branch detail, runtime versions,
  updates, and app info are bucket-local and asserted with real
  data; the channels page is asserted for shell rendering and
  absence of rollout controls only. A green run therefore does
  not evidence the stateless list rows. (Same dependency the
  stage-7 gates finding 2 recorded; the settings fetch also
  resolves the Expo username and falls back on failure.)
- **Rollout change through the UI is not possible in community
  mode** in either shape: controls are control-plane/permission
  gated and the server refuses the mutations for the admin
  session. The harness asserts the absence plus the 403/400
  refusals; it does not evidence a successful rollout change,
  which needs the ee build or the CLI/API-key path (already
  covered by the conformance harnesses).
- **DB-mode dashboard reads are not evidenced as working** —
  they are evidenced as failing closed, per section 7. App /
  branch / update 조회 with real data is evidenced in stateless
  mode only.
- One browser engine (Chromium), desktop viewport, no visual /
  screenshot comparison, no accessibility audit. Console errors
  from the expected 4xx/5xx refusals are not asserted; uncaught
  page errors are.
- ee surfaces are checked only for hidden nav, redirect, and
  community-limit explanation text. No ee originals were read.

## 5. CI

`.github/workflows/ui-e2e.yml`: path-filtered `pull_request`
(dashboard, harness, `cmd/`, `internal/`, `config/`, conformance
lib, judge seed, fixture, lockfiles, the workflow itself),
weekly schedule (Mon 03:47 UTC), and manual dispatch. The job
runs Postgres 16 as a service, builds the dashboard and the seed
tool, installs pinned Playwright Chromium, and runs the full
harness; failure screenshots upload as an artifact. PR trigger
was chosen over manual/weekly-only because the harness itself is
~20-30s; install/build steps dominate and are cacheable. First
CI run is the confirmation of the runner-side install path
(bundled Chromium download + `--with-deps` apt step), which local
measurement with system Chrome does not evidence.
