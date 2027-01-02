# Deploy to Vercel

Entry point: `cmd/api/vercel.ts` (Node function, fetch form).
Template: [`platform/vercel/vercel.json.example`](../../platform/vercel/vercel.json.example).
Per-runtime notes: [`platform/README.md`](../../platform/README.md).

> **Verification status.** This entry point boots in conformance
> CI through a handler shim and was exercised locally against a
> local Postgres. It has not been verified on real Vercel hosting
> yet. Follow this guide as the intended procedure and verify
> each step against your own project before serving production
> traffic. The Node runtime is the supported target; the Edge
> runtime is not, until its constraints are proven.

Start with the shared steps in [README.md](README.md): generate
the configuration with `npx eoas server:init`, validate it, and
apply migrations as the single release job (this runtime does not
run migrations).

## 1. Prepare Postgres through a transaction-mode pooler

Serverless functions must not hold direct Postgres connections.
Point `DB_URL` at a transaction-mode pooler (for example Supabase
Supavisor in transaction mode, or PgBouncer in transaction mode);
the driver caps its pool at 1 per function instance.

Session-scoped features (advisory lock, LISTEN/NOTIFY, prepared
statements) do not survive a transaction pooler; periodic
single-fire rests on the `river_job` unique index instead.

## 2. Prepare object storage

There is no persistent filesystem, so `STORAGE_MODE=local`
refuses. Use `s3` (including S3-compatible stores), `gcs`, or
`azure`, with the matching bucket and credential variables from
the generated configuration.

## 3. Configure the project

Copy the template to `vercel.json` at the deployment root:

```sh
cp platform/vercel/vercel.json.example vercel.json
```

It declares the pieces the entry point relies on:

- a cron hitting `/api/cron` every minute; the cron cycle awaits
  the jobs it starts before responding
- `api/index.ts` as a Node 24 function (`maxDuration: 60`) — the
  deployment root needs an `api/index.ts` that re-exports the
  entry point handler from `cmd/api/vercel.ts`
- a rewrite sending every path to that function

Set the **Build Command** to build and embed the dashboard, so
the generated embedding the entry point statically imports exists
when the function is bundled; bundling fails closed without it:

```sh
npm run build:dashboard
```

Register environment variables in the Vercel project settings
(never committed), in this order:

1. `DB_URL` — the transaction-mode pooler connection string.
   Its presence selects DB mode.
2. `JWT_SECRET`
3. `BASE_URL`, `STORAGE_MODE`, and the storage credentials
4. `CRON_SECRET` — **required**. The cron path fails closed
   (401) without it, because the `x-vercel-cron` header alone
   authenticates nothing; set a long random value and Vercel
   sends it as the cron bearer token.
5. `XPREM_VERSION` — the release tag being deployed, updated on
   every deploy, identically for every environment serving the
   same release.
6. `USE_DASHBOARD=true` if you want the dashboard.

Cache: in-memory, or Redis (`CACHE_MODE=redis` with
`REDIS_HOST`/`REDIS_PORT` and credentials). Redis Sentinel is not
supported on this runtime and refuses at composition init rather
than falling back silently.

Note on background work: `waitUntil` is not wired on this
runtime, so supervised background work (manifest telemetry, audit
events) is best-effort after the response and may be cut when the
function freezes. The cron path does not depend on it.

## 4. Deploy

```sh
vercel deploy --prod
```

or push to the branch connected to the Vercel project. The
function bundle carries the embedded dashboard, and `/dashboard`
serves from the bundle exactly as on Node.

## 5. Verify

```sh
curl -i https://updates.example.com/hc
curl -i https://updates.example.com/ready
```

Then open `/dashboard`, sign in, and publish a first update with
`npx eoas publish --branch production` as in
[README.md](README.md#5-verify). Confirm the cron is registered
(Vercel project → Settings → Cron Jobs) and that its invocations
succeed; a 401 there means `CRON_SECRET` is missing or mismatched.
