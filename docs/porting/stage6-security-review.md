# Stage 6 security review (adversarial, read-only)

Scope: MIT ported code only, at base `6176511`. No `ee/**` original
was opened; ee replacements were reviewed as the stub files
themselves (outside `ee/`). No code was changed by this review;
findings are for the integration shard. Method: targeted reading of
the auth/signing/upload/SQL/logging surfaces plus grep sweeps
(secret-bearing log lines, `Math.random`, template interpolation in
repository SQL, CORS grants, security headers, constant-time
comparisons). Severity: critical / high / medium / low / info.

Overall posture: the port is unusually fail-closed — most surfaces
below were already hardened beyond Go parity with the divergence
recorded in-file. No critical or high exploitable defect was found
in ported code. The two medium findings are composition-root
decisions that become defects if wired naively; both must close with
gate 1 (`stage6.md`).

## Findings

### F-1 (medium) Default API-key access policy refuses every keyed credential

- Location: `internal/router/wire.ts:328` (`failClosedApiKeyAccess`),
  installed as default at `wire.ts:584`; enforced in
  `internal/router/access_cli.ts:47` for `keyId !== 0`.
- Evidence: the clean-room stub cannot judge ee API-key
  restrictions, so it refuses — correct fail-closed behavior for a
  database that may carry live restriction policy. But community
  mode in Go allows authenticated API keys unrestricted; if the
  composition root ships the default, eoas publish with a real API
  key always 403s, and the tempting "fix" under time pressure is an
  allow-all policy injected without checking whether the database
  carries restrictions.
- Recommendation: composition root must make this an explicit,
  logged operator decision: (a) refuse (default), or (b) a
  community policy that first proves no restriction rows exist for
  the app/key and refuses if any do. Never a bare allow-all. Cover
  with the D-17 fail-closed differential fixtures (restricted key,
  Go-written rows).
- **Status: closed (stage-6 integration, option (b)).** The
  composition root (`cmd/api/compose.ts`) injects
  `communityApiKeyAccessPolicy` (`internal/router/wire.ts`) in DB
  mode: allowance requires the existing generated enforcement read
  (`getApiKeyAccess`) to prove no restriction rows for the key —
  `api_keys.allowed_ips` unset/empty and no `api_key_branch_rules`
  rows; restriction rows, an unknown/revoked key (zero rows), and
  lookup failure all refuse with `errCliAccessDenied`. Stateless
  mode injects `statelessApiKeyAccessPolicy` (no database, so no
  restriction rows can exist; scoped to the configured apps). The
  choice is boot-logged in both modes; the wire default remains
  `failClosedApiKeyAccess` when a root injects nothing. Tests:
  `internal/router/wire.test.ts` (no-rows allow, rows refuse,
  lookup-failure refuse, stateless scope, fail-closed default).
  Remaining: D-17 differential fixtures against Go-written
  restriction rows are part of the seeded CI conformance gate, not
  yet evidenced.

### F-2 (medium) RBAC stub app-visibility depends on an injected seam

- Location: `internal/router/access_app.ts` (`FailClosedRbacService`,
  `AppVisibilitySeam`); permission routes refuse unconditionally.
- Evidence: without a seam, dashboard principals are refused app
  visibility (safe, but dashboard unusable); with a careless seam
  ("any signed-in account sees every app") AnyViewer routes expose
  branches, channels, signing keys, and API keys across tenants in
  a shared database — the exact fail-open the stub header warns
  about.
- Recommendation: single-tenant seam only behind explicit config
  asserting single-tenancy; default stays refuse. Add a startup
  warning naming the assertion. Permission-gated routes refusing
  everyone is final clean-room behavior (D-17) — operator docs must
  say which dashboard actions are unavailable in community mode so
  nobody "fixes" it by widening the seam.
- **Status: closed (stage-6 integration).** The seam is injected
  only in stateless mode, where the configured app list is the
  single-tenancy assertion, and boot now logs that assertion as a
  warning naming the shared-database prohibition. DB mode injects
  no seam: dashboard app visibility stays fail-closed.
  Permission-gated routes still refuse everyone (D-17 final);
  `stage6-hosting.md` §7 lists the unavailable dashboard actions.

### F-3 (low) `/metrics` unauthenticated when enabled

- Location: `internal/router/routes_infra.ts` — registered only
  when `PROMETHEUS_ENABLED=true`, no auth (Go parity).
- Evidence: metrics can leak app/branch cardinality and traffic
  shape. Parity behavior, but edge deployments (Workers/Vercel/
  Supabase) have no network perimeter by default, unlike the
  self-hosted Go deployment this assumed.
- Recommendation: hosting templates/docs must state: enable only
  behind a scraper-only route/perimeter, or leave disabled on edge.
  Do not change code parity silently; if a token guard is added,
  record it as an intentional difference.

### F-4 (low) Rate-limit strength depends on cache topology

- Location: `internal/ratelimit/ratelimit.ts` (cache-backed fixed
  windows; reserve-atomically, unreadable counter fails closed,
  IP normalization, empty HMAC secret refuses construction);
  `internal/cache/cache.ts:198` (unsupported `CACHE_MODE=redis`
  refuses startup, D-18).
- Evidence: with in-memory cache on multi-instance/serverless
  runtimes, counters are per-instance, so effective limits multiply
  by instance count and reset on cold start. The limiter itself is
  sound; the deployment shape silently weakens it.
- Recommendation: hosting docs per runtime state the required cache
  mode for auth surfaces (shared Redis, or accept-and-record the
  weaker bound). Conformance should include a two-instance
  counter-sharing check where Redis is claimed.

### F-5 (low) Signing-key load errors collapse to empty key on read paths

- Location: `internal/keyStore/keyStore.ts:62-75`
  (`mainPublicKey`/`mainPrivateKey` swallow load errors to `""`,
  misconfiguration `errKeyStoreConfig` rethrown);
  `internal/services/expo_protocol_service.ts:144` (`keyId === ""`
  returns unsigned by design).
- Evidence: the manifest signing path itself fails closed — an
  unreadable private key makes `signRSASHA256` throw, wrapped as a
  signing error, never an unsigned manifest where a keyId is set;
  cache key includes key fingerprint + content hash, cache-read
  failure signs fresh. Residual risk is operational: a key that
  silently reads as "not configured" can downgrade an app to
  unsigned if configuration also loses the keyId, with no alarm.
- Recommendation: keep parity behavior; add an operator-visible
  warning/metric when a configured signing key fails to load, and
  include "key configured but unreadable ⇒ manifest 500, not
  unsigned" in judge fixtures.

### F-6 (info) OAuth CORS wildcard

- Location: `internal/oauth/handler.ts:89-98`
  (`Access-Control-Allow-Origin: *`).
- Assessment: acceptable — Bearer-only, no cookies, PKCE S256
  required (`internal/oauth/authorize.ts:88`), code challenge
  compared constant-time (`internal/oauth/token.ts:280`). No change.
  Revisit only if cookie auth is ever added to these endpoints.

### F-7 (info) Dashboard CORS grants localhost origins

- Location: `internal/middleware/cors_middleware.ts` — own origin +
  `localhost`/`127.0.0.1`/`::1` (http/https only), no
  `Allow-Credentials`; auth is Bearer header.
- Assessment: matches the dev-SPA need; a malicious local process is
  already inside the trust boundary, and no credentialed grant is
  issued. `Vary: Origin` set. No change.

## Surfaces reviewed with no finding

- **Auth middleware** (`internal/middleware/auth_middleware.ts`):
  fail-closed throughout; CLI credential re-checked against route
  `APP_ID`; empty/non-Bearer token refused; account-store outage is
  500, never allow and never dead-session 401; admin middleware
  requires principal + `isAdmin` read per request; dashboard-only
  middleware refuses CLI credentials and missing principals.
- **CLI access** (`internal/router/access_cli.ts`): route-app
  re-verification before policy; stateless `keyId 0` skip only after
  that check; branch required.
- **JWT** (`internal/crypto/jwt.ts`): alg pinned HS256 (`none`,
  HS384/512, RS* refused), `exp` required, `crit` rejected, empty
  secret rejected, `subtle.verify` constant-time, overflow `exp`
  reads as expired. Hardening divergences from Go recorded in-file.
- **Config secrets** (`config/config.ts`): `JWT_SECRET` unset is
  fatal; DB-sealed key mode requires exactly one master-key source,
  both/neither fatal.
- **Upload path** (`internal/bucket/upload.ts`, `blobs.ts`,
  `keys.ts`; `internal/objectstore/store.ts:264` `validateKey`):
  staged → hash-checked reader → CAS promote; presign never names
  `cas/` on cloud stores; local-upload token is app+branch+key
  scoped JWT, 10-minute expiry, subject must resolve or minting
  refuses (fail-closed divergence from Go); `..` key segments
  rejected; BASE_URL userinfo redacted from errors/logs.
- **Presign scope**: per-key PUT presigns, deduplicated per blob;
  GCS direct signed GET 15 minutes (`internal/cdn/gcs_direct.ts`).
- **SQL surface**: generated pgdb queries parameterized; repository
  template interpolation is log/JSON text, not SQL; the one inline
  TS-layer statement (`rollout_postgres.ts` lock query) is a fixed
  string with bound parameters. No string-built SQL found.
- **Secret logging**: logging middleware redacts secret-bearing
  headers (Go's three plus any secret-marked name) and query
  strings; settings handler masks secrets via `maskSecret`; grep
  sweep found no log line interpolating secret/token/password
  values. `console.log` sites are injected print sinks
  (keyStore/secretcache), not secret output.
- **Headers**: `X-Content-Type-Options: nosniff` on error/asset/MCP
  paths; uploaded content served with
  `Content-Security-Policy: sandbox; default-src 'none'`.
  No HSTS/frame headers — assumed TLS-terminating proxy concern;
  note in hosting docs rather than code.
- **Client IP** (`internal/helpers/client_ip.ts`): forwarded headers
  honored only with `TRUST_PROXY_HEADERS=true`, depth-counted from
  the right, never below 1 — rate-limit/audit IP cannot be spoofed
  by header injection in default config. Edge entry points take the
  platform-set header only (workers/vercel skeletons).
- **Passwords**: bcrypt with verification cost cap (stored hash
  above cap refuses without burning CPU); bootstrap admin held to
  password policy.
- **Randomness**: no `Math.random` in mirrored/platform/cmd code;
  injected RNG/clock per PORTING.md §8.
- **Public path mount** (`internal/router/public_path.ts`):
  boundary-checked prefix strip, `/prefixfoo` cannot become `/foo`.
- **ee stubs**: permission routes 403, ee handler groups 501
  not-supported, GeoIP fail-closed when configured-but-unavailable,
  API-key policy F-1. No stub fails open.

## Not covered by this review

- Composition root wiring itself was out of scope at review time
  (gate 1); F-1/F-2 were its acceptance criteria and are closed
  above. The wired root has not had a fresh adversarial pass.
- Live-cloud credential handling (SigV4/GCS/Azure signing) beyond
  code reading; needs gate-7 live runs.
- Dashboard SPA (MIT frontend) XSS surface; server-side headers
  only were checked.
- Dependency supply chain (`pg` is the sole runtime dependency at
  base; lockfile review belongs to release process).
