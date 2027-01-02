# Deploy on Node.js / Bun, Docker, and Helm

Entry points: `cmd/api/main.ts` (Node), `cmd/api/bun.ts` (Bun).
Notes: [`platform/node/README-deploy.md`](../../platform/node/README-deploy.md),
[`platform/README.md`](../../platform/README.md).

This is the reference deployment shape: one long-lived process
behind a TLS-terminating reverse proxy, direct Postgres
connection with a pool, migrations applied at boot, periodic jobs
in-process, and local filesystem storage available. Docker and
Helm package the Node entry point.

Start with the shared steps in [README.md](README.md): generate
the configuration with `npx eoas server:init` and validate it with
`npx eoas server:validate`.

## Option A: Docker

> No public release has been published yet, so there is no
> published image to pull today. Build the image from this
> repository; once releases are published, the image is
> `ghcr.io/<owner>/xprem-ts` at the release tag (see
> [`docs/porting/version-compatibility.md`](../porting/version-compatibility.md)).

1. Generate and validate the environment:

   ```sh
   npx eoas@3.2.10 server:init      # writes .env.xprem
   npx eoas@3.2.10 server:validate
   ```

   Add `USE_DASHBOARD=true` (and `SINGLE_TENANT_DASHBOARD=true`
   if applicable) to `.env.xprem` manually; the wizard does not
   emit the port-only variable.

2. Build the image. The dashboard build and embedding run inside
   the image build, and the release tag is stamped as
   `XPREM_VERSION` through the `VERSION` build arg:

   ```sh
   docker build --build-arg VERSION=vX.Y.Z -t xprem-ts:vX.Y.Z .
   ```

3. Run it with the generated environment. The server listens on
   port 3000 (`PORT` / `BIND_TO_ADDRESS` to change), runs as
   uid/gid 100:101, and pre-creates `/app/updates` and
   `/app/sourcemaps` for the local-storage defaults:

   ```sh
   docker run --env-file .env.xprem -p 3000:3000 xprem-ts:vX.Y.Z
   ```

   With `STORAGE_MODE=local`, mount a volume over `/app/updates`
   (owned by 100:101) so published updates survive the container,
   and keep `replicaCount` at 1. With object storage
   (`s3`/`gcs`/`azure`) replicas are stateless.

4. Put a TLS-terminating reverse proxy in front and set
   `BASE_URL` to the public origin. Only set
   `TRUST_PROXY_HEADERS=true` (and `TRUST_PROXY_DEPTH` to the real
   proxy chain length) when the proxy overwrites
   `X-Forwarded-For`; otherwise client IPs in rate limits and
   logs are spoofable.

Migrations run at boot: start one instance, wait for `/ready`,
then scale out. Concurrent migrators can deadlock, so never
start several fresh replicas against an unmigrated database at
once.

## Option B: Helm

The chart lives in [`helm/`](../../helm/). Once releases are
published it is also an OCI chart at
`oci://ghcr.io/<owner>/charts/xprem-ts`; chart version, image
tag, and the runtime version stamp share the release version.

1. Generate the Helm overlay with the wizard (it writes
   `xprem-helm/values.yaml` + `xprem-helm/secrets.yaml`), then
   validate the pair:

   ```sh
   npx eoas@3.2.10 server:init
   npx eoas@3.2.10 server:validate
   ```

2. Review `helm/values.yaml` for the toggles that matter:
   `storageMode`, `keysStorageType`, `cacheMode` (`redis` when
   more than one replica serves auth surfaces, so rate-limit
   counters are shared), `useDashboard`, and
   `trustProxyHeaders`/`trustProxyDepth` for your ingress.
   `secretEnv` carries the environment map the chart turns into
   the `secretName` Secret; leave it empty to manage that Secret
   out of band. Changing a value re-rolls the pods through the
   checksum annotation.

3. Install or upgrade with both files:

   ```sh
   helm install xprem-ts ./helm -f xprem-helm/values.yaml -f xprem-helm/secrets.yaml
   # later:
   helm upgrade xprem-ts ./helm -f xprem-helm/values.yaml -f xprem-helm/secrets.yaml
   ```

   Probes key off the boot contract: `/hc` answers 200 from bind
   and `/ready` flips to 200 once composition (including
   migrations) completes. As with Docker, let one replica become
   ready against a fresh database before scaling out, and keep
   one replica while `storageMode` is `local`.

## Option C: bare Node.js or Bun process

For a source checkout without Docker:

```sh
npm ci
npm run build:dashboard   # embedding the entry point imports; boot fails closed without it
node cmd/api/main.ts      # Node 24
# or: bun cmd/api/bun.ts
```

Configuration comes from the process environment or a `.env`
file. Set at minimum `DB_URL`, `JWT_SECRET`, `BASE_URL`, and
`STORAGE_MODE` with its bucket variables, plus
`XPREM_VERSION=vX.Y.Z` (updated on every deploy, identical on
every replica; absent keeps the `development` default and its
cache-namespace consequences). Secrets belong in the environment
or a secret manager: `JWT_SECRET` is required and boot refuses
without it; DB-sealed key storage needs exactly one of
`DB_KEYS_MASTER_KEY_B64` or the AWS secret id.

Redis (`CACHE_MODE=redis`, `REDIS_HOST`/`REDIS_PORT` and
credentials, Sentinel where configured) is supported on this
runtime class; an unsupported Redis configuration refuses startup
rather than degrading silently.

## Verify

```sh
curl -i https://updates.example.com/hc
curl -i https://updates.example.com/ready
```

Then open `/dashboard`, sign in, and publish a first update with
`npx eoas publish --branch production` as in
[README.md](README.md#5-verify). `/metrics` is registered only
with `PROMETHEUS_ENABLED=true`; keep it on a scraper-restricted
route.
