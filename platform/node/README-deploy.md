# Node / Bun self-host deployment notes

Procedure and gate criteria: `docs/porting/stage6-hosting.md`.
Entry points: `cmd/api/main.ts` (Node), `cmd/api/bun.ts` (Bun).
The repo-root `Dockerfile` still builds the Go binary; the TS image
is a separate artifact gated on the composition root and eoas E2E
(`docs/porting/stage6.md`, deployment artifacts).

Shape:

- Long-lived process behind a TLS-terminating reverse proxy.
  `BIND_TO_ADDRESS` / `PORT` for the listener; `BASE_URL` is the
  public origin (path included when `SERVE_FROM_SUB_PATH` is on).
- Direct Postgres connection + pool (`DB_URL`); migrations run once
  from CI/Node as the single release job before first traffic
  (D-5), never from every replica at boot.
- Redis (`CACHE_MODE=redis`) when more than one replica serves
  auth surfaces, so rate-limit counters are shared
  (`docs/porting/stage6-security-review.md` F-4). Unsupported
  Redis on a runtime refuses startup (D-18) rather than degrading
  silently.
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
  route (F-3).
- Local object storage and key files are available on this runtime
  class only; edge runtimes route through object storage
  (`docs/porting/compatibility.md`).
