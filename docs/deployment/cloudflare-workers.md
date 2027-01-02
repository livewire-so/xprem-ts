# Deploy to Cloudflare Workers

Entry point: `cmd/api/workers.ts` (fetch + scheduled handlers).
Template: [`platform/workers/wrangler.toml.example`](../../platform/workers/wrangler.toml.example).
Per-runtime notes: [`platform/README.md`](../../platform/README.md).

> **Verification status.** This entry point boots in the Workers
> emulator in conformance CI and was exercised locally against a
> local Postgres and S3-compatible storage. It has not been
> verified on real Cloudflare hosting yet; in particular, the
> Postgres driver running under `nodejs_compat` through a real
> Hyperdrive configuration is still a release gate. Follow this
> guide as the intended procedure and verify each step against
> your own account before serving production traffic.

Start with the shared steps in [README.md](README.md): generate
the configuration with `npx eoas server:init`, validate it, and
apply migrations as the single release job (this runtime does not
run migrations).

## 1. Prepare Postgres and Hyperdrive

Workers reach Postgres only through a Hyperdrive binding; without
it, DB mode fails closed.

1. Provision a Postgres database reachable from Cloudflare.
2. Create the Hyperdrive configuration:

   ```sh
   wrangler hyperdrive create xprem-ts-db --connection-string=postgres://...
   ```

3. **Disable query caching** on the Hyperdrive configuration, so
   rollout, rollback, and key-revocation reads are never stale.
   The baseline is a direct connection with the cache off.

`DB_URL` is still required as a secret (step 3): mode selection is
`DB_URL` presence on every runtime, and the Hyperdrive binding
alone does not select DB mode. Without `DB_URL` the composition
root takes the stateless branch instead of the deployment this
guide describes.

## 2. Prepare object storage

There is no filesystem and deliberately no R2 bucket binding:
nothing in the entry point reads one. Storage goes through the
S3-compatible API. For Cloudflare R2, point the S3 endpoint and
credentials at R2's S3-compatible API:

- `STORAGE_MODE=s3`
- `S3_BUCKET_NAME=<bucket>`
- `AWS_REGION` and `AWS_BASE_ENDPOINT` for the R2 endpoint
- `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` as secrets

GCS (`STORAGE_MODE=gcs`) and Azure Blob (`STORAGE_MODE=azure`)
also work through their clients. `STORAGE_MODE=local` refuses on
this runtime.

## 3. Configure wrangler.toml and secrets

Copy the template and fill the placeholders:

```sh
cp platform/workers/wrangler.toml.example wrangler.toml
```

The template already sets the load-bearing pieces; do not remove
them:

- `main = "../../cmd/api/workers.ts"` (adjust the relative path
  if you place `wrangler.toml` elsewhere)
- `compatibility_flags = ["nodejs_compat"]` — required, not
  optional: the composition root imports the pg driver factory on
  every runtime, and pg needs the Node.js compatibility layer to
  load at all
- `[[hyperdrive]]` binding named `HYPERDRIVE` with your
  configuration id
- `[triggers] crons = ["* * * * *"]` — periodic jobs arrive as
  scheduled invocations; the handler waits for the jobs its cycle
  starts, and single-fire rests on the `river_job` unique index
- `[vars]`: `XPREM_VERSION` (the release tag being deployed,
  updated on every deploy), `BASE_URL`, `STORAGE_MODE`, and
  `USE_DASHBOARD=true` if you want the dashboard

Register secrets with `wrangler secret put`, in this order
(database first, so a partial setup never boots against the wrong
mode):

```sh
wrangler secret put DB_URL
wrangler secret put JWT_SECRET
wrangler secret put AWS_ACCESS_KEY_ID
wrangler secret put AWS_SECRET_ACCESS_KEY
# plus, when used: DB_KEYS_MASTER_KEY_B64 (DB-sealed signing keys)
```

Never put secrets in `wrangler.toml` or `[vars]`.

Cache is in-memory only on this runtime: leave `CACHE_MODE` unset
or local. `CACHE_MODE=redis` refuses at composition init and
readiness never flips; it does not silently fall back.

## 4. Build the dashboard embedding and deploy

The entry point statically imports the generated dashboard
embedding, so build it before bundling; skipping this fails the
bundle closed instead of deploying a dashboard-less Worker.

```sh
npm run build:dashboard
wrangler deploy
```

The Worker bundle carries the dashboard (~0.63 MB gzipped at the
2027-01-02 build), and `/dashboard` serves from the bundle exactly
as on Node.

## 5. Verify

```sh
curl -i https://updates.example.com/hc
curl -i https://updates.example.com/ready
```

Then open `/dashboard`, sign in, and publish a first update with
`npx eoas publish --branch production` as in
[README.md](README.md#5-verify). Also confirm the cron trigger is
firing (Workers dashboard → your Worker → Triggers) so periodic
jobs execute.

Keep `PROMETHEUS_ENABLED` unset on edge unless `/metrics` is
perimeter-restricted.
