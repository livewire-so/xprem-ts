# Stage 10 shard D3: review residuals (A-10, A-11, A-13, A-14, A-15)

Base: `main` 29bf281. Items are from
`docs/porting/stage10-residual-audit.md` (PR #32). No public publish,
real deployment, billing, or legal judgment was performed. ee
originals were not read; dashboard `src/ee/**` clean-room stubs were
only seen as lint output (file/line/rule), never opened. No database
schema or SQL changed. Fail-closed behaviour is preserved everywhere;
the two behaviour changes below are hardening divergences recorded
in-file.

## A-10. Security review of the three uncovered areas

Method: adversarial read of the wired composition root and every
entry point (`cmd/api/{compose,boot,main,bun,workers,vercel,
supabase-edge}.ts`), grep sweeps of the dashboard SPA (MIT sources,
`src/ee/**` excluded) for DOM sinks, storage, and URL handling, and
`npm audit` plus lockfile integrity review for every lockfile in the
tree (root, dashboard, eoas, postgres-contract). Severity:
critical / high / medium / low / info.

### Findings fixed in this shard

- **S-1 (medium) Reflected XSS in the boot/drain redirect.**
  `cmd/api/boot.ts` interpolated the percent-decoded, cleaned path
  into the 301 HTML body unescaped and into the `Location` header
  verbatim. During the boot and drain windows (before/after the real
  router serves), a request such as
  `GET /./%22%3E%3Csvg%20onload=...%3E` reflected markup on the
  dashboard origin, where session tokens live in `localStorage`;
  decoded CRLF (`%0d%0a`) reached the header value and threw during
  `Response` construction. Every other redirect in the tree already
  escapes (`htmlEscapeString` in `routes_dashboard_assets.ts`,
  `redirectResponse` in `middleware/http.ts`); the boot handler was
  the one miss. Fixed: body href HTML-escaped, redirect path
  percent-encodes controls, markup characters, and non-ASCII (Go
  `url.URL.String` shape). Regression test in `cmd/api/boot.test.ts`.
- **S-2 (medium) DB_URL credentials logged on the invalid-URL fatal.**
  `cmd/api/compose.ts` logged the raw `DB_URL` (Go parity:
  `internal/router/wire.go` does the same). A mistyped URL still
  carries the real password, and boot logs are routinely shipped
  off-box. Fixed: `redactDbUrlForLog` masks userinfo, password query
  parameters, and keyword/value DSN password fields; driver error
  messages on the DB-init fatal are scrubbed of any verbatim DB_URL
  copy. Recorded in-file as a hardening divergence, same direction
  as the existing BASE_URL userinfo redaction. Tests in
  `cmd/api/compose.test.ts`.
- **S-3 (medium) Dashboard SPA index had no frame protection.**
  `serveIndexWithBaseHref` sent only `Content-Type`. The SPA hosts
  the OAuth consent screen (an Approve button that grants MCP access
  with the account's permissions), so framing it was a clickjacking
  path, and its URL can carry OAuth request parameters that a
  `Referer` header would leak. Fixed: index responses carry
  `Content-Security-Policy: frame-ancestors 'none'`,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and
  `Referrer-Policy: no-referrer`; `env.js` and static assets carry
  `nosniff`. A fuller CSP is deliberately not set here: the inline
  theme script and the deployment's API origin
  (`VITE_OTA_API_URL`) make the correct policy deployment-specific;
  operators who want one should set it at the proxy and test the
  consent and login flows against it. Asserted in
  `internal/handlers/stage10_review_residuals.test.ts`.
- **S-4 (low) Edge deployment examples omitted the DB_URL mode
  selector.** Mode selection is `DB_URL` presence on every runtime;
  the Workers example never mentioned `DB_URL` (the Hyperdrive
  binding alone does not select DB mode) and the Supabase example
  listed only "DB password". Following either example lands in the
  stateless branch, which refuses to boot without flat-env config —
  fail-closed, but a trap. Both examples now state DB_URL is a
  required secret for DB mode.

### Composition root: reviewed, no further finding

- F-1/F-2 closures hold in the wired root: DB mode injects the
  community API-key policy (allowance only on proof of no
  restriction rows; zero rows and lookup failure refuse —
  `apiKeyProbeAllows` also refuses empty-string patterns and
  non-empty `allowed_ips`, fail-closed) and no app-visibility seam;
  stateless mode injects both seams scoped to the configured apps
  with the single-tenancy warning logged. Both choices are
  boot-logged.
- Cache refusal shape holds: `CACHE_MODE=redis`/`redis-sentinel`
  without the runtime's socket adapter throws at composition, never
  a silent local fallback (D-18). Local storage without a filesystem
  refuses. Dashboard assets default to disabled when an entry point
  injects none (edge), and the Node/Bun reader realpath-checks
  against the dist root (symlink escape returns 404); the residual
  realpath→read TOCTOU needs a local attacker who can already write
  the dist directory (info, not fixed).
- Entry-point peer addresses: Node/Bun use the socket peer;
  Workers trusts `cf-connecting-ip` (platform-overwritten);
  Supabase uses the Deno serve peer. Vercel takes the first
  `x-forwarded-for` entry on the stated assumption the platform
  overwrites the header; if a deployment shape instead appends to a
  client-supplied chain, that entry is spoofable and rate-limit /
  audit IPs weaken. This is a hosted-verification item (residual
  audit B-2), recorded here as **S-5 (low, unverified platform
  assumption)** — confirm on the first real Vercel deployment, or
  take the last entry if the platform appends.
- Vercel cron dispatch fails closed without `CRON_SECRET` and
  compares the bearer token in constant time over the longer input
  (length itself is observable from loop count; info only).
  Workers/Supabase scheduled handlers are platform-invoked, not
  HTTP-reachable; Supabase deliberately does not dispatch cron from
  HTTP (already recorded).
- Config fatals other than S-2 do not interpolate secret values:
  flat-env validation errors name fields and app ids, never tokens
  or key material (checked `config/apps.ts` throw sites).

### Dashboard SPA XSS surface: reviewed

- No `dangerouslySetInnerHTML`, `innerHTML`/`outerHTML`,
  `document.write`, `insertAdjacentHTML`, `eval`, or `new Function`
  in MIT sources. All server-supplied strings render as React text.
- The only dynamic `href`s are git commit/review links;
  `src/lib/git.ts` accepts only http/https URLs without credentials,
  strips query/hash, and `encodeURIComponent`s the hash/number.
  `target="_blank"` links carry `rel="noreferrer"`.
- `returnTo` (post-login redirect) is validated to router-internal
  paths (`/` prefix, `//` rejected) with a 10-minute TTL; the OAuth
  consent redirect target comes from the server's consent response,
  not from query parameters (the page only displays the registered
  redirect host).
- `env.js` is generated with `JSON.stringify` (no string-breakout)
  and now served with `nosniff` (S-3).
- Residual, recorded not fixed: session and refresh tokens live in
  `localStorage` (`src/lib/auth.ts`), so any future XSS is a full
  session compromise. Moving to httpOnly cookies is an auth-design
  change beyond this shard (and beyond Go parity); the mitigations
  in place are the sink-free rendering above, S-1/S-3, and the
  server-side CSP sandbox on uploaded content. **S-6 (low,
  accepted with the above mitigations; reopen if a DOM sink or
  markdown rendering is ever added).**

### Dependency supply chain / lockfiles

Measured 2027-01-01 with `npm audit` against the registry advisory
database. Every lockfile is lockfileVersion 3, every resolved entry
carries an integrity hash, and every resolved URL is
`registry.npmjs.org` (no git/tarball-URL dependencies). Install
scripts exist only in dashboard (`@swc/core`, `esbuild`, `fsevents`)
and eoas (`esbuild`, `fsevents`) trees; CI installs the root tree
with `--ignore-scripts` in judge/conformance.

| Tree | Before (all / prod) | After this shard | Notes |
|---|---|---|---|
| root (server runtime: `pg` only) | 0 / 0 | 0 / 0 | No change needed. |
| `scripts/porting/postgres-contract` | 0 / 0 | 0 / 0 | No change needed. |
| `apps/dashboard` | 24 (2 critical, 14 high) / 13 | **1 high / 1 high** | `npm update` within declared semver ranges, lockfile only (`package.json` unchanged); includes react-router 7.1.x → 7.18.8. Lint and build green after. |
| `apps/eoas` | 34 (6 critical, 13 high) / 24 | 31 / **16 (1 critical, 3 high)** | Exact-pinned Expo stack; see disposition. |

- Dashboard remainder: `zod` high
  (GHSA-mrhx-c7xc-m3w5, memory exhaustion validating oversized
  constrained collections; fix is zod 4.x, a major). The only MIT
  use is the login form schema (`src/pages/Login/index.tsx`)
  validating the user's own input, so the oversized-collection
  input is not attacker-controlled. **S-7 (low in this use;
  accepted until a zod-4 migration is scheduled for its own sake —
  reopen immediately if zod ever validates server- or
  peer-supplied payloads).**
- eoas: the tree cannot `npm update` cleanly — it carries a
  pre-existing peer conflict (`eslint@8.57.1` pinned by range vs
  `eslint-config-universe@14` requiring eslint ≥ 9), so resolution
  needs `--legacy-peer-deps`, and most of the Expo stack is
  exact-pinned (`@expo/config` 10.0.11, `@expo/config-plugins`
  9.0.12, …) with advisory fixes only in later majors. Within-range
  targeted updates were applied for the directly reachable
  critical/high packages (form-data 4.0.1 → 4.0.7, cross-spawn,
  glob/minimatch, picomatch, flatted, js-yaml, node-forge, tmp, ajv,
  browserslist; lockfile only) and build/lint re-verified. Prod
  remainder: tar critical (fix is a major), @xmldom/xmldom and
  brace-expansion high (pinned under the exact Expo stack), joi
  high (exact direct pin 17.11.0), and moderates under the same
  pins. The remainder
  is **S-8 (medium as a supply-chain posture, low exploitability in
  a local CLI that processes the operator's own project files)**:
  closing it means an Expo-stack major upgrade of the CLI, which is
  a parity-visible change needing its own shard and the eoas E2E
  gate, not a lockfile sweep. Release-process rule recorded here:
  `npm audit --omit=dev` on root + dashboard is a release gate
  (root must stay 0; dashboard must stay at the S-7 remainder or
  better); eoas audit output is reviewed at each CLI release until
  S-8 closes. Wiring that gate into CI belongs with the CI-residuals
  shard's workflow ownership; the exact step is
  `npm audit --omit=dev` in `.` and `apps/dashboard` (the latter
  needs the S-7 exception recorded until zod 4 lands).

A-10 is closed: the three uncovered areas have had the review, the
critical/high items reachable within this shard's file scope are
fixed (S-1, S-2, dashboard lockfile), and the remainders are graded
and recorded with reopen triggers (S-5, S-6, S-7, S-8).

## A-11. Dashboard lint: 51 → 0

Measured at base: 51 problems — 41
`@typescript-eslint/no-unused-vars` (every one an underscore-prefixed
`_props`/`_permission`/`_fallback` parameter in clean-room stub
components), 9 `react-refresh/only-export-components` (4 ui
primitives exporting variant helpers, 5 context modules exporting
provider + hook), 1 unused eslint-disable directive.

Disposition, by rule:

- `no-unused-vars`: configured `argsIgnorePattern: '^_'` in
  `apps/dashboard/eslint.config.js`. The underscore parameters are
  deliberate signature preservation — a stub keeps the props type of
  the surface it replaces and names the parameter unused. Renaming
  them away would churn 41 stub files to say less. Variables (not
  parameters) remain fully checked, so real dead code still fails.
- `only-export-components`: turned off only for
  `src/components/ui/**` and `src/**/*Context.tsx`, with the reason
  recorded in the config. Splitting variant helpers or hooks out
  would churn every import site for a dev-only fast-refresh nicety.
  The rule stays a warning everywhere else.
- The unused directive in `src/lib/SelectedAppContext.tsx` was
  removed (the dependency array was already complete).

`npx eslint .` in `apps/dashboard` now exits 0. Decision on CI:
lint should join the `dashboard-build` job in `push.yml`
(`npm run lint` before `npm run build`); the step is not added here
because workflow files are the CI-residuals shard's scope in this
stage — coordinator to add the one step, after which A-11 is
enforced rather than merely true.

## A-13. Partial-coverage Go-test rows: row-by-row disposition

The 13 rows carrying a "partial" marker in
`stage9-gotest-audit.md`, plus the 3 rows whose caveat is worded
differently (copy-deadline, real-DB round trip, concurrent
rotation). "Closed" means the un-asserted cases are now asserted or
were already asserted elsewhere and the audit row understated it;
"kept" means the remainder is consciously not re-run, with the
reason and the trigger that would reopen it.

| Go test row | Partial remainder | Disposition |
|---|---|---|
| `internal/services/branch_surfing_test.go` | listSurfableBranches filtering | **Closed.** New test asserts pattern filtering, mapped-branch exclusion, total vs page cap (10/500), and surfing-off 404 (`stage10_review_residuals.test.ts`). |
| `test/dashboard_path_traversal_test.go` | traversal cases | **Closed.** New test drives the real asset handler with `../`, `%2e%2e`, nested, and backslash variants and asserts the reader seam is never reached with a traversal path. |
| `test/url_encoding_test.go` | encoded-plus end-to-end | **Closed.** New test asserts `%2B` survives as `+` and bare `+` decodes to space through `manifestParams` query fallback. |
| `test/assets_test.go` | gzip/brotli variants | **Closed (already covered, row understated).** `internal/compression/compression.test.ts` asserts brotli preference, gzip-only, `gzip;q=0` substring semantics, brotli-unavailable fallback to gzip then identity, encoder-failure 500 shape, and header preservation — the audit row cited only handlers/cdn suites. |
| `internal/services/bsdiff_protocol_test.go` | patch-lookup cache | **Closed (already covered).** Patch cache miss/hit/singleflight/missing-not-stored, LRU byte eviction, and null-reader fail-closed are asserted in `internal/services/services.test.ts`; patch redirect edges in `internal/cdn/patch_redirect.test.ts`. |
| `test/cli_token_reach_test.go` | token-reach matrix | **Closed (already covered).** `internal/router/access_app.test.ts` + `routes_publish.test.ts` assert branch-required, no-token-route refusal, policy consultation with branch/action, policy denial, stateless skip, and undeclared-access boot refusal. |
| `internal/bucket/staging_test.go` | copy-deadline cases | **Kept.** Promote/hash-verify/already-stored are asserted; the deadline cases are timing races against a fake store and would test the fake's clock, not behaviour. Reopen if staging copy gains a real deadline parameter. |
| `internal/services/deployment_dedup_test.go` | late-upload races | **Kept.** Dedup routing and concurrent-promote byte correctness are asserted in `bucket.test.ts`; the remaining race interleavings need a real object store's conditional-write semantics (hosted gate B-1 territory). |
| `internal/repository/signing_keys_postgres_test.go` | concurrent real-DB rotation | **Kept.** Count guard asserted; concurrent rotation needs real Postgres (seeded conformance), not a unit fake. |
| `internal/repository/asset_mapping_postgres_test.go` | real-DB round trip | **Kept.** Mapping logic asserted in `asset_mapping.test.ts` + `update_postgres.test.ts`; the round trip is seeded-conformance territory. |
| `internal/handlers/dashboard/password_reset_handler_test.go` + `internal/services/user_password_reset_test.go` | admin/SSO + refusal matrices | **Kept.** Reset-requires-admin is asserted at the handler; the SSO arms exercise ee-stub surfaces whose community behaviour is refusal-by-design (D-17), so matrix cells would assert the stub, not behaviour. Reopen if SSO ever enters the parity guarantee (legal/owner item C-1/C-7). |
| `internal/services/session_revocation_test.go` | disable/demote matrix | **Kept.** Refresh-replay revocation and password-rotation revocation are asserted in `auth.test.ts`; disable/demote cells run through permission-gated routes that refuse everyone in community mode (D-17). Same reopen trigger as above. |
| `internal/services/sourcemap_upload_test.go` | verify-retry | **Kept.** Hash-verify on upload and store/promote/cleanup are asserted in `bucket.test.ts`; the retry loop is a timing behaviour of the cloud store path (hosted gate B-1). |
| `test/dashboard_test.go` | 34-function matrix | **Kept.** Handler-level coverage (33/33 in stage 9) plus the real-UI E2E shard (A-5) is the replacement; re-running the Go matrix cell-by-cell would duplicate both. |
| `test/republish_cas_test.go` | CAS-republish download path | **Kept.** Dedup/already-stored and republish handler mapping are asserted; the download path is exercised by the eoas publish E2E and mixed-operation harnesses against real storage. |

A-13 is closed as a bookkeeping item: 6 rows closed (3 by new
tests, 3 by evidence the audit row understated), 10 kept with
reasons and reopen triggers. No ledger row changes: all 16 were
already `ported`.

## A-14. P1 excluded test rows (13): reopening review

| Go test row | Why excluded | Disposition |
|---|---|---|
| `internal/services/dashboard_auth_audit_test.go`, `delivery_audit_test.go`, `management_audit_test.go`, `user_service_audit_test.go` (4) | Audit-event emission | **Kept excluded.** The audit surface is a 501 stub by design in community mode; the generic audit seam is covered in `services.test.ts`. Reopens only if audit emission enters the parity guarantee — owner/legal decision C-7, not engineering. |
| `helm/helm_template_test.go` | Deployment template rendering | **Kept excluded.** `release-dry-run.yml` already runs helm lint/template/package green; assertion-level rendering tests would pin template text, not behaviour. Reopen if chart values gain conditional logic worth asserting. |
| `internal/bucket/azure_integration_test.go` | Azurite emulator integration | **Kept excluded.** Wire behaviour is asserted in `azure_dataplane.test.ts`; real Azure is hosted gate B-1. |
| `internal/auditlog/catalog_parity_test.go` | Reads an ee path | **Kept excluded.** The golden action list is pinned in `auditlog.test.ts`; the catalog check itself cannot run without reading ee originals, which the clean-room rule forbids. Permanent. |
| `internal/providers/gcp/app_creation_test.go` | App-creation refusal on unreadable known secret | **Kept excluded, noted as the strongest reopen candidate.** Only secret-read sharing is covered (`secretcache.test.ts`). The refusal path is fail-closed behaviour worth a fixture when the GCP provider next changes; it needs a fake Secret Manager that turns unreadable mid-flight. Filed as a follow-up, not a parity blocker. |
| `internal/providers/gcp/export_test.go`, `internal/services/export_test.go`, `internal/services/refresh_token_repo_fake_test.go`, `internal/repository/main_test.go`, `internal/services/main_test.go` (5) | Helpers/harnesses/fakes, no behaviour of their own | **Kept excluded, permanent.** TS suites use their own fakes and setup; there is nothing to port. |

A-14 is closed: 12 rows stay excluded with reasons (5 permanently),
1 (GCP app-creation refusal) is the named follow-up candidate. The
guarantee decisions behind the audit/helm rows remain C-7.

## A-15. Two by-design unported cases

- `TestLargeBundles` (bsdiff): env-gated and skipped in Go itself;
  the TS bsdiff suite asserts determinism and round-trips at normal
  sizes. A large-bundle case would measure memory/time, not
  correctness, and belongs to the hosted load gate (B-5) if anywhere.
  **Kept unported, permanent unless bundle-size limits change.**
- Logging-middleware flush case (`TestLoggingMiddlewarePreservesFlush`):
  no TS surface — the Fetch-shape streaming divergence is recorded
  in `logging_middleware.ts`. There is no `Flush()` to preserve in a
  `Response` body stream. **Kept unported, permanent.**

A-15 is closed by declaration; neither case needs a reason beyond
parity bookkeeping, and none was found.

## Verification in this shard

- `node --test internal/handlers/stage10_review_residuals.test.ts`
  3/3; with `handlers.test.ts`, `router.test.ts`,
  `cmd/api/compose.test.ts`, `cmd/api/vercel.test.ts`: 76/76.
- `cmd/api/boot.test.ts`: new XSS test passes; the file's IPv6-bind
  test fails on this VM (no IPv6 loopback) identically at base —
  pre-existing environment failure, CI is the judge.
- `tsc --noEmit` (root) clean. Dashboard `eslint .` exit 0,
  `npm run build` green, ee-boundary artifact scan green.
- `npm audit`: root 0, dashboard 24 → 1 (S-7), eoas prod 24 → 16
  (S-8 remainder recorded); eoas build/lint green and unit suite 209/209 after.
