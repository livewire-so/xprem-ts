# platform/: runtime implementations behind mirrored interfaces

This directory holds the runtime-specific implementations;
`cmd/api/*.ts` holds the thin entry points that wire them. The
per-runtime Postgres driver decision (interface-decisions.md D-4) is
implemented here: the shared node-postgres core in
`postgres/pg-executor.ts`, thin wrappers in `node/`, `bun/`,
`workers/` (Hyperdrive, pool max 1, named statements) and `vercel/`
(transaction-mode pooler, pool max 1), and the deno-postgres adapter
in `supabase-edge/` (pool size 1, pinned `jsr:@db/postgres@0.19.5`).
`node/migrations.ts` supplies the goose composition units (49 SQL
files parsed from exact bytes + 3 Go units) and wires the migration
deps; migrations run from CI/Node as the single release job (D-5).
`node/pgtest.ts` wires the pgtest package lock. Real-hosting and
pooler conformance (Hyperdrive/Supavisor pid identity, prepared
statements under churn, deno-postgres timestamptz precision) is the
stage-6 gate; local fake-client tests do not prove it.

## Isolation rules (PORTING.md sections 1 and 12)

- Runtime-specific code lives only in `platform/<runtime>/` and
  `cmd/api/*.ts`. Mirrored code (the tree-mirrored packages outside
  those two places) uses web-standard APIs only: `Request`/`Response`,
  `crypto.subtle`, `TextEncoder`, `URL`, `AbortSignal`, `fetch`.
- Mirrored code never imports `platform/<runtime>/`. It depends on an
  interface owned by the consuming package (or the stage-4 frozen
  interface home); the composition root in the entry point constructs
  the platform implementation and injects it. Platform code may
  import mirrored types; the reverse direction is a lint failure.
- Partial-compatibility layers are not a portability strategy:
  `nodejs_compat`, `npm:` specifiers, and Bun's Node surface each
  prove themselves per API in `conformance` before use.
- No runtime imports another runtime's directory (stage 12, lint
  gate): `platform/<runtime>/` and the `cmd/api` entry points may
  import their own runtime plus the shared `platform/postgres/`
  and `platform/node-compat/`. The latter is the one home for code
  written against the `node:*` surface Node and Bun both implement
  (local filesystem, Redis TCP/TLS transport, migration runner);
  `platform/node/`, `platform/bun/`, and `platform/vercel/` hold
  only re-export wrappers for it, so the shared surface is named
  once instead of Bun reaching into `platform/node/`.
- A platform implementation must not change observable behavior
  behind the interface: same bytes, same errors (translated to the
  section 5 sentinels at the same layer Go translates them), same
  retry and duplicate-execution contracts. A capability a runtime
  cannot provide is recorded in `docs/porting/compatibility.md` with
  a reason, never silently emulated where durability or atomicity is
  observable (section 15).
- Injected clock/RNG/ID sources (section 8) are constructed here or
  in the entry point and passed in; mirrored code never reads a
  clock, RNG, or UUID source directly.

## Layout

```
platform/
  README.md          this file
  postgres/          shared node-postgres executor core (no node:*)
  node-compat/       shared node:* surface (Node + Bun; no Bun.*/Deno.*)
  node/              Node.js implementations (node:* allowed)
  bun/               Bun implementations (web-standard first)
  workers/           Cloudflare Workers (bindings, waitUntil)
  vercel/            Vercel Node functions
  supabase-edge/     Supabase Edge Functions (Deno web-standard surface)
```

Directories are created with their first implementation, not before;
an empty directory is not evidence of support. Forbidden/allowed API
sets per directory are the table in PORTING.md section 12, encoded by
the lint gate.

## Wiring table

Structure only: which slot each runtime fills, not which library
fills it. Driver selection is D-4 (shard A document); the queue
replacement is D-10; Redis-vs-local cache availability per runtime
is D-18; bounded-memory hashing on edge is D-9.

| Slot | Node | Bun | Workers | Vercel | Supabase Edge |
|---|---|---|---|---|---|
| Entry point | `cmd/api/main.ts` (node:http adapter) | `cmd/api/bun.ts` (`Bun.serve`) | `cmd/api/workers.ts` (fetch + scheduled) | `cmd/api/vercel.ts` (Node function, fetch form) | `cmd/api/supabase-edge.ts` (`Deno.serve`) |
| Postgres driver | `platform/node/` implementation of the repository executor interface; driver per D-4 | `platform/bun/`; driver per D-4 | `platform/workers/` via Hyperdrive/connect; driver per D-4 | `platform/vercel/`; driver per D-4 | `platform/supabase-edge/` via Supavisor pooler; driver per D-4 |
| Object storage | local filesystem + S3/GCS/Azure clients behind the object-store interface | same interface; local filesystem allowed | S3-compatible client only (no R2 binding is read); no filesystem persistence | S3/GCS/Azure clients; no filesystem persistence | S3-compatible client; no filesystem persistence |
| Cache | in-memory local cache; Redis implementation where configured (D-18) | same | local only (D-18) | Redis or local (D-18) | local only (D-18) |
| Cron / jobs host | in-process scheduler in the entry composition | in-process scheduler | cron triggers -> `scheduled` handler, waits for started jobs | platform cron -> HTTP invocation, `CRON_SECRET` required (fail-closed), waits for started jobs | unwired: `scheduledHandler` exists but no hosted scheduler can invoke it; jobs enqueue, do not execute |
| Clock / RNG / ID | `systemClock` (`internal/types/clock.ts`) injected by entry | same | same | same | same |
| Secrets / key storage | env, files, DB-sealed, cloud secret managers behind the key-store interface | same | bindings/secrets + DB-sealed | env + DB-sealed | env + DB-sealed |
| Filesystem features | local object store, key files | same | routed through object storage or unavailable per compatibility table | same | same |
| Dashboard assets | embedded at build time, served from the bundle | same | same | same | same |

Job definitions are identical on every runtime; only the executing
host differs (`docs/porting/compatibility.md`, intentional
differences). The same holds for the probe contract: every entry
point serves the boot state (`/hc` 200, `/ready` 503 with
`Retry-After: 15`) until its composition root completes, or records
the difference.

## Dashboard assets: embedded at build time

Every entry point serves the same dashboard bytes from the bundle,
not from a filesystem path: the composition root
(`cmd/api/compose.ts`) defaults to the build-time embedded assets
(`internal/router/dashboard_assets_embedded.ts`), so `/dashboard`
works identically on Node, Bun, Workers, Vercel, and Supabase Edge
when `USE_DASHBOARD=true`. There is no dist directory to deploy
beside the server and no per-runtime asset wiring.

The embedding is generated, never committed. Before typecheck,
boot, bundling, or deploy on any runtime:

```sh
npm run build:dashboard
# = npm --prefix apps/dashboard ci
#   npm --prefix apps/dashboard run build
#   node scripts/porting/generate-dashboard-assets.mjs
```

That writes `internal/router/dashboard_assets.generated.ts`
(gitignored; a base64url map of `apps/dashboard/dist`, ~1.5 MB
generated / ~0.63 MB gzipped at the 2027-01-02 build). The import
is static, so skipping the step fails typecheck and boot closed
instead of deploying a dashboard-less server. The generator also
enforces the bundle-size budgets (raw dist and generated gzip) and
refuses source maps and symlinks in the dist. The Docker image
runs the same build + embedding in its dashboard stage; the dist
tree never reaches the final image.

Serving policy (`internal/router/routes_dashboard_assets.ts`):
content-hashed asset names are
`Cache-Control: public, max-age=31536000, immutable`; the SPA
index, the dynamic `env.js`, and unhashed files are `no-cache`, so
a redeploy's new index is picked up immediately. Decoded assets
are cached per isolate after first serve.

## Version stamp: `XPREM_VERSION`

Every entry point resolves the build version from the
`XPREM_VERSION` environment variable through `versionFromEnv`
(`cmd/api/compose.ts`) and stamps it via `initVersion`
(`internal/version/version.ts`) before constructing version
consumers. It is deployment surface, not app config: `config/`
never reads it. Set it to the server release tag being deployed
(`vX.Y.Z`, matching the Docker image tag / Helm appVersion of that
release; see `docs/porting/version-compatibility.md`) and update it
on every deploy:

| Runtime | Where to set it |
|---|---|
| Docker (Node) | Already stamped: `release.yml` passes the git tag as the `VERSION` build arg and the image exports it as `XPREM_VERSION`. Nothing to set. |
| Node / Bun (bare) | Process env or `.env`: `XPREM_VERSION=vX.Y.Z` (`platform/node/README-deploy.md`). |
| Workers | `[vars]` in `wrangler.toml` (plain var, not a secret; template: `workers/wrangler.toml.example`). Read from bindings. |
| Vercel | Project environment variables (template comment: `vercel/vercel.json.example`). Read from `process.env`. |
| Supabase Edge | `supabase secrets set XPREM_VERSION=vX.Y.Z` (template comment: `supabase-edge/config.toml.example`). Read via `Deno.env.get`. |

Absent or blank keeps the `"development"` default. That is a
development-only state, not a neutral one:

- Cache keys embed the version (dashboard, Expo provider, protocol
  and update caches), so an unstamped deployment shares the
  `development` key namespace forever and its keys never rotate on
  upgrade; a stamped deploy starts on a fresh key namespace by
  design (cold caches, no stale cross-version entries).
- The local cache's `clear()` only works when the version is
  `development`; stamped builds refuse it.
- The MCP server info reports the version string, so an unstamped
  deployment reports `development` to clients.

All replicas of one deployment must carry the same stamp: replicas
with different stamps use disjoint cache keys (correct but cold,
and shared-cache invalidation no longer reaches every replica's
namespace). During a rolling upgrade that disjointness is the
intended isolation; it ends when every replica is on the new stamp.

## What does not belong here

- Domain logic. Bucketing, signing, rollout, publishing, and every
  other mirrored behavior live in the mirrored packages; a platform
  file that branches on domain state is a defect.
- Clean-room replacements for excluded functionality. Those sit at
  the mirrored interface points, fail closed (PORTING.md section
  12), and are selected by the composition root like any other
  dependency; they are not a runtime difference.
- Configuration parsing. Env keys, defaults, and validation belong
  to the `config` package port; the entry point only supplies the
  raw environment (process env, bindings, function env) and the
  pre-dotenv snapshot the capture-order rule requires.
