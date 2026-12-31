# Stage-4 vertical slice: definition and evidence level

Written 2026-12-31, branch `stage4/interface-freeze`, shard C
(entry points and real-path promotion). This document states what
the slice is, what is actually proven, and what remains a gate. It
does not upgrade local or pilot evidence into a release claim.

## The slice, defined

The stage-4 vertical slice is the boot/probe path running through
real paths, with the two frozen cross-cutting contracts in their
real homes:

```
entry point (cmd/api/*.ts, one per runtime)
  -> environment load (Go capture order, PORT / BIND_TO_ADDRESS)
  -> composition root placeholder (migrations + dependencies + router)
  -> boot handler: /hc 200, everything else 503 + Retry-After: 15
  -> atomic swap to the real router when initialization completes
       (/ready 200 from then on, internal/router/routes_infra.go)

internal/types/errors.ts   PortError, errorsIs/errorsAs, joinErrors,
                           sentinel rule (PORTING.md section 5, D-1)
internal/types/clock.ts    Clock contract: nowWallNs(): bigint,
                           nowMonotonicNs(): bigint, paired now()
                           snapshot, FakeClock (section 8)
platform/README.md         runtime isolation structure and wiring
                           table; driver decision itself is D-4,
                           owned by the shard A document
```

That is the whole slice. It contains no manifest, publishing,
signing, database, or dashboard behavior in real code. The pilot
proved those compositions in throwaway code (below); stage 5
re-proves them by translating the real packages into this skeleton
in dependency order.

## What the pilot integration tests proved (stage 3)

From `docs/porting/stage3.md`, integration 1–3 in
`scripts/porting/pilot/integration.test.ts`, all local:

1. **Manifest composition** (Node + Bun): manifest handler +
   bucketing + updates + crypto compose — signed multipart manifest
   byte-equal to the pre-signed fixed body, served from the signature
   cache without re-signing; rollout boundary split; branch-surfing
   stamp signed as a distinct body; signed no-update and rollback
   directives.
2. **Sealed key store + rotation** (Node + Bun): main-key vs
   additional-key AAD shapes refuse cross-context opens; a rotation
   key added after publish signs at request time and verifies only
   under the new key; unknown/retired key and corrupt sealed blob
   fail closed with no unsigned body.
3. **Repository SQL on real Postgres** (Node + Bun, local PG 16):
   channel and rollout repository SQL against a schema built from 6
   upstream migration files — unique-violation translation, surfing
   reads, NULL bind for malformed app id, transaction rollback and
   promote atomicity, monotonic rollout guard.

Limits stated in stage 3 and still true: integrations 1–2 ran on
glue standing in for untranslated `internal/services` and
`internal/keyStore`; integration 3's driver was a psql-session stub,
so it proves SQL/schema/transaction behavior on the Go schema, not a
real driver's type mapping (D-4), pooler behavior, or the full
52-unit migration chain. The live judge's 32 cases pass in CI
against the Go oracle; that is judge evidence, not slice evidence.

## What this shard adds, and its evidence

- `internal/types/errors.ts` promotes the pilot error shape to the
  real path with the section 5 sentinel rule stated in the header:
  exported singleton, `code` = Go sentinel name verbatim, identity
  checks through `errorsIs`/`errorsAs` over the `causes` tree,
  ad-hoc errors at the default code `"Error"`. One definition in the
  tree from here on; pilot shard-local copies are throwaway and must
  not merge.
- `internal/types/clock.ts` freezes the section 8 clock contract:
  bigint nanosecond wall and monotonic readings, one paired `now()`
  snapshot from a single underlying sample
  (`performance.timeOrigin` + one `performance.now()` read), and a
  `FakeClock` whose `advance` moves both readings and whose
  `setWallNs` moves the wall alone for clock-step tests.
- Entry points for Node, Bun, Workers, Vercel, and Supabase Edge
  share one boot/probe state machine (`cmd/api/boot.ts`). The Node
  entry loads env with the Go capture order (pre-dotenv snapshot
  retained for the config port, `.env` never overrides real env),
  binds before initialization completes, and swaps handlers
  atomically — the `atomic.Pointer` equivalent. The other entries
  are thin platform wiring with no domain logic.
- Graceful shutdown is wired to signals on the Node/Bun entries
  (D-8 decided, `stage4-freeze.md` section 7; integrated
  2026-12-31). Go has no signal handling at the pin; SIGTERM kills
  without drain, so drain is a recorded intentional difference
  (`MAPPING.tsv` divergence on `cmd/api/main.go`, compatibility
  table). First SIGTERM/SIGINT flips `/ready` to the boot 503 shape,
  stops accepting, drains in-flight handlers up to the fixed
  25-second deadline, aborts what remains, runs composition-root
  cleanup inside the same deadline, and exits 0; a second signal
  exits immediately; no new env keys. Edge entries invent no signal
  handling.
- The composition root is a placeholder that never resolves, so
  every entry point stays in the Go boot state instead of claiming
  readiness with no migrations run and no router wired. `/ready`
  answering 503 today is the correct boot semantics, not a bug; it
  becomes 200 only when stage 5 wires the real initialization
  sequence and the swap fires.

Verified locally on 2026-12-31 (Node v24.22.1, type stripping, no
build step): the Node entry process answers `GET /hc` 200 and
`GET /ready` 503 with `Retry-After: 15` and the Go boot body; the
Workers/Vercel/Supabase Edge/Bun handlers each answer `/hc` 200
when imported and invoked; sentinel identity and tree traversal,
typed-error `errorsAs`, `joinErrors`, fake-clock advance/step, and
the boot-to-ready swap under an injected initialization all pass a
local check script. These are skeleton checks, not conformance:
nothing here ran on a hosted runtime or a device.

Ledger note: `cmd/api/main.go` moves to status `stub` in
`MAPPING.tsv` (skeleton, `TODO(port)` present, so `ported` is
forbidden by section 12). The new TS-only files in this shard
(`internal/types/errors.ts`, `internal/types/clock.ts`,
`cmd/api/boot.ts`, the four non-Node entries, `platform/README.md`)
were registered in the inventory generator's TS-only list at
stage-4 integration (2026-12-31), together with `internal/gostd/`,
so their `MAPPING.tsv` rows survive regeneration.

## Gates that remain open

Nothing in this shard closes any of these:

- **Unmodified eoas E2E.** The publishing API (requestUploadUrl,
  markUpdateAsUploaded, rollback, republish, uploadLocalFile,
  runtimeVersions, publish-groups) has never run against TS code
  through the real eoas CLI. Pilot evidence is handler-level only.
- **Real devices.** No iOS or Android device has applied an update
  from a TS deployment, edge or otherwise; download interruption on
  device is untested.
- **Hosted runtimes.** Workers, Vercel, and Supabase Edge entries
  are skeletons verified by local import only. Signed
  manifest/directive on hosted edge, Postgres through
  Hyperdrive/Supavisor, dashboard/MCP auth on a real domain, and
  staged-upload kill/retry against a real store are all unrun.
  Readiness without a long-lived boot phase (function deployments)
  is part of this gate, not an assumption the skeleton makes.
- **Cross-implementation data paths.** Go-sealed key blob opened by
  TS and vice versa, Go-writes to TS-reads on a shared database,
  job enqueue through the real queue path, integration 3 repeated
  through a transaction pooler, and the full 52-unit migration chain
  under the goose runner.
- **Decision items the slice touches:** D-4 driver, D-5
  session-lock replacement, D-6 router implementation, D-8
  graceful shutdown, D-9 bounded-memory hashing on edge, and D-10
  queue replacement are decided in `stage4-freeze.md`; their
  verification gates (real poolers, routing differential,
  kill-during-request divergence cases, edge CPU/memory, mixed
  Go/TS queue) remain open at stages 5–6. D-17 fail-closed fixtures
  (restricted API key and protected branch rows written by the Go
  side) are still unproven.
- **Unwired startup behavior:** config validation, metrics init,
  bucket migrations, logging/recovery middleware, and the router
  itself. The Node adapter's 500-on-throw is a socket safety net,
  not the Go recovery boundary; that ports with the middleware.

## Stage-5 order: driving the slice through real code

Fan-out translates packages in dependency order (graph from
`docs/porting/inventory.json`), so each batch lands against real
dependencies instead of new stubs, and the composition root fills in
behind the boot handler without changing probe semantics:

1. **Leaves:** `internal/types` (rest), `internal/helpers`,
   `internal/version`, `internal/validation`, `internal/rollout`,
   `internal/crypto`, `internal/compression`, `internal/secretcache`.
   Errors and clock are already in place for these to import.
2. **Config:** `config` (depends on helpers), consuming the entry
   point's pre-dotenv snapshot through explicit init; config
   validation wires into the Node/Bun startup path here.
3. **State and storage seams:** `internal/cache`,
   `internal/providers/*`, `internal/objectstore`,
   `internal/keyStore`, `internal/bucket`, `internal/update`,
   `internal/branch`. Platform implementations land in
   `platform/<runtime>/` behind these interfaces as each seam is
   translated; the driver slot fills per the D-4 decision.
4. **Database:** `internal/database` and the generated `pgdb`
   layer, then `internal/repository` and `internal/jobs`.
   Integration 3 is repeated here against the real driver, then
   through a pooler.
5. **Services:** `internal/services`, `internal/assets`,
   `internal/cdn`, `internal/expoimport`, replacing the pilot glue
   that integrations 1–2 stood on; cross-verify (Go-sealed/TS-sealed)
   runs at this point.
6. **HTTP surface:** `internal/handlers`, `internal/middleware`,
   `internal/oauth`, `internal/mcptools`, `internal/metrics`,
   `internal/ratelimit`, `internal/auditlog`.
7. **Router and boot completion:** `internal/router`,
   `internal/bucketmigration(s)`, then the composition root in each
   entry point swaps in the real router after migrations, and
   `/ready` starts answering 200 for real. The unmodified-eoas E2E
   gate runs against this state, followed by hosted deployment and
   real-device gates.

Each step keeps the judge as the gate (PORTING.md section 13):
compilation and probe answers are not parity evidence.
