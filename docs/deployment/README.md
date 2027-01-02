# Deployment guides

Step-by-step deployment for every runtime this port ships. Each
guide follows the same shape as the upstream documentation:
generate the configuration, validate it, deploy, then verify.

| Runtime | Guide | Entry point |
|---|---|---|
| Node.js / Bun, Docker, Helm | [node-bun-docker-helm.md](node-bun-docker-helm.md) | `cmd/api/main.ts`, `cmd/api/bun.ts` |
| Cloudflare Workers | [cloudflare-workers.md](cloudflare-workers.md) | `cmd/api/workers.ts` |
| Vercel | [vercel.md](vercel.md) | `cmd/api/vercel.ts` |
| Supabase Edge Functions | [supabase-edge-functions.md](supabase-edge-functions.md) | `cmd/api/supabase-edge.ts` |

Per-runtime wiring notes and constraints live in
[`platform/README.md`](../../platform/README.md); these guides are
the operator procedure on top of them.

> **Verification status.** The edge entry points boot in
> emulator/conformance CI and were exercised locally (Workers
> emulator, Vercel handler shim, plain Deno), but none of them has
> been verified on real hosting yet, and no public release has
> been published. Treat the edge guides as the intended procedure,
> not as a hosted conformance claim. The remaining gates are
> recorded in [`docs/porting/`](../porting/).

## Shared prerequisites

Every runtime serves the same configuration, protocol surface, and
Postgres schema. Before choosing a runtime you need:

1. **Postgres.** One database, reachable from the runtime. Schema
   and migrations are unchanged from the upstream Go server, so the
   same database also serves a Go build during mixed operation.
   Connection shape differs per runtime (direct pool, Hyperdrive,
   transaction-mode pooler, Supavisor); see
   [`platform/postgres/README-deploy.md`](../../platform/postgres/README-deploy.md).
2. **Object storage** for update bundles and assets:
   `STORAGE_MODE` is one of `local`, `s3`, `gcs`, `azure`.
   `local` (filesystem) is available on Node.js/Bun only; edge
   runtimes refuse it and need an S3-compatible, GCS, or Azure
   store. S3-compatible stores (including Cloudflare R2, MinIO, and
   DigitalOcean Spaces) use `STORAGE_MODE=s3` with
   `S3_BUCKET_NAME`, `AWS_REGION`, and `AWS_BASE_ENDPOINT` when the
   endpoint is not AWS.
3. **A public origin** for `BASE_URL` (for example
   `https://updates.example.com`). Apps point `updates.url` at it,
   and the dashboard derives its base path from it.
4. **`JWT_SECRET`.** Required on every runtime; boot refuses
   without it. Generate a long random value and keep it in the
   platform's secret store, never in a committed file.

## 1. Generate the configuration

Use the upstream CLI wizard at the version matching the tracked
upstream release (see
[`docs/porting/version-compatibility.md`](../porting/version-compatibility.md)):

```sh
npx eoas@3.2.10 server:init
```

It asks about your database, storage, and delivery setup and
writes a pre-filled configuration: `.env.xprem` for Docker or a
bare process, or `xprem-helm/` (`values.yaml` + `secrets.yaml`)
for Helm. The same environment variables drive the edge entry
points; only the place you register them changes per platform
(each guide lists the order).

Two port-specific additions the wizard does not emit:

- `USE_DASHBOARD=true` if you want the dashboard served at
  `/dashboard`. The dashboard assets are embedded into every
  entry point at build time, so this works identically on all
  runtimes.
- `SINGLE_TENANT_DASHBOARD=true` only if you use single-tenant
  dashboard mode. Add it to the generated environment manually.

Also set `XPREM_VERSION` to the server release tag being deployed
(`vX.Y.Z`) on every deploy, identically on every replica. The
Docker image carries it from the release tag; other runtimes read
it from their environment/bindings (each guide says where).
Absent or blank keeps the `development` default, which never
rotates cache-key namespaces; see the version-stamp section of
[`platform/README.md`](../../platform/README.md).

## 2. Validate the configuration

```sh
npx eoas@3.2.10 server:validate
```

This checks a `.env` file or a Helm values/secrets pair for
missing or inconsistent variables before anything is deployed.

## 3. Apply database migrations

Migration execution is a single release job, never per-replica or
per-edge-instance: concurrent migrators can deadlock, so exactly
one process applies them.

- **Node.js/Bun** (including the Docker image and Helm): the
  server applies schema and River migrations at boot. Deploy one
  instance first, wait for `/ready`, then scale out.
- **Workers, Vercel, Supabase Edge**: the entry point assumes
  migrations are already applied and logs that assumption at boot.
  Run the Node entry point once against the same database as the
  release job before first traffic (and on every upgrade):

  ```sh
  npm run build:dashboard   # embedding the entry point imports
  DB_URL=postgres://... JWT_SECRET=... BASE_URL=https://updates.example.com \
    node cmd/api/main.ts
  # wait for /ready to answer 200, then stop the process
  ```

## 4. Deploy

Follow the per-runtime guide. One step is common to every
source deployment: build and embed the dashboard before bundling
or booting, because the composition root statically imports the
generated embedding and fails closed without it:

```sh
npm run build:dashboard
```

The Docker image and the Helm chart's image already contain the
embedding; this step is for deploying from a source checkout
(edge runtimes, bare Node.js/Bun).

## 5. Verify

After any deployment, check in this order:

```sh
curl -i https://updates.example.com/hc      # liveness: 200 from bind
curl -i https://updates.example.com/ready   # readiness: 200 once composed
```

`/ready` answers 503 with `Retry-After: 15` during boot and
migration phases. Then:

1. Open `https://updates.example.com/dashboard` (with
   `USE_DASHBOARD=true`) and sign in.
2. Create an app and an API token in the dashboard, configure an
   Expo project (`npx eoas init`), and publish a first update:

   ```sh
   export EOO_TOKEN=<dashboard API token>
   npx eoas@3.2.10 publish --branch production
   ```

3. Confirm the update is offered to a build whose `updates.url`
   points at `BASE_URL` and whose channel maps to that branch.

## Runtime differences that affect operations

| Concern | Node/Bun | Workers | Vercel | Supabase Edge |
|---|---|---|---|---|
| Migrations | at boot | release job | release job | release job |
| Periodic jobs | in-process | cron trigger, every minute | platform cron, every minute | **not wired**: jobs enqueue, do not execute |
| Cache | in-memory or Redis | in-memory only (`CACHE_MODE=redis` refuses) | in-memory or Redis (no Sentinel) | in-memory only |
| Local storage / key files | yes | no | no | no |
| Dashboard | embedded | embedded | embedded | embedded |

Details and rationale: [`platform/README.md`](../../platform/README.md)
and [`docs/porting/compatibility.md`](../porting/compatibility.md).
