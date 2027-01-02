# Node / Bun self-host deployment notes

Per-runtime notes: `platform/README.md`.
Entry points: `cmd/api/main.ts` (Node), `cmd/api/bun.ts` (Bun).
A bare checkout must build and embed the dashboard first
(`npm run build:dashboard` at the repo root): the composition root
statically imports the generated embedding and boot fails closed
without it. The Docker image does this in its dashboard stage.
The repo-root `Dockerfile` builds the TypeScript server image;
release CI stamps it with the git tag (`VERSION` build arg ->
`XPREM_VERSION` env, verified by `.github/workflows/docker.yml`).

Shape:

- Long-lived process behind a TLS-terminating reverse proxy.
  `BIND_TO_ADDRESS` / `PORT` for the listener; `BASE_URL` is the
  public origin (path included when `SERVE_FROM_SUB_PATH` is on).
- Direct Postgres connection + pool (`DB_URL`); migrations run once
  from CI/Node as the single release job before first traffic
  (D-5), never from every replica at boot.
- Redis (`CACHE_MODE=redis`) when more than one replica serves
  auth surfaces, so rate-limit counters are shared. Unsupported
  Redis on a runtime refuses startup (D-18) rather than degrading
  silently.
- Version stamp: the Docker image carries `XPREM_VERSION` from the
  release tag; a bare Node/Bun process must set it in the
  environment or `.env` (`XPREM_VERSION=vX.Y.Z`, updated on every
  deploy, identical on every replica). Absent or blank keeps the
  `development` default: cache keys embed the version, so an
  unstamped deployment never rotates its cache namespace, local
  cache `clear()` stays enabled, and MCP server info reports
  `development` (`platform/README.md`, version stamp).
- Secrets via environment or secret manager: `JWT_SECRET`
  (required, boot refuses without it), storage credentials,
  `DB_KEYS_MASTER_KEY_B64` or the AWS secret id when DB-sealed key
  storage is used (exactly one).
- Proxy trust: set `TRUST_PROXY_HEADERS=true` and
  `TRUST_PROXY_DEPTH` to the real proxy chain length only when the
  proxy overwrites `X-Forwarded-For`; otherwise client IPs in rate
  limits and logs are spoofable.
- Probes: `/hc` liveness, `/ready` readiness (503 +
  `Retry-After: 15` during boot/migration phase). `/metrics` only
  with `PROMETHEUS_ENABLED=true` and only on a scraper-restricted
  route.
- Local object storage and key files are available on this runtime
  class only; edge runtimes route through object storage
  (`docs/porting/compatibility.md`).
