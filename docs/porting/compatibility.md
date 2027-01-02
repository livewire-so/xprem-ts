# Compatibility table: parity guarantee definition

The port guarantees the same functionality as the Go original across
Node.js, Bun, and edge runtimes (Cloudflare Workers, Vercel, Supabase Edge
Functions/Deno). The guarantee covers the full MIT scope. Enterprise
Edition (`ee/`) functionality is outside the guarantee. Grades below define
verification strength and completion order, not exclusion.

Baseline: upstream pin `6c8db842db761fffe1c755247623b8df1b59048c`
(see `UPSTREAM.md`). Measured inventory: `inventory.md` /
`inventory.json`. Per-file mapping: `MAPPING.tsv`.

## P0 — full compatibility

Verified by the golden/differential judge and the full runtime conformance
suite.

- Update protocol surface: `GET /manifest`, `/assets`, `/branch_lists`;
  protocol versions 0 and 1; multipart responses; directives including
  no-update and rollback; branch surfing; failed-update and fatal-error
  handling; server-defined headers and manifest filters; key rotation via
  `expo-expect-signature`.
- Rollout and A/B bucketing: `SHA256(clientID + ":" + salt)`, first 8 bytes
  big-endian uint64 divided by MaxUint64; empty client ID always excluded;
  assignment stability when percentages grow.
- Signing: RSA PKCS#1 v1.5 SHA-256 over the exact transmitted bytes
  (P0 verification uses env/file key storage; DB-sealed and cloud secret
  storage complete in P1);
  pre-signing of fixed bodies plus request-time fallback for dynamic
  variants; signing failure fails closed, never unsigned.
- Publishing API used by the unmodified upstream eoas CLI: requestUploadUrl,
  markUpdateAsUploaded, rollback, republish, uploadLocalFile,
  runtimeVersions, publish-groups, including error semantics and the
  staged-upload, hash-verify, promote sequence.
- Database: Postgres schema, migrations (49 SQL + 3 Go migration units,
  including the first-admin seed), and SQL text unchanged; Go migration
  logic is ported, migration units and order are not changed. The port
  must run against an existing Go-deployment database, share it during
  mixed operation, and allow returning to the Go build without restore or
  conversion. Only the driver/connection layer differs per runtime.
- Configuration: environment variable keys and defaults identical to the Go
  build (110 keys inventoried across Go code, helm values, compose, and app
  bundles; defaults extracted from `DefaultEnvValues` where present, see
  `inventory.json` `env_keys`. Dashboard/eoas bundle variables are in the
  same inventory).

## P1 — required for general deployment

Verified by feature E2E plus a conformance subset; included in stage exit
criteria. Order: multi-storage, stateless, MCP, bsdiff.

- eoas CLI commands, options, and exit codes (the CLI itself is already
  TypeScript and keeps its path and structure).
- Dashboard MIT screens and the management API (apps, branches, channels,
  rollouts, API keys, signing keys, auth). Dashboard ee screens are removed
  or replaced by inactive stubs.
- MCP MIT tools (16) with OAuth 2.1 (DCR/PKCE/refresh, well-known routes).
- Multi-storage: S3/R2, GCS, Azure Blob, local filesystem semantics unified
  behind the upstream object-store interface.
- Stateless mode; Redis cache implementation alongside in-memory;
  key storage via env, files, DB sealing, and AWS/GCP secret managers.
- expo-import; bsdiff patch generation (Node/Bun/CI job), serving, and
  full-bundle fallback.
- Background jobs and cron with identical retry and duplicate-execution
  contracts; the executing runtime may differ (see intentional
  differences).
- Observability contract: `/hc`, `/ready`, `/metrics`, log fields.
- Deployment assets and documentation: Node/Bun Docker images, Workers /
  Vercel / Supabase deployment configuration and guides, helm chart
  counterpart, grafana dashboard, configuration reference, Go-to-TS
  replacement guide, version policy with the upstream-pin correspondence
  table.

## P2 — confirmed at stage 0

- eoas CLI and `@xprem/control-center`: not carried in this
  repository (removed 2027-01-02); consumed from upstream npm at
  the tracked upstream release. The server's obligation is the
  wire surface they speak, verified by driving the unmodified
  upstream CLI in CI.
- `apps/example-app` / `apps/updates-debugger`: upstream reference
  clients, not carried in this repository; excluded from server
  parity.
- `skills/`, `test/` fixtures and sample exports: kept as-is; test fixtures
  are assets, not port targets.

## Excluded from the guarantee (ee)

Observe, identity/device check-in, RBAC beyond admin/member, SSO, audit
log, API key restrictions, branch protection, GeoIP, symbolication,
telemetry, licensing checks, and ee MCP tools. MIT code reaches these at
23 Go import sites (21 production, 2 test; all in `internal/router`) and
34 dashboard import
sites; each is replaced by the community fallback specified in
`license-inventory.md`. The authoritative authorization policy is
fail-closed (PORTING.md section 12): unsupported permission features —
including API key restrictions and branch protection — are never silently
unenforced. On a database shared with a Go deployment, restricted
configurations this port cannot enforce cause the affected requests
to be rejected; logging or recording the restriction may accompany
the refusal but never substitutes for it. GeoIP rules whose location
input is unavailable deny the governed request rather than evaluating
as if no restriction existed. These cases are differential-judge
targets with independent denial tests.
These divergences are intentional and must be stated in deployment
documentation.

## Intentional differences

- Pre-signing of fixed manifest/directive bodies (response equivalence is
  preserved and judged byte-for-byte).
- JWT verification is stricter than Go's: the port pins `alg` to HS256
  and requires `exp` at every site, while Go's bare `ParseWithClaims`
  accepts HS384/HS512 and exp-less tokens at sites that do not check
  manually (PORTING.md section 9). No token Go mints is affected.
- Graceful shutdown on the Node/Bun entry points (D-8,
  `interface-decisions.md` section 7): Go has no signal handling and
  SIGTERM kills without drain; the port stops accepting, flips
  `/ready` to 503, drains in-flight handlers up to a fixed 25-second
  deadline, and exits 0 (second signal exits immediately, also
  code 0; no new env keys). Edge entry points invent no signal
  handling. Bun additionally cannot reproduce the Go pre-dotenv
  env-capture order (it loads `.env` before user code), and entry
  points without a raw request target (Bun/Workers/Vercel/Supabase
  Edge) judge probes/routing on the platform-normalized path
  (interface-decisions.md section 6).
- Job execution host per runtime (Workers cron triggers, Vercel
  platform cron with required `CRON_SECRET`, in-process scheduler
  on Node/Bun) behind identical job definitions; edge cycles wait
  for the jobs they start. Supabase Edge has no execution host
  today — `scheduledHandler` cannot be invoked by pg_cron — so
  jobs there enqueue without executing. During mixed Go/TS
  operation, periodic-job firing is owned by one side only (Go
  leader or TS schedulers); TS-only operation enforces
  single-fire by unique-key insert (D-10).
- Expo provider GraphQL timeout (stage-10 audit A-3): every
  provider request is bounded at 5 seconds combined with the
  caller signal and fails closed on expiry. Go sets no deadline,
  so a hung provider hung stateless dashboard reads; here read
  paths surface the timeout, credential resolution answers
  unresolved (auth refuses), and the app-name lookup falls back
  to the app id with the failure negative-cached.
- Staged-upload cleanup job (stage-10 gate 16, audit A-1): a
  daily periodic job with no upstream counterpart reaps staged
  upload scratch (`.uploads/` prefixes and promote `.pending-`
  objects) older than 7 days. Only strictly classified staged
  keys are deleted; final update/CAS/source-map objects are
  never candidates, so rollback targets, old-runtime assets,
  and incomplete-download references are retained by
  construction. It runs wherever a jobs client exists (DB
  mode); stateless mode has no jobs host and no reaper.
- Observability implementation (no Observe/ClickHouse writes).
- Runtime-specific code isolated in `platform/<runtime>/` and thin entry
  points under `cmd/api/`; mirrored code uses web-standard APIs only.
- File-name exception: `foo_test.go` maps to `foo.test.ts`.
- Filesystem-dependent features (local storage, key files) have per-runtime
  availability documented here as they are ported; edge runtimes route
  through object storage.
- Test files are not all mechanically translated: core protocol,
  bucketing, signing, and publishing tests are ported; the rest are
  replaced by the black-box judge, with the replacement or exclusion reason
  recorded per file in `MAPPING.tsv` notes as stages progress.

## Runtime matrix

Node.js (LTS, reference), Bun, Cloudflare Workers, Vercel (Node functions),
and Supabase Edge Functions (Deno) are all first-class targets. Grade
differences are verification frequency only; there is no permanent
feature-reduction tier. The same conformance suite runs on every runtime;
excluding a case for one runtime requires a recorded reason in this table.
Edge parity is judged for the deployment composition (edge runtime plus
external TypeScript job runner, connection pooler, and object storage), not
for the edge runtime alone. Vercel Edge Runtime and standalone Deno join
the conformance matrix after P0.
