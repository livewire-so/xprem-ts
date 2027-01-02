# Deploy to Supabase Edge Functions

Entry point: `cmd/api/supabase-edge.ts` (`Deno.serve`).
Template: [`platform/supabase-edge/config.toml.example`](../../platform/supabase-edge/config.toml.example).
Per-runtime notes: [`platform/README.md`](../../platform/README.md).

> **Verification status.** This entry point boots in conformance
> CI and was exercised locally under plain Deno against a local
> Postgres. It has not been verified on real Supabase hosting
> yet, including Supavisor behavior under churn and the pinned
> deno-postgres driver's timestamp precision. Follow this guide
> as the intended procedure and verify each step against your own
> project before serving production traffic.
>
> **Periodic jobs do not run on this runtime.** Jobs enqueue but
> do not execute: no hosted scheduler can invoke the entry
> point's `scheduledHandler` today, and an HTTP call to the
> function's fetch URL is deliberately not dispatched as cron,
> because no standard header distinguishes a scheduler call from
> user traffic. Do not add a `pg_cron` HTTP job expecting it to
> drive the queue. If you need periodic execution (staged-upload
> cleanup, rollout progression jobs, and similar), run one of
> the other runtimes against the same database as the job host,
> or choose a different runtime for the server.

Start with the shared steps in [README.md](README.md): generate
the configuration with `npx eoas server:init`, validate it, and
apply migrations as the single release job (this runtime does not
run migrations).

## 1. Prepare Postgres through Supavisor

Database access goes through Supavisor in transaction mode with
pool size 1 (deno-postgres, pinned in
`platform/supabase-edge/deno.json`). Use the transaction-mode
pooler connection string for `DB_URL`.

Session-scoped features (advisory lock, LISTEN/NOTIFY, prepared
statements) must not be assumed behind the pooler; periodic
single-fire rests on the `river_job` unique index.

OTA tables are service-role-only: review Data API exposure before
deploying, and do not expose the tables through the Data API.

## 2. Prepare object storage

There is no persistent filesystem, so `STORAGE_MODE=local`
refuses. Use `s3` (including S3-compatible stores such as
Supabase Storage's S3-compatible API), `gcs`, or `azure`, with the
matching bucket and credential variables from the generated
configuration.

## 3. Configure the function and secrets

Merge the template into your project's `supabase/config.toml`:

```toml
[functions.xprem-ts]
verify_jwt = false
entrypoint = "../../cmd/api/supabase-edge.ts"
```

`verify_jwt = false` is required: the function authenticates
requests itself (dashboard JWT, CLI API keys, signed manifests),
and platform JWT verification would reject legitimate
update-protocol traffic. Adjust the entrypoint path to where this
repository sits relative to your `supabase/` directory.

Register secrets with `supabase secrets set`, in this order:

```sh
supabase secrets set DB_URL=postgres://...
supabase secrets set JWT_SECRET=...
supabase secrets set BASE_URL=https://updates.example.com
supabase secrets set STORAGE_MODE=s3
supabase secrets set AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
supabase secrets set XPREM_VERSION=vX.Y.Z
supabase secrets set USE_DASHBOARD=true
```

- `DB_URL` is required for DB mode: mode selection is `DB_URL`
  presence on every runtime. Without it the composition root
  takes the stateless branch and refuses to boot unless the
  flat-env app config is set instead.
- `XPREM_VERSION` goes through secrets even though it is not
  secret, because the entry point reads it from the function
  environment. Set it to the release tag being deployed and
  update it on every deploy.
- Add `DB_KEYS_MASTER_KEY_B64` when using DB-sealed signing keys.

Never put secrets in `config.toml`. Cache is in-memory only:
`CACHE_MODE=redis` refuses at composition init and readiness
never flips.

## 4. Build the dashboard embedding and deploy

The entry point statically imports the generated dashboard
embedding, so build it before deploying; bundling fails closed
without it.

```sh
npm run build:dashboard
supabase functions deploy xprem-ts
```

The function bundle carries the embedded dashboard, and
`/dashboard` serves from the bundle exactly as on Node. Note the
function is served under your project's functions URL
(`https://<project-ref>.supabase.co/functions/v1/xprem-ts` unless
you front it with your own domain); `BASE_URL` must be the public
origin clients and the dashboard actually use.

## 5. Verify

```sh
curl -i https://updates.example.com/hc
curl -i https://updates.example.com/ready
```

Then open `/dashboard`, sign in, and publish a first update with
`npx eoas publish --branch production` as in
[README.md](README.md#5-verify). Remember the periodic-jobs limit
above when checking background behavior: enqueued jobs will not
execute on this runtime.
