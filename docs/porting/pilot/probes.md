# Stage-3 portability probes: local evidence and remaining gates

Run 2026-12-31 on branch `stage3/probes` (base `70b6e45`), local
machine only: Node v24.22.1, Bun 1.4.4, PostgreSQL 16.16,
PgBouncer 1.22.0. No hosted runtime, no real device, no Go toolchain
was available in this environment. Per the selection document
(`docs/porting/stage3-pilot-selection.md`), a local/emulator result is
a **development gate, not a release gate**: every probe whose full
definition includes a hosted runtime or a real device is recorded
**blocked**, with the local sub-result stated separately. Nothing
below is a pass for a runtime that was not run.

Summary: **no structural blocker found.** All five probes are blocked
only on environments/decisions named per probe; the local evidence
supports the port structure in each case.

| # | Probe | Verdict | Local sub-result |
|---|---|---|---|
| 1 | Signed manifest on every runtime + real device | blocked | pass (Node, Bun) |
| 2 | Postgres transaction/lock through poolers | blocked | pass (local PgBouncer) |
| 3 | Large upload/download interruption + retry | blocked | pass (streaming/hash spikes) |
| 4 | Stateless / bsdiff / history-import structure | blocked | pass (JS diff golden-exact; codec undecided) |
| 5 | Dashboard/MCP auth on a real domain | blocked | analysis only |

## 1. Signed manifest runtime — blocked (local pass)

Evidence (all exit 0, 2026-12-31):

- `node scripts/porting/spike-signing.mjs` and the same under `bun`:
  10/10 checks each. WebCrypto pkcs8 sign is byte-identical to
  `node:crypto` PKCS#1 v1.5 sign (deterministic); WebCrypto rejects
  raw PKCS#1 DER for both key halves on both runtimes; the
  dependency-free DER wrap (PKCS#1 → PKCS#8/SPKI) makes stored
  upstream keys sign identically. Timing (n=50): Node WebCrypto sign
  0.61 ms/op, wrap+import 0.81 ms/op; Bun 1.43 / 0.30 ms/op.
- `node|bun scripts/porting/pilot/probe-signed-multipart.mjs`
  (new): WebCrypto-only path, no `node:crypto` — keygen, pkcs8/spki
  export/import, sign over exact manifest bytes, single-part
  multipart/mixed assembly in Go byte layout, part extraction
  byte-exact, header signature verifies over extracted bytes,
  tampered bytes fail, re-sign byte-identical. 7/7 both runtimes.
  Sign+assemble: Node 0.61 ms/op, Bun 1.11 ms/op (n=200, 262 B
  manifest).
- `node|bun scripts/porting/spike-streaming.mjs`: 11/11 both —
  multipart bytes match Go layout incl. duplicated content-type,
  boundary normalization, backpressure bound, cancel propagation,
  flush-before-complete over HTTP.

Not run, and why: Cloudflare Workers, Vercel, Supabase Edge need
coordinator-provided accounts/deployments; a real iOS/Android device
applying an update from an edge deployment needs a device and a
deployed read path. Local Node/Bun WebCrypto behavior does not prove
those runtimes' WebCrypto limits (key import formats, CPU per
request) or the client update flow.

Remaining release gate: deploy the pilot read path to Workers,
Vercel, and Supabase Edge; verify signed multipart + directive
responses there; apply an update on a real iOS and a real Android
device from at least the edge deployment.

## 2. Postgres transaction/lock through poolers — blocked (local pass)

Evidence:

- `bash scripts/porting/pilot/probe-pg-pooler.sh` (new; throwaway
  local PG 16.16 + PgBouncer 1.22 transaction mode,
  `max_prepared_statements=200`, pool size 2): **9/9**.
  - Pooled tx rollback atomic, commit visible direct.
  - `FOR UPDATE` contender through the pooler times out
    (`lock_timeout`), lock released at holder commit.
  - Direct session advisory lock released on client disconnect.
  - **Session advisory lock through the transaction pooler leaks
    past client disconnect** (direct `pg_try_advisory_lock` still
    `f`): the backend returns to the pool holding it. This is the
    G-05 failure mode demonstrated, not assumed. Two masking
    effects observed: a pooled try-lock can return `t` by
    re-entrancy on the holding backend, and a fresh pooled unlock
    can succeed by landing on that backend while one lock count
    remains leaked — neither is session affinity.
  - `pg_advisory_xact_lock` through the pooler: held during tx,
    released at commit — correct semantics.
  - SQL-level `PREPARE` does not survive forced backend
    reassignment (`prepared statement "pp" does not exist`);
    sequential pooled clients reuse the idle backend and mask this.
- Prior evidence stands: stage-2 Postgres contract 54/54 local
  (PG 16.4 + PgBouncer 1.22), harness self-test re-run here 24/24
  (`node scripts/porting/postgres-contract/selftest.mjs`), DB
  contract hash gate exit 0
  (`node scripts/porting/check-db-contract.mjs`).
- Full contract harness not re-run: it needs a Go toolchain for the
  goose migrator and the `pg` npm package; neither is present in
  this environment. That is an environment gap, not a result.

Judgment vs G-05/G-06: the request path (single statements,
`WithTx`, `FOR UPDATE`) is transaction-pooler compatible as
inventoried; session advisory locks are not, exactly as G-05 states,
so migrations/River-migration keep a direct connection and
`TryAdvisoryLock` replacement stays decision D-5. Prepared-statement
behavior is a driver choice (D-4): protocol-level preparation with
pooler support (`max_prepared_statements > 0`) or none; SQL-level
`PREPARE` must not be emitted.

Remaining release gate: Supavisor and Hyperdrive deployed smokes
(integration 3 repeated direct vs each pooler), plus first CI run of
the contract harness.

## 3. Large upload/download interruption + retry — blocked (local pass)

Evidence:

- `node scripts/porting/spike-bounded-hash.mjs`: 14/14. 64 MiB
  streamed dual-hash (SHA-256+MD5, pure JS) in 4.12 s
  (15.5 MiB/s), peak RSS delta 2.4 MiB vs 64.9 MiB buffered;
  SHA-256-only 30.7 MiB/s. Abort rejects promptly (15 ms during a
  single 12 MiB chunk), producer cancelled (1.1 MiB produced of
  256 MiB), no partial/zero-byte digest on abort, backpressure
  max in-flight 128 KiB. Bun re-run: 14/14, SHA-256-only
  25.8 MiB/s.
- `spike-streaming.mjs` (above): 8 MiB asset streams through
  `Response` intact, max in-flight 131072 B, consumer cancel
  propagates to producer, first chunk flushed at 94 ms (Node) /
  5 ms (Bun) before producer completion.

Staged-upload semantics (code judgment, `internal/bucket/upload.go`):
the structure is retry-safe by construction. `promoteUpload` copies
staged → private `final.pending-<uuid>`, hash-verifies the copy
(`checkObjectHash`, streaming tee into SHA-256), then copies to
final; pending cleanup runs under `context.WithoutCancel`. A kill
mid-transfer or at mark leaves at most a staged/pending object —
visibility is gated by the DB row, and stage-2 stateful sequences
already proved a failed publish stays invisible on the manifest
read path and retry after recovery publishes. Retry is idempotent:
a concurrent/duplicate promote returns success when final already
exists with matching hash. `hashCheckedReader` turns a truncated
blob into `ErrBlobHashMismatch` at EOF rather than accepting it.
Residual risks the port must preserve: object-store `Put` partial
visibility is store-dependent (staged keys are never served, so it
is contained), and the pending-object cleanup must survive request
cancellation (the `WithoutCancel` equivalent per runtime).

Not run: kill-mid-transfer against a real object store / deployed
runtime, and download interruption on a real device. Local spikes
prove the streaming/hash mechanics, not a hosted storage path.

Remaining release gate: staged upload killed mid-transfer and at
mark against the real store on at least one hosted runtime; no
incomplete update visible; retry idempotent end to end.

## 4. Stateless / bsdiff / history-import structure — blocked (local pass)

### bsdiff (production `Diff` path only)

`node|bun scripts/porting/pilot/probe-bsdiff.mjs` (new): JS
transliteration of `internal/bsdiff/bsdiff.go` `diff()` +
`sparse.go` `newKgramIndex`/`search` (kgram 16, step 8, maxChain
32; uint64 hash via BigInt). `qsufsort.go`/`DiffReference` not
ported — production never calls them.

- **Golden-exact**: decompressed control/diff/extra blocks for
  `testdata/v1.hbc → v2.hbc` are byte-identical to the pinned
  `v1-to-v2.sparse.patch` blocks (ctrl 96 B, diff 920 B, extra
  67 B) — the same `requireSameBlocks` contract the Go test pins.
  Patch bytes differ (JS 372 B vs golden 437 B) only because the
  bzip2 encoder differs (system CLI level 9 here vs dsnet/compress
  in Go); block content is the contract, and any valid bzip2 stream
  is accepted by the client-side bspatch.
- 1.7 MB fixture bundle pair (old 1,713,176 B → new 1,713,177 B):
  JS patch 320 B (upstream test patch 324 B), applies back exact.
  Node total 315 ms (diff 280 + bzip2-cli 35), RSS delta 11.2 MiB;
  Bun 196 ms (168 + 28), 27.4 MiB.
- 8 MiB synthetic bundle-like input, 2,000 scattered byte edits:
  patch 6,358 B, applies back exact. Node total 3,623 ms (diff
  3,489 + bzip2-cli 135), RSS delta 34.2 MiB; Bun 3,234 ms,
  84.4 MiB.

CPU/memory judgment: the diff loop dominates (~96% at 8 MiB) —
byte-wise `matchlen` and a BigInt hash per candidate lookup.
First-run representation mattered: plain JS number arrays for
diff/extra blocks cost 210 MiB RSS delta at 8 MiB; preallocated
`Uint8Array` (mirroring Go's `make([]byte, 0, newsize)`) cut it to
34 MiB. Port rules: typed arrays only, 8-byte compare in
`matchlen` (as Go does), avoid BigInt in the hot hash if a
32-bit-pair formulation preserves bucket assignment, keep the
1 GiB input cap and generation in the job runner/Node per G-17 —
at ~0.45 s/MiB (Node, unoptimized) this does not belong in an edge
request path.

bzip2 codec: no web-standard encoder exists (CompressionStream is
gzip/deflate; Node/Bun zlib has no bzip2). The CLI stand-in proves
block content and size class only. Candidates for the dependency
decision (G-17, §1): a WASM build of libbz2 (encoder bytes then
match C bzip2), a pure-TS encoder (CPU cost unmeasured — the main
unknown), or native bzip2 in the job runner only, which matches
the already-decided generation host. Patch *application* needs
bzip2 decompression only, which is the smaller half.

### History-import download path

Code judgment (`internal/e*import/history.go`,
`internal/providers/*/history.go`): downloads are whole-asset
buffered by design — `io.ReadAll` with a 256 MiB cap
(`maxHistoryAssetBytes`), 5-minute client timeout, concurrency 8
via errgroup, hash verified against the manifest before the blob
is stored, already-present blobs skipped without download.
Worst-case memory is therefore bounded but large: 8 × up to
256 MiB in flight in the Go original. The TS port structure is
feasible two ways: preserve semantics with the same cap/concurrency
on Node/job-runner (memory budget must be explicit), or stream
through the bounded-hash path of probe 3 into the store (changes
failure atomicity: a hash mismatch is then discovered after bytes
land, so it needs the staged/pending pattern of probe 3). Either
is a structure decision for its stage, not a blocker. Per-update
download/integrity failures skip that update; store failures fail
the job — preserve that split.

### Stateless wiring

Stateless mode reads app config from files/env (`config/apps.go`
`ListApps` over the in-memory registry; the order-observable
`/api/apps` array is already decided in G-02: bytewise sort by app
id). No session state, no DB: the wiring ports as pure config
loading plus the same handlers, and is the shape most compatible
with edge runtimes. Nothing structural found.

Remaining gates: bzip2 codec dependency decision + encoder CPU
measurement if pure-TS/WASM is chosen; patch-byte comparison
against Go `Diff` needs a Go toolchain (block comparison against
the golden already covers content); history-import memory model
decision.

## 5. Dashboard/MCP auth on a real domain — blocked (analysis only)

Structure (code judgment): HS256-only minting
(`internal/crypto/jwt.go`); MCP access tokens carry
`aud = <base>/mcp` (RFC 8707), subject, expiry, user id, session
version, scope (`internal/oauth/token.go`), and verification
re-reads the user row (revocation by session version), mirroring
dashboard session auth. OAuth surface is CORS-open
(`Access-Control-Allow-Origin: *`, methods/headers pinned) because
browser-based MCP clients fetch discovery/token endpoints
cross-origin; issuer and resource metadata derive from the
configured base URL. PORTING.md §9 already records the traps: the
Go verifier accepts any HMAC alg and tokens without `exp` at some
sites; the port pins `alg=HS256`, requires `exp`, compares HMAC in
constant time. Audience is derived from base URL, so a wrong base
URL on a deployed domain silently breaks token verification —
that is precisely what only a real-domain run proves.

Not run: everything that needs a domain — cookie attributes
(Secure/SameSite) behind real TLS, CORS preflight from a real
browser origin, issuer/audience values as deployed, MCP
`tools/list` per principal, discovery documents
(RFC 8414/9728) as fetched by an external client.

Remaining release gate: deploy to a real domain; verify dashboard
session login/cookie behavior, OAuth discovery + token flow,
audience rejection with a wrong-aud token, and MCP `tools/list`
per principal (admin vs non-admin vs unauthenticated).

## Ledger

`docs/porting/pilot/ledger-probes.tsv` — one row per probe.
