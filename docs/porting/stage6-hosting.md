# Stage 6 real-hosting preparation

Templates and procedure for the release gates in `stage6.md`
(gates 5–9, 11–14). Nothing here has been deployed; example configs
describe shape and must be verified against the composition root
(gate 1) before first use. Existing state at base `6176511`:
`platform/` contains driver implementations only (shared
node-postgres core, per-runtime wrappers, deno-postgres adapter,
Redis socket adapters) — no deployment configs existed. This shard
adds example configs next to each runtime and this procedure.

Example files (copy, rename without `.example`, fill placeholders):

| Runtime | Example | Entry point |
|---|---|---|
| Cloudflare Workers + Hyperdrive | `platform/workers/wrangler.toml.example` | `cmd/api/workers.ts` |
| Vercel (Node functions) | `platform/vercel/vercel.json.example` | `cmd/api/vercel.ts` |
| Supabase Edge (Deno) + Supavisor | `platform/supabase-edge/config.toml.example` | `cmd/api/supabase-edge.ts` |
| Node / Bun (self-host) | `platform/node/README-deploy.md` | `cmd/api/main.ts` / `cmd/api/bun.ts` |
| Postgres | `platform/postgres/README-deploy.md` | migrations as single release job (D-5) |

## 1. What each verification step needs (accounts / credentials / billing)

Separated so approval can be given per row. "Billing" = a paid plan
or metered usage is required or realistically incurred; free tiers
exist for smoke tests but their limits (CPU ms, connections,
function duration) are themselves part of what must be measured —
record which plan each run used.

| Step | Account needed | Credentials to create | Billing |
|---|---|---|---|
| Workers deploy + Hyperdrive | Cloudflare | API token (Workers + Hyperdrive + R2 scope), Hyperdrive config pointing at Postgres | Workers Paid realistically required (CPU limits on free plan distort D-9 measurements); Hyperdrive included with Paid; R2 metered beyond free allowance |
| R2 object store | Cloudflare (same) | R2 bucket + S3-compatible access keys if presign path used | Metered storage/operations beyond free allowance |
| Vercel deploy | Vercel | Project + env vars; cron secret | Hobby can smoke-test; Pro realistically required for duration/concurrency headroom and cron frequency |
| Supabase Edge + Postgres | Supabase | Project, service-role key (server only), DB password, Supavisor pooler string | Free project can smoke-test; Pro realistically required for connection limits / no pausing during conformance runs |
| Real Postgres (non-Supabase) | Any (self-host or managed) | DB role for app + migration role | Self-host: none beyond host; managed: per provider |
| Real Redis | Any (self-host or managed) | Redis AUTH password / ACL user | Self-host: none; managed: per provider |
| S3 live data plane | AWS | IAM user/role scoped to one bucket (presign + object ops) | Metered, small at test scale |
| GCS live data plane | Google Cloud | Service account scoped to one bucket | Metered, small at test scale |
| Azure live data plane | Azure | Storage account + scoped key/SAS | Metered, small at test scale |
| Expo provider live calls | Expo | Expo access token (test account) | None for API calls |
| Real-device verification | Apple / Google developer accounts only if store builds needed; internal/dev builds avoid store review | Signing certs / provisioning for dev builds | Developer program fees only if not already held |
| Shadow dataset | None new | Read replica or dump access to production-shaped DB | Replica cost if provisioned |

Rules: credentials are created by the operator and injected as
platform secrets/env — never committed, never pasted into chat or
docs. Each run records provider, plan, region, and config version
alongside results; a result without its plan is not evidence for
CPU/connection-sensitive gates.

## 2. Per-runtime procedure

Common preconditions: gate 1 (composition root) closed; migrations
applied once from CI/Node as the single release job before first
traffic (D-5) — edge entry points never run schema migrations;
`JWT_SECRET` set; storage mode + bucket params valid (config refuses
boot otherwise); signing keys provisioned per chosen key-storage
mode; `BASE_URL` is the public origin.

Bucket migrations are the exception to "edge never migrates":
composition init runs them on every runtime, under a cache lock
that is only as shared as the cache. On local-cache runtimes
(Workers, Supabase Edge, any `CACHE_MODE=local` deployment) that
lock is process/isolate-local and does not exclude other
isolates. The release job must therefore also apply bucket
migrations first — boot one Node/Bun instance (or one instance
against shared Redis) against the target bucket and let it reach
`/ready` — before edge traffic or scale-out. After that,
composition init finds nothing pending. Racing first boot of
multiple local-cache isolates against an unmigrated bucket is
unsupported (freeze D-5 correction, PR #27 review).

Edge composition failure is permanent per isolate/instance: if
composition rejects (bad config, unreachable database, storage
refusal), `/hc` keeps answering 200, `/ready` stays 503 with the
boot body, the cause is logged once, and nothing retries —
fixing the cause requires a new isolate/instance (redeploy or
platform recycle), not waiting. Alert on `/ready` 503 persisting
past the platform's normal cold-start window and read the single
composition-failure log line; a health check on `/hc` alone will
report a never-ready deployment as healthy. Node/Bun instead exit
like Go's `log.Fatalf`, so the supervisor's restart policy is the
retry there.

Common smoke sequence (record status/body/timing each step):
`/hc` 200 → `/ready` 200 → publish via unmodified eoas → manifest
fetch (unsigned and signed app) → asset fetch → rollback →
republish → rollout percentage change → API-key revoke → publish
refused. Then the conformance subset for that runtime.

### Workers + Hyperdrive

1. Create Hyperdrive config → Postgres **direct** connection
   (baseline per PLAN §4.4; query cache disabled initially so
   rollout/rollback/key-revocation reads are never stale).
2. `wrangler.toml` from example: Hyperdrive binding,
   `compatibility_flags = ["nodejs_compat"]` (required — the pg
   driver factory is imported on every runtime), cron trigger for
   periodic jobs, secrets via `wrangler secret` (never `[vars]`
   for secrets). No R2 bucket binding: object storage is the
   S3-compatible API with secret credentials, R2 included.
3. Verify: pool max 1 + named statements behavior under churn;
   session-scoped features (advisory lock, LISTEN/NOTIFY) are not
   assumed through Hyperdrive — periodic single-fire rests on the
   river_job unique index, prove it with two scheduled invocations
   racing (gate 5). D-9 streaming/hash CPU-ms measured on the paid
   plan. `cf-connecting-ip` is the client IP source.
4. `/metrics`: leave `PROMETHEUS_ENABLED` unset unless the route is
   perimeter-restricted (security review F-3).

### Vercel

1. Node runtime functions (not Edge runtime) per compatibility
   table; env vars in project settings; pooler connection string
   (transaction mode), pool max 1.
2. Cron: platform cron → HTTP invocation; `CRON_SECRET` must be
   set in project settings or the cron path refuses every
   invocation (401, fail-closed — the `x-vercel-cron` header
   alone authenticates nothing). Verify duplicate invocation
   does not double-fire periodic jobs, and that a hand-sent
   `x-vercel-cron` request without the bearer token is refused.
3. Verify: function duration/body-size limits on publish upload
   path; cold-start readiness semantics (`/ready` without a boot
   phase — record behavior); `x-forwarded-for` trusted only because
   the platform overwrites it. `waitUntil` is not wired on this
   runtime (platform exposes it only via `@vercel/functions`,
   not a dependency here): supervised background work is
   best-effort after the response; the cron cycle awaits its
   jobs before responding, so job execution does not depend on
   it.

### Supabase Edge + Supavisor

1. Deploy function from `cmd/api/supabase-edge.ts`; secrets via
   Supabase function secrets; service-role key server-side only —
   OTA tables are service-role-only, Data API exposure reviewed
   before deploy (PLAN §4.4).
2. DB via Supavisor **transaction** mode; pool size 1;
   deno-postgres pinned (`jsr:@db/postgres@0.19.5`).
3. Verify: prepared statements under transaction pooling,
   timestamptz precision round-trip (open gate from `stage5.md`),
   function CPU/wall limits on signing + hashing paths.
   Periodic jobs do not execute on this runtime today: pg_cron
   cannot invoke `scheduledHandler` (it reaches only SQL or an
   HTTP call to the fetch URL, which is not dispatched as cron),
   so enqueue works and execution waits for an authenticated
   cron dispatch design. Supervised background work rides
   `EdgeRuntime.waitUntil`.

### Node / Bun self-host

1. Docker image (artifact after gate 1+3, see `stage6.md`) or
   direct process behind a TLS-terminating reverse proxy; direct
   Postgres connection + pool; Redis where configured.
2. Verify: graceful drain behavior per D-8 decision, probe
   semantics during bucket migrations (`/ready` 503 +
   `Retry-After: 15`), `TRUST_PROXY_HEADERS`/`TRUST_PROXY_DEPTH`
   match the actual proxy chain — wrong depth makes rate-limit IPs
   spoofable or collapsed.

## 3. Real-device verification

Per supported runtime version, iOS + Android: install dev/internal
build pointed at the hosted origin with the app's signing
certificate → initial update → publish new update → device picks it
up → signed manifest verifies → rollback directive → embedded
fallback → emergency known-good republish → key rotation with old
and new app builds coexisting. Record device OS, runtime version,
build type. Store-review builds are not required for this gate;
internal distribution is sufficient evidence.

## 4. Load / latency sanity (gate 11)

20–50 RPS sustained + burst against manifest (signed + unsigned),
assets, and publish paths, Go baseline first on identical data,
then TS. Report p50/p99, error rate, DB queries per manifest,
dynamic-signing ratio, cache hit rate. Numbers from free-tier
plans are labeled as such and do not close the gate.

## 5. Recovery rehearsal (gate 12)

On a staging copy, in order, each timed:

1. Postgres restore from backup → verify update/asset/signing-key
   references resolve against object store; manifest serves;
   publish works; no incomplete update visible.
2. Object-store outage → manifest behavior (error, never unsigned
   or partial), recovery without manual repair.
3. Signing-key loss/rotation → old app builds keep verifying,
   new publishes sign with new key, unreadable key yields 500 not
   unsigned (security review F-5).
4. Cache flush/outage → correct responses, rate limits degrade as
   recorded in F-4, no cross-client manifest confusion after refill.
5. Emergency: rollout stop + known-good republish, timed end to
   end; origin switch to alternate domain if applicable.

Evidence: rehearsal log with timestamps, operator, dataset shape,
and pass/fail per step, filed under `docs/porting/`.

## 6. Shadow run (gate 14)

Per constraints in `stage6.md`: read-only mirroring of manifest /
branch_lists traffic against production-shaped data, separate cache
namespace, byte-exact signature comparison, diff report with
mismatch classification. Writes excluded or sandboxed. Exit: zero
unexplained diffs over an agreed window (minimum one full publish +
rollback cycle in the source data).

## 7. Community-mode dashboard limits (security review F-2)

Final clean-room behavior (D-17), not a defect to widen around:
permission-gated routes refuse every dashboard principal, admins
included, because this build cannot judge ee role grants. In
community mode the dashboard therefore cannot:

- create or delete branches or channels, edit channel→branch
  mapping or branch surfing, or toggle branch protection;
- start, adjust, or end channel rollouts; set update rollout
  percentages; roll back or republish from the dashboard;
- create or revoke API keys, or read/write per-key access rules
  (IP allow-list, branch rules) — the access-rules surface answers
  501;
- delete or rename an app, change its git URL, or download its
  certificate;
- add or retire signing keys from the dashboard in DB mode --
  admin-only signing-key add/retire refuse 403 there too (same
  visibility seam, measured in stage7-gates.md gates 15/16
  finding 1; stage-8 decision: no seam exemption, this document
  corrected to match). Provision/rotate signing keys outside
  the dashboard in DB mode; do not plan a dashboard key-rotation
  step into a DB-mode runbook.
- use roles/permissions administration, audit log, licensing,
  SSO, device identity, or Observe surfaces (501 not-supported).

What still works: CLI/API-key flows (publish, rollback, republish
via eoas) under the F-1 community policy — a key carrying
restriction rows is refused, so restricted keys must be replaced
with unrestricted ones or the deployment needs the ee build;
read-only AnyViewer dashboard views in stateless mode
(single-tenant assertion, boot-logged).
In DB mode there is no visibility seam, so AnyViewer dashboard
views refuse dashboard sessions too (fail-closed); do not add a
seam against a shared multi-tenant database.

Operator opt-in for a single-tenant DB deployment: setting
`SINGLE_TENANT_DASHBOARD=true` asserts the database belongs to
this deployment alone (same assertion shape as stateless mode,
boot-logged as a warning). Only then does DB mode install the
visibility seam and let the community RBAC fallback judge the
principal: `fallbackAdminOnly` routes require an admin account,
`fallbackAnyMember` routes accept any logged-in account. Without
the assertion the fail-closed behavior above is unchanged. Never
set it against a shared multi-tenant database: every dashboard
account would see and administer every app in it. Local
real-environment verification (2027-01-01) found the default
DB-mode dashboard cannot bootstrap at all (app creation succeeds,
then branch/channel/API-key/certificate routes all refuse 403 and
the app list answers 500), which is what this opt-in exists for;
multi-tenant deployments still need the ee build.
