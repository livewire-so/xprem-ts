# Conformance harnesses (stage 6)

Black-box conformance for the TypeScript port: every harness spawns a
public entry point or attaches to a base URL and judges wire
behaviour plus cross-server observable state. Nothing imports the
composition root, so the harnesses survive `cmd/api` wiring changes.
Exit codes everywhere: `0` pass, `1` failures, `2` NOT RUN (missing
configuration; never a pass).

CI: `.github/workflows/conformance.yml`. The composition root is
wired (G-22): `--expect boot` boots Node/Bun stateless to `/ready`
200 and holds the edge entries in the never-ready boot shape (no
platform bindings locally). The seeded gates additionally need
Postgres + the seed tool. Every harness that boots an entry point
needs the embedded dashboard generated first
(`npm run build:dashboard`); CI does this before the boot and
seeded jobs.

## The harnesses

| File | Gate | Needs |
|---|---|---|
| `suite.mjs` | Runtime-neutral black-box suite: boot probe shape, or ready probes + frozen judge black-box sequence (`--blackbox`, absolute protocol/invariant assertions on one target) + publish → manifest → rollback → republish flow (`--flow`) | a base URL |
| `runtime.mjs` | Boots one entry under its runtime/emulator and runs the suite: Node, Bun, Workers (`wrangler dev --local`, pinned), Vercel (handler shim; `--vercel-mode dev` for the real CLI), Deno (`Deno.serve` entry). `--expect boot`: Node/Bun stateless to `/ready` 200, edge entries hold the boot shape. `--expect ready` seeds an owned DB for Node/Bun | seeded mode: `CONFORMANCE_PG_ADMIN_URL`, `CONFORMANCE_SEED_BIN` |
| `eoas-e2e.mjs` | upstream npm `eoas` at the tracked release, unmodified (doctor + rollback + wrong-token negative) against the TS server | same seeded env, or `--base` |
| `eoas-publish.mjs` | eoas publish + republish unmodified with a real Expo export fixture (ios+android publish, no-change republish, v2 publish, rollback, interactive republish under a pty via `pty-drive.py`, wrong-token negative) | seeded env + eoas built; installs the fixture (~860 packages) unless `EOAS_FIXTURE_NODE_MODULES` reuses one |
| `mixed-race.mjs` | Go + TS concurrent publish/rollback/republish/auth races on one DB/bucket; invariant assertions (no torn state) plus 5xx reporting | seeded env + `CONFORMANCE_GO_BIN` |
| `shadow.mjs` | Go primary / TS shadow read diff on one DB/bucket: manifest variants (signed/unsigned/directive/unknown channel+runtime), branch_lists, asset bytes, CLI read models; cache convergence lag after a primary write. `--shared-redis` (A-16): both legs `CACHE_MODE=redis` on one Redis with distinct `CACHE_KEY_PREFIX` namespaces, populated/disjoint keyspace assertions, convergence-lag measurement (separate namespaces break cross-leg invalidation; diff asserted after convergence) | seeded env + `CONFORMANCE_GO_BIN`; `--shared-redis` also `CONFORMANCE_REDIS_ADDR` |
| `load-sanity.mjs` | Local 20/50 RPS open-loop manifest/asset load + publish throughput, TS vs Go baseline on the same stack | seeded env + `CONFORMANCE_GO_BIN` |
| `recovery.mjs` | Local recovery rehearsal: database template-copy backup + bucket copy, disaster (drop/delete), restore, manifest/asset/publish verification, bucket outage, timed emergency rollback + republish, cache loss. `--pg-dump` (A-17): real `pg_dump -Fc` artifact + `pg_restore --exit-on-error` into a freshly created empty database instead of the template copy | `CONFORMANCE_PG_ADMIN_URL` + `CONFORMANCE_SEED_BIN`; `--pg-dump` also pg_dump/pg_restore client tools |
| `d17-restrictions.mjs` | F-1/D-17 differential (A-9): Go-shaped restriction rows (`api_keys.allowed_ips` CIDR[], `api_key_branch_rules` pattern/actions) seeded into a real database; unrestricted key allowed, restricted keys refused 403 for read + publish, empty `allowed_ips` and row removal allowed again, device manifest unaffected | seeded env (no Go binary needed) |
| `d17-limits.mjs` | Community-mode dashboard limits asserted on TS in DB + stateless mode, with the Go oracle's answers printed as a divergence table | seeded env + `CONFORMANCE_GO_BIN` |
| `mixed.mjs` | Go + TS on one Postgres DB/bucket: Go publish → TS joins, reads, publishes, rolls back → TS stops, Go returns with **no restore** and reads/republishes TS-written data | seeded env + `CONFORMANCE_GO_BIN` (prebuilt oracle) |
| `periodic.ts` | Periodic single-fire (D-10): two TS processes, same periodic job, real Postgres unique index, two buckets, exactly one execution each | `CONFORMANCE_PG_ADMIN_URL` |
| `redis.ts` | Real-Redis conformance of the RESP client + `RedisCache` (D-18): handshake, TTL, cross-client tryLock, sadd/scard, incr script, edge semantics | `CONFORMANCE_REDIS_ADDR` |
| `streaming.ts` / `streaming-worker.ts` / `streaming-workers.mjs` | Edge streaming proof (D-9/G-13): `hashCheckedReader` + `checkObjectHash` bounded-memory (in-flight accounting + RSS where exposed), incremental Sha256/Md5, in Node/Bun and inside workerd | nothing (wrangler via pinned npx) |
| `lib.mjs` | Shared seed/server/publish plumbing. Seed identity and test keys mirror `scripts/judge/live.mjs`; databases are created exclusively and dropped only with the ownership token | — |
| `vercel-shim.mjs` | Serves `cmd/api/vercel.ts`'s handler over `node:http`. **Not** the Vercel platform (see below) | — |

## Fidelity limits, stated plainly

- **Vercel**: `vercel dev` refuses to start without account
  credentials (verified 2027-01-01, `vercel@69.12.0`: "No existing
  credentials found"). CI gates on the handler shim; real-platform
  conformance needs a Vercel account/token and is a hosted gate.
- **Edge ready mode** (Workers/Vercel/Deno against a seeded DB) is
  NOT RUN until the composition roots take platform bindings
  (Hyperdrive/pooler/object-store). Boot mode is the local gate.
- **Deno entry** does not read `PORT`; `Deno.serve` binds 8000. The
  adapter uses that port.
- **Mixed cache**: both servers run `CACHE_MODE=local`; cross-process
  manifest-cache invalidation is not asserted (phase C restarts Go).
  A mixed deployment needing it runs shared Redis (`redis.ts` proves
  that client); DB/bucket interop is what `mixed.mjs` proves.
- **eoas publish/republish** are driven by `eoas-publish.mjs` with a
  real Expo export fixture; republish runs under a pty
  (`pty-drive.py`) because the CLI refuses to prompt without a TTY.
  The fixture install is heavy (~860 packages, ~320MB), so the
  harness is not in the default CI seeded job yet.
- **D-17 differential**: the Go oracle is the full upstream build
  (ee included), so `d17-limits.mjs` asserts the section-7 contract
  on TS and records Go answers as divergence; it cannot prove
  parity with a Go community build, which does not exist as a
  toggle in the MIT config surface.
- **Load numbers** from `load-sanity.mjs` are loopback, single-host,
  local-bucket figures with the generator sharing the CPU: a
  regression sanity check and TS/Go ratio, not hosted capacity.
- **Periodic in mixed operation** is owned by one side only (D-10);
  `mixed.mjs` does not judge it. `periodic.ts` proves TS↔TS.
- Harness self-validation knobs substitute the Go oracle for the TS
  side (judge Go-vs-Go precedent): `CONFORMANCE_MIXED_TS_KIND=go`
  (`mixed.mjs`), `CONFORMANCE_READY_KIND=go` (`runtime.mjs --expect
  ready`), `eoas-e2e.mjs --runtime go`. Each labels its output
  SELF-TEST and a pass is harness evidence only, never TS or
  mixed-operation evidence. The knobs are local-only: with `CI`
  set the harness refuses (exit 2) rather than letting a
  Go-substituted run stand as a green CI check, and an unknown
  kind value is refused the same way instead of silently falling
  back to node.

## Hosted gates still needing accounts/credentials

Not attempted here, by design. Each needs an explicit account action:

- Cloudflare Workers real deploy + Hyperdrive (account, Workers
  Paid/Hyperdrive config, Postgres reachable from Cloudflare,
  query-cache disabled proof, prepared-statement behaviour).
- Vercel real deploy (account/token, project link, transaction-mode
  pooler URL, cron invocation).
- Supabase Edge real deploy (project, Supavisor pooler URL,
  deno-postgres timestamptz fidelity under the real pooler).
- Real Redis Sentinel/TLS (the harness covers standalone; Sentinel
  failover and TLS CA replacement need a provisioned topology).
- Real object storage (S3/GCS/Azure/R2) conformance and a real
  expo-updates device/client against each hosted runtime.

## Local runs

```sh
node scripts/conformance/runtime.mjs --runtime node --expect boot
node scripts/conformance/runtime.mjs --runtime bun --expect boot
node scripts/conformance/runtime.mjs --runtime workers --expect boot
node scripts/conformance/runtime.mjs --runtime vercel --expect boot
node scripts/conformance/runtime.mjs --runtime deno --expect boot
node scripts/conformance/streaming.ts --mib 64
node scripts/conformance/streaming-workers.mjs --mib 4
CONFORMANCE_REDIS_ADDR=127.0.0.1:6379 node scripts/conformance/redis.ts
CONFORMANCE_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable \
  node scripts/conformance/periodic.ts
# Seeded gates additionally need the seed tool and Go oracle built:
#   go build -o /tmp/seed ./scripts/judge/seed   (own fixture code)
#   CONFORMANCE_SEED_BIN=/tmp/seed CONFORMANCE_GO_BIN=/path/to/oracle-api
```
