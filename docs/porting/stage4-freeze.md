# Stage-4 interface freeze: decisions D-4–D-22

Status: **frozen 2026-12-31**, branch `stage4/interface-freeze`, base
`ee7fd74` (stage-3 merge). Amended 2026-12-31 after the PR #5
adversarial review (20 findings): entry-point request context
frozen (§6), cancellation/lock/queue mechanisms completed
(§§4, 5, 9), gostd target-vs-current surface separated (§1),
executor interface and driver versions frozen (§4), D-18 premises
corrected (§13), token-ledger accounting defined (§14). Each
amendment is marked where it lands; unmarked text is the original
freeze. This document decides every decision item
that `PORTING.md` left open for stage 4 and replaces each
**[do not decide unilaterally]** marker with a decided disposition and
its grounds. It does not amend the semantics already frozen in
`PORTING.md` §§1–15; where a decision below and a rulebook rule appear
to conflict, the rulebook rule governs and the conflict is a freeze
amendment (§15), not an implementer choice.

Evidence base: `PORTING.md` decision table and §§1–15,
`docs/porting/stage3.md` (pilot measurements, §4 token cap, §7 gates),
`docs/porting/gap-inventory.md` (measured usage sites),
`docs/porting/spikes/db-connection.md` (pooler/session measurements),
pilot stub surface (`scripts/porting/pilot/src/stubs/`, 867 LOC).
Excluded-side (`ee/`) source was not read for any decision here;
excluded-side impact is stated from MIT call sites and metadata only.

How to read each decision: **Decision** — what fan-out implements.
*Rationale* — evidence. *Rejected* — alternatives and why they lost.
*Gate* — the verification that proves it; a gate not yet run is listed
in §16 and does not reopen the decision. Decision and verification are
separate throughout: choosing now and proving at stage 6 is the
pattern, because fan-out cannot start against undecided interfaces
(stage3.md judgment), while hosted/pooler/device proof cannot exist
before stage 6 environments do.

## 0. Summary

| ID | Decision | Gate (stage) |
|---|---|---|
| D-20 | `internal/gostd/` single package, files mirror Go package names, pure and dependency-free | lint import boundary (4) |
| D-21 | Struct marshal/decode generated from Go tags by `scripts/porting/generate-marshal.mjs`; hand translation forbidden | generator golden + `--check` (4) |
| D-22 | WebCrypto async boundary inventoried (§3); cache keys and bucketing stay sync via gostd hashing | async-inventory lint diff (4), integration composition (5) |
| D-4 | node-postgres (`pg` 8.x) on Node/Bun/Workers(Hyperdrive)/Vercel(pooler); deno-postgres (`jsr:@db/postgres@^0.19.5`) on Supabase Edge, behind the frozen executor interface; cancellation connection outside the pool cap | real-pooler db-contract (6) |
| D-5 | Transaction-scoped advisory locks only (try and blocking forms; blocking keeps the 5-minute wait via `lock_timeout`); session locks forbidden in TS code | pooler db-contract (5/6) |
| D-6 | Ported gorilla/mux subset in `internal/router/` | routing-matrix differential (5) |
| D-8 | Graceful shutdown adopted as a recorded intentional difference, Node/Bun entry points only | kill-during-request differential, labeled divergence (6) |
| D-9 | Pure-TS incremental SHA-256/MD5 (and SHA-512) in gostd; WebCrypto whole-input digest forbidden on unbounded paths | golden vectors (4), edge CPU/memory conformance (6) |
| D-10 | Poll-only TS queue on the same River tables and semantics; no LISTEN, no leader election; periodic single-fire by unique index, rescuer claim transition, poll ≤1s | db-contract job cases + mixed Go/TS queue (6) |
| D-11 | Pure-TS bcrypt, `$2a$` format-compatible | cross-verify vectors (5), edge CPU measurement (6) |
| D-12 | Template-shaped DER encoder ported for the one self-signed certificate shape | parsed-field equivalence + cross-verify (5) |
| D-13 | `timestamptz` = `bigint` nanoseconds in the generated layer | db-contract round-trip (5/6) |
| D-18 | Redis availability per runtime (§13); unsupported `CACHE_MODE=redis` refuses startup | conformance + startup-refusal differential (6) |
| Cap | Translation 9.0M, stages 4–6 all-in 18M, checkpoint 100 files / 4.5M (`token-ledger.md`) | checkpoint re-estimate |
| Entry context | `FetchHandler(request, {rawTarget, peerAddress, httpVersion})` on every entry point; null where the platform cannot supply a value (§6) | boot/probe tests (4), routing matrix (5) |
| Freeze | Frozen interfaces change only through the integrator (§15) | review gate |

## 1. D-20 — Go stdlib emulation home: `internal/gostd/`

**Decision.** All Go-stdlib emulation lives in one package,
`internal/gostd/`, split into files that mirror the Go package each
function comes from:

The table separates the **frozen target surface** (what fan-out may
assume will exist, and may not invent locally) from the **current
implementation** at this freeze. A target row with no current
implementation is a §16 gate item, not a surface a bundle may call
today; the bundle that first needs it lands it in gostd first
(rule 4 below).

| File | Go package | Frozen target surface | Current implementation |
|---|---|---|---|
| `strings.ts` | `strings` | `trimSpace`, `trimSuffix`, `trimRight`, `split`/`fields` semantics, bytewise `compare`, case folding per §3 | partial: trim family, `fields`, `stringCompare`, `equalFold` (simple-fold orbits; full SimpleFold table is a §16 gate); `split` and `toLower`/`toUpper` case mapping **not implemented** (§16) |
| `bytes.ts` | `bytes` | byte-slice compare/index/trim over `Uint8Array` | **not implemented** (§16) |
| `strconv.ts` | `strconv` | `quote` (§3 `%q` printability table), `strconvParseInt`/`strconvParseFloat` (global-collision names, below), `formatInt`/`formatFloat` Go syntax, `atoi` | partial: `quote`, `strconvParseInt`/`parseUint` with bitSize, `formatInt`/`formatUint`, `atoi`, bool pair; `strconvParseFloat` and strconv `formatFloat` **not implemented** (§16; `fmt.ts` carries the `%v` float form only) |
| `fmt.ts` | `fmt` | `sprintf`/`errorf` subset for the verbs/shapes actually used (`%q %v %+v %#v %T %w %s %d`, width/precision, `%!verb(BADTYPE)`), §3/§5 | partial: `sprintf` with `%s %d %q %v %T %%` and Go bad-verb/missing/extra rendering; unimplemented Go verb/flag/width/precision/index **throws** instead of rendering BADTYPE (amendment below); `errorf`, `%+v`/`%#v`, `%w`, width/precision **not implemented** (§16) |
| `encoding_json.ts` | `encoding/json` | string quoting with HTML escaping, RawMessage compaction, the decode runtime (raw-token scan, duplicate-key merge, null no-op, case-insensitive fallback, slice-backing reuse — §4) that D-21 generated decoders call, number formatting | partial: `jsonQuote`, `jsonCompactRaw`, `jsonUnmarshal` bounds (float64-overflow and non-JSON-whitespace rejection; reduced syntax-error message, recorded divergence below), `jsonField` EqualFold fallback, string-map encoding; raw-token scan and the §4 decoder semantics **not implemented** — D-21 gate (§§2, 16) |
| `encoding_base64.ts` | `encoding/base64` | Std/RawStd/URL/RawURL alphabets and padding, strict decode errors | implemented for the four alphabets plus Strict trailing-bit rejection and data-after-padding rejection; truncated-final-group error **offset** is approximate (§16) |
| `encoding_hex.ts` | `encoding/hex` | lowercase hex encode/decode | **not implemented** (§16; hash files carry a local `bytesToHex`) |
| `time.ts` | `time` | RFC3339Nano format/parse over `bigint` nanoseconds (§8), `parseDuration`/`formatDuration` grammar (§2), location-offset handling | partial: RFC3339Nano format/parse (comma fraction and >9 fraction digits accepted, truncated; offset normalized, not preserved — §12); `parseDuration`/`formatDuration` and offset-preserving forms **not implemented** (§16) |
| `net_url.ts` | `net/url` | `parseUrl`/`urlString`, `queryEscape`/`pathEscape`, `parseQuery` (§11 semicolon/repeat rules), Go parse-error text | partial: parse/String with RawPath/RawFragment hints, decoded userinfo split, host percent-decoding, first-segment colon error; `parseQuery` **not implemented** (§16) |
| `net_netip.ts` | `net/netip` | address parse/format incl. zone handling (rate-limit and client-IP paths) | **not implemented** (§16) |
| `unicode.ts` | `unicode` | `isSpace`/`isPrint`/`isControl` predicates as Go's tables define them | partial predicates implemented; full table parity is golden-gated (§16) |
| `sort.ts` | `sort`/`slices` | bytewise string ordering (§3), stable sort where Go uses it | **not implemented** (§16) |
| `math.ts` | `math` | `round` (half away from zero), `fround` wrapping helpers, float edge formatting support | **not implemented** (§16) |
| `path.ts`, `path_filepath.ts` | `path`, `path/filepath` | POSIX vs OS path semantics kept separate (§15), traversal predicates | **not implemented** (§16) |
| `crypto_sha256.ts`, `crypto_md5.ts`, `crypto_sha512.ts` | `crypto/sha256` etc. | incremental hashers (D-9) | SHA-256 and MD5 implemented; SHA-512 **not implemented** — D-9 declares it part of the `CreateHash` set, so this is an explicit unimplemented gate (§§8, 16), not an optional extra |
| `regexp.ts` | `regexp` | RE2-to-JS translation helpers for the 5 production patterns (§3); no general RE2 engine | **not implemented** (§16) |

The API surface is the pilot stub surface made permanent: the 867 LOC
of pilot stubs (`go_stdlib.ts` 614, `cache_config.ts` 56,
`prometheus.ts` 197) are the requirements evidence for what fan-out
actually calls. Only the `go_stdlib.ts` portion lands in gostd; the
cache/config and metrics stubs belong to their mirrored packages
(`internal/cache`, `config`, `internal/metrics`) and are not gostd
surface. Stub names are throwaway: final names are the mechanical
§1 rename of the Go symbol (`TrimSpace` → `trimSpace`), with no `go`
prefix. The two recorded exceptions are names that would shadow JS
globals in every importing file: `strconv.ParseInt` →
`strconvParseInt`, `strconv.ParseFloat` → `strconvParseFloat`. The
pilot's `GoTime { unixNanos }` shape is superseded by the §8 clock
decision: time values in gostd are `bigint` nanosecond scalars, and
`time.ts` formats/parses that scalar. `PortError` and
`errorsIs`/`errorsAs` stay in `internal/types/errors.ts` (D-1); the
stage-4 option to move that home is declined, because D-21 generated
code and every sentinel already reference it.

Import-boundary rules (lint-enforced from the first fan-out batch):

1. gostd imports nothing outside gostd, with the single recorded
   exception in the amendment below: no mirrored package, no
   `platform/`, no `cmd/`, no third-party dependency, no `node:*` /
   `Bun.*` / `Deno.*`. Web-standard APIs only.
2. gostd is pure: no environment reads, no I/O, no clock, no RNG, no
   module-level mutable state, no import side effects (§1 init rule).
   A function that needs time or randomness takes it as a parameter.
3. Mirrored code imports gostd by concrete file path
   (`../../gostd/strings.ts`); there is no barrel/`index.ts` (§1).
   gostd files import siblings the same way; cycles inside gostd are
   a lint failure.
4. No bundle invents a local stub of a gostd function. A missing
   surface is a freeze amendment (§15) landed by the gostd owner
   before the dependent bundle starts; context packaging for fan-out
   ships gostd *signatures*, not bodies (stage-3 overhead finding:
   stub bodies re-read per bundle dominated D1 cost).
5. Every gostd function carries golden vectors for the Go semantics
   it claims (§3 tables: `%q`, escapes over full ASCII, whitespace,
   float formatting, URL parse errors). A reduced error message is a
   recorded divergence per call site, never silent (§5).

*Amendment (PR #5 review) — unimplemented surface fails loud.*
A gostd function that exists but does not implement part of its Go
surface throws on that part instead of returning a plausible
approximation: `fmt.sprintf` throws on an unimplemented Go verb,
flag, width, precision, explicit index, or `*` width (only a verb
Go itself does not define renders Go's `%!verb(BADTYPE)`, because
that rendering is Go's behavior). The freeze table above and the
`fmt.ts` header state the same subset. Recorded gostd divergences
at this freeze, each with its §16 gate: `encoding_json` syntax
errors carry a reduced message (Go names character and offset);
base64 truncated-final-group error offsets are approximate;
`strconvParseInt` range errors throw without Go's clamped return
value; `time` offsets are normalized, not preserved (§12);
`equalFold` covers the recorded simple-fold orbits, not the full
SimpleFold table. A divergence not on this list is a defect, not a
choice.

*Amendment (stage-4 integration, 2026-12-31) — gostd error type.*
The freeze table has no `gostd/errors.ts`, and the shard-B skeleton's
local `GoStdError` copy is removed. **Decision:** gostd functions
throw the one `PortError` from `internal/types/errors.ts`, imported
by concrete path (`../types/errors.ts`); that import is the sole
exception to rule 1 above. Message text stays byte-identical to the
Go stdlib error, `code` stays the default `"Error"` (no gostd site
mints a sentinel identity), and wrapped branches ride in `causes`
exactly as §5 prescribes, so `errorsIs`/`errorsAs` traverse gostd
errors like any ported package error. *Rationale:*
`internal/types/errors.ts` is a dependency-free leaf — it imports
nothing — so the exception cannot form a cycle, and §5 already
forbids a second `PortError`-shaped definition ("exactly one
PortError definition in the tree"); a gostd-local copy was that
second definition. *Rejected:* plain `Error` (loses `code`/`causes`,
so multi-branch wraps and the §5 tree walk break at the stdlib
boundary), and a gostd-owned error class under another name (the
same second definition with a different label). The lint boundary
in rule 1 is amended to allow exactly this one import path and
nothing else outside gostd. Two naming corollaries landed with the
same integration: `net/url`'s type is `Url`, not `URL`, on the same
global-shadowing grounds as the `strconvParseInt` exception; and
the `Hash` interface plus the `bytesToHex` helper are duplicated in
`crypto_sha256.ts` and `crypto_md5.ts` rather than shared through a
common file the frozen file list does not contain.

*Rationale.* One home is what makes the pilot's per-shard inventions
impossible at fan-out scale (§1 rule, notes-d1 defect 1). Mirroring
Go package names in file names keeps the upstream-diff question
"which Go package changed?" answerable by filename, and keeps each
file's golden table scoped to one Go package's semantics. Purity is
what lets the same code run unchanged on all five runtimes and lets
the judge fix time/RNG by fixture.

*Rejected.* (a) Per-package helper modules — recreates the pilot
divergence. (b) A general Go-stdlib-in-TS dependency — none exists
with these exact semantics, and §1 forbids importing defaults that
differ (JSON leniency, URL normalization). (c) Nested directories
mirroring Go import paths (`gostd/encoding/json.ts`) — the underscore
file form keeps one flat package with no barrel temptation and
shorter relative imports; the mapping to the Go package is still
mechanical. (d) Moving `PortError` into gostd — errors are domain
identity (D-1), not stdlib emulation, and the move would churn every
sentinel reference for no semantic gain.

*Gate.* Lint: import boundary (rules 1–3), no-side-effect
initializers, cycle check. Golden: per-file vector tables above,
run on Node and Bun in CI; conformance subset on edge runtimes at
stage 6.

## 2. D-21 — Struct marshal/decode: deterministic generation from tags

**Decision.** `marshal<Name>`/`decode<Name>` pairs (§1 struct rule,
§4 semantics) are generated, never hand-translated. The generator is
`scripts/porting/generate-marshal.mjs`: deterministic, no LLM, input
is the MIT Go source at the upstream pin (struct declarations, json
tags, embedding) plus the frozen type table (bigint fields, Duration
fields, `time.Time` fields, RawMessage fields, `,string` fields).
Output is one `*.marshal.ts` file beside the file that declares the
structs (`internal/types/types.go` → `internal/types/types.ts` +
`internal/types/types.marshal.ts`), header-marked generated, with a
`--check` mode that fails CI if committed output differs from
regeneration. Hand-editing generated output is forbidden; a wrong
output is a generator bug or a type-table bug, fixed there and
regenerated everywhere.

Generated code is thin: field order, `omitempty`, nil-vs-empty,
embedded flattening, and `json:"-"` are emitted as explicit per-field
code calling `gostd/encoding_json.ts` primitives; decoding calls the
gostd decode runtime so the §4 decoder semantics (case-insensitive
fallback, duplicate-key merge, null no-op on non-pointer targets,
slice-backing reuse, int64 raw-token precision) are implemented
once, in gostd, and golden-tested once — not re-derived per struct.
There is no generic serializer, no `toJSON`, no runtime reflection
over TS types (§1, gap G-16).

Exceptions, exhaustive: structs whose Go type has custom
`MarshalJSON`/`UnmarshalJSON` (none in MIT production code at the
pin; re-check at sync — a new one is a freeze amendment), and
non-struct JSON surfaces (maps with numeric keys, ad-hoc response
objects), which use the gostd encoder directly per §4.

*Rationale.* The pilot measured types.go at 2.10x TS expansion from
hand-written marshal/decode boilerplate (§1), and hand translation
of §4's five decoder behaviors per struct is exactly where silent
divergence breeds (a last-wins helper is a defect, §4). Generation
from tags makes upstream tag changes a regeneration diff instead of
a re-translation, which is the synchronization property the whole
tree-mirroring design exists for. The sqlc generated layer already
sets the precedent (§10): deterministic generator, executed baseline
hash-compared, never hand-edited.

*Rejected.* (a) Hand translation with review — measured cost and
per-struct semantic drift. (b) Runtime schema/serializer library —
defaults differ from Go (field order, HTML escaping, duplicate
keys), and reflection-style runtime metadata breaks the
erasable-syntax/no-barrel shape. (c) Generating into the same file
as the struct — pollutes declaration order (§1) and makes the
generated/hand-written boundary unreviewable; the sibling
`*.marshal.ts` keeps both clean and is recorded in `MAPPING.tsv` as
`generated`.

The decode runtime this depends on — raw-token scan over the
input bytes (duplicate-key merge, null no-op, slice-backing reuse,
int64 raw-token precision, case-insensitive fallback) — does not
exist yet; `encoding_json.ts` today is boundary helpers only, and
its `jsonUnmarshal` is not that decoder. Landing the raw-token
scan in gostd, golden-tested against the §4 semantics, is a
precondition gate for the first generated decoder (§16), not work
a struct bundle may improvise per struct.

*Gate.* Generator golden tests: fixture Go structs (embedding,
`omitempty` matrix, `,string`, RawMessage, bigint, Duration, nil vs
empty) → expected generated bytes, plus behavior vectors from the
judge's `go-json` fixtures run against generated code. `--check`
zero-diff in CI. Mutation: flip one tag in a fixture → generated
output and judge both go red.

*Amendment (stage-6 composition, 2027-01-01) — registration
completeness.* The registry (`MARSHAL_TARGETS`) now covers every
generated `*.marshal.ts` on disk (33 targets): a string entry is a
whole-file target claiming package completeness (every struct file
in its directory must be registered), an object entry
(`{file, only?}`) registers one file — whole-file, or the named
`--only` subset its header records — without claiming the package.
No-argument `--check` enforces both directions: every registered
target regenerates zero-diff, every struct file in a
package-complete directory is registered, the reference closure of
each `--only` subset stays inside registered files, and every
`*.marshal.ts` on disk (outside `ee/` and `node_modules`) is a
registered output. An unregistered generated file is therefore a
CI failure, not a blind spot; the 17 previously unregistered
outputs (bucket, handlers, objectstore, providers/expo, services)
were registered as object entries with zero regeneration diff.

## 3. D-22 — Async-coloring inventory: the WebCrypto boundary

**Decision.** The §6 async-coloring rule is frozen with this
inventory. A Go-sync function becomes `async` iff it transitively
touches one of these WebCrypto operations; everything else that was
sync in Go stays sync in TS, and a sync function calling an async
one is a lint failure.

WebCrypto boundary (complete for MIT production code at the pin):

| Operation | Sites | Absorbing boundary |
|---|---|---|
| `subtle.sign` / `verify` (RSASSA-PKCS1-v1_5, SHA-256) | `internal/crypto` sign/verify; manifest signing, directive signing | publish path (pre-sign at publish, async job/request) and dynamic-variant request path (surf stamp, post-publish rotation key); signature cache lookup itself is sync (below) |
| `subtle.importKey` (pkcs8/spki, DER re-wrap per §9) | key load in `internal/keyStore`, `internal/crypto` | key-store load/refresh, once per key version, memoized; never per-request on the pre-signed path |
| `subtle.generateKey` (RSA 2048) | app/key creation, certificate minting (D-12) | admin request path; timing measured, not assumed (§9) |
| `subtle.encrypt` / `decrypt` (AES-256-GCM seal/unseal, §9 AAD layout) | `internal/keyStore` sealed keys | key-store load/rotation; unseal result cached per key version behind singleflight (§6) |
| `subtle.sign` / `verify` (HMAC, JWT HS256 §9) | `internal/crypto` JWT mint/verify; dashboard session, OAuth token, upload token | auth middleware / token endpoints; every verification site is async, leeway zero, `iat` unvalidated per §9 |
| HMAC subject keys (rate limiting, gap G-10) | `internal/ratelimit` | request path; the limiter interface is async for this reason |
| `crypto.getRandomValues` | nonce, token, cert serial entropy | **sync** — not a coloring source; RNG still injected (§8) |

Explicitly **not** WebCrypto, by D-9: SHA-256/MD5/SHA-512 hashing.
Cache keys, bucketing checks, signature-cache keys, upload
hash-verify, and asset hashing use the synchronous incremental gostd
hashers. This is the load-bearing half of the inventory:

- **Cache-key rule.** A cache key is computed synchronously, or
  precomputed at the async boundary that produced the value and
  stored with it. No cache lookup path awaits a hash. (Pilot
  evidence: cache-key and bucket checks were the sync callers that
  could not absorb async coloring without re-validating state after
  every `await`, §6 first rule.)
- **Bucketing rule.** Rollout bucketing is pure sync arithmetic over
  the gostd SHA-256 of the salted client id (§2 conversion order);
  `bucket` and its callers stay sync.
- **Interface rule.** Where an interface method is async because one
  implementation touches this boundary (cache, key store, limiter),
  every implementation is async with the identical return type,
  including the in-memory one (§5 substitutability rule).
- **Re-validation rule.** Callers that do absorb an `await` in a
  check-then-act sequence re-validate after the `await` or hold the
  lock Go holds (§6); the inventory entry for each absorbing
  boundary states which.

Fan-out adds inventory entries only by freeze amendment (§15). The
lint gate diffs the tree's async functions against this inventory:
an async function with no boundary ancestry, or a sync function
calling an inventoried async one, fails the batch.

*Rationale.* Async coloring is transitive and therefore an interface
property, not a per-file choice; freezing it before fan-out is what
prevents two shards from coloring the same call graph differently
(double-d3 missing 4). Keeping hashing sync is what confines the
coloring to signing/sealing/auth boundaries that are already
request/job boundaries in Go.

*Rejected.* (a) `subtle.digest` for cache keys/bucketing with async
propagation — colors the manifest hot path and every cache caller
for a hash that gostd computes synchronously. (b) Sync wrappers
caching promises without stating it — forbidden by §6. (c) Node/Bun
`node:crypto` sync signing to avoid coloring — breaks the
web-standard-only rule for mirrored code (§12) and forks behavior
per runtime; platform code may use it only behind the same async
interface, with conformance proof.

*Gate.* Async-inventory lint diff per batch; integration composition
tests (manifest compose + sign + cache, sealed-key rotation) proving
the absorbing boundaries compose; floating-promise lint (§6).

## 4. D-4 — Postgres driver per runtime

**Decision.** One driver family behind one frozen executor interface:

| Runtime | Driver | Connection path |
|---|---|---|
| Node.js | node-postgres (`pg`) | direct + own pool |
| Bun | node-postgres (`pg`) via Node compatibility | direct + own pool |
| Workers | node-postgres (`pg`) | Hyperdrive, query cache disabled |
| Vercel (Node functions) | node-postgres (`pg`) | transaction-mode pooler, pool max 1 per warm instance |
| Supabase Edge (Deno) | deno-postgres (`jsr:@db/postgres`) | transaction-mode pooler |

Driver versions, frozen as ranges (amendment, PR #5 review):
`pg` **8.x, >= 8.16.3 < 9** — 8.16.3 is the version the stage-1
contract harness measured (54/54), and any move inside the range
re-runs the db-contract suite before it lands; the exact version
is pinned by the platform lockfile. deno-postgres
**`jsr:@db/postgres@^0.19.5`** (>= 0.19.5 < 0.20), exact-pinned in
the function import map: it is the driver Supabase's own Edge
Functions Postgres guide uses (`Pool` from `jsr:@db/postgres`,
pool size 1), it speaks the wire protocol directly with no
pipelining layer (the Postgres.js hazard that rejected that
driver applies on this path too), and pre-1.0 minor releases may
break, hence the narrow range. Postgres.js is rejected on Supabase
Edge for the same pipelining reason as everywhere else, despite
Supabase documenting it as an option with `prepare: false`.

The generated query layer (§10) and repositories depend only on the
executor interface, never on a driver type. Driver specifics live
in `platform/<runtime>/`. The interface is frozen in shape
(amendment, PR #5 review), not just in name:

```ts
interface QueryResult {
  rows: unknown[][];      // positional, generated layer maps by index
  rowCount: number;       // rows affected/returned, driver-reported
}
interface Executor {
  query(text: string, params: unknown[], signal?: AbortSignal)
    : Promise<QueryResult>;
  transaction<T>(
    fn: (tx: Executor) => Promise<T>,
    options?: { isolation?: IsolationLevel; readOnly?: boolean;
                signal?: AbortSignal },
  ): Promise<T>;
}
type IsolationLevel =
  "readCommitted" | "repeatableRead" | "serializable";
```

- **Return type** is positional rows of raw driver values after the
  type-mapping rules below; there is no object-row form (column
  name collisions and integer-like key reordering are exactly the
  §4 hazards), and no streaming/cursor form until a call site
  proves it needs one by amendment.
- **Isolation** defaults to the database default (read committed),
  matching pgx's default; a stronger level is requested per
  transaction, never set as a session default. `transaction` on a
  transaction executor nests via `SAVEPOINT`, as pgx nested `Begin`
  does; a failed inner transaction rolls back to the savepoint and
  the outer transaction decides.
- **Error shape** is one `DbError` (a `PortError` with
  `code: "DbError"`) carrying `sqlState: string | null`,
  `constraint: string | null`, `table`, `column`, `detail`, and
  the server message; driver error objects never cross the
  interface. Connection-level failures have `sqlState: null` and
  are distinguishable from server errors by that alone.
Frozen driver configuration, identical in intent on every path:

- **Type mapping is per column, in the generated layer** (§10), not
  driver defaults: `int8` → `bigint` (driver returns exact string;
  never coerced through `Number`), `numeric` → string,
  `timestamptz` → raw text parsed to `bigint` nanoseconds (D-13;
  the driver's default `Date` millisecond truncation is configured
  away with a type parser), `bytea` → `Uint8Array`, `uuid` → string,
  arrays with NULL-element distinction, `jsonb` → parsed value with
  the measured caveat that jsonb `'null'` and SQL NULL are
  indistinguishable client-side and must not be branched on.
- **AbortSignal.** No candidate driver honors `AbortSignal`
  natively, so the executor adapter owns cancellation: on abort it
  issues `pg_cancel_backend` for the pinned connection's backend pid
  on a separate connection and surfaces the resulting `57014`
  as the cancellation error (§7 caller-cancel vs deadline
  distinction preserved via `signal.reason`). A query whose signal
  is already aborted never starts. The cancellation connection is
  **outside the pool cap** (amendment, PR #5 review): cancelling
  through the same pool deadlocks exactly when it matters — pool
  exhausted by the queries being cancelled, the cancel waits for a
  connection that only the cancel can free. Rules: on
  direct-connection runtimes the adapter keeps one dedicated
  cancellation connection outside `DB_MAX_CONNS` accounting (or
  opens a one-shot connection per cancel burst); on pool-max-1
  paths (Vercel, Workers/Hyperdrive, Supabase Edge) cancellation
  always uses a separate one-shot connection, never the pooled
  one. Before cancelling, the adapter re-reads the target's
  identity — backend pid **and** `query_start` from
  `pg_stat_activity` — and cancels only if both still match the
  values captured when the query started, so a pid reassigned to
  another session after the original query finished is never
  cancelled by mistake; a mismatch means the query already ended
  and the abort is a no-op. Whether a pid obtained through each
  pooler (PgBouncer transaction mode, Supavisor, Hyperdrive) names
  the real backend at cancel time is a **stage-6 verification
  gate** per pooler (§16): if a pooler makes pid identity
  unverifiable, cancellation on that path degrades to
  connection-destroy, recorded per runtime, not silently assumed.
- **57014 distinction.** `57014` (query_canceled) reaches the
  repository layer as the cancellation error only when this
  adapter issued the cancel for this signal; a `57014` the adapter
  did not cause (server `statement_timeout`, an operator's
  `pg_cancel_backend`, a pooler kill) surfaces as an ordinary
  `DbError` with `sqlState: "57014"`, so §7's caller-cancel vs
  deadline vs server-cancel distinction is never collapsed by
  SQLSTATE alone. The adapter tags its own cancels by the
  pid+query_start pair it verified, not by timing.
- **Prepared statements.** Named prepared statements (name = hash of
  the executed SQL) only where the connection path supports them:
  direct connections and Hyperdrive yes; transaction-mode poolers
  only when the pooler tracks them (PgBouncer with
  `max_prepared_statements > 0`), otherwise unnamed extended-protocol
  execution. The choice is explicit per-deployment configuration,
  never auto-detected, and never a reason to edit SQL (§10).
- **Errors** surface SQLSTATE and constraint name to the repository
  layer (§10 error matrix); driver error shapes do not leak past it.
- **Pool sizing** honors the existing env surface (`DB_URL`,
  `DB_MAX_CONNS`, `DB_MIN_CONNS`, lifetimes — gap G-06) on
  direct-connection runtimes; serverless paths cap at 1 per instance
  and let the pooler multiplex.

Verification is a stage-6 gate, not a precondition for this
decision: real Hyperdrive and Supavisor paths, cancellation actually
reaching the backend, prepared-statement behavior under connection
churn, read-after-write with Hyperdrive cache disabled, pool
exhaustion shape (spikes/db-connection.md §5 items 5, 8, 12–14). If
a stage-6 result contradicts a premise above, the remedy is a freeze
amendment with the measurement attached — not a silent driver swap
in one runtime.

*Rationale.* `pg` is the driver the stage-1 contract harness already
measured (54/54 checks incl. named prepared statements through
transaction-mode PgBouncer across forced backend change;
int8/numeric exact-string behavior; timestamptz µs preserved
server-side, truncated client-side by default — hence the parser
rule). Hyperdrive documents named-prepared-statement support for
node-postgres. The request path is session-stateless by inventory
(gap G-06), so one driver across four runtimes is feasible and keeps
type mapping, error shapes, and cancellation behavior single-sourced
in the adapter.

*Rejected.* (a) Postgres.js — documented pipelining hazard with
Supavisor transaction mode in combination with `sql.begin()`, with
no working switch to disable it (spike §3); its tagged-template API
also fights the generated layer's positional `$n` executed-SQL
baseline. Its per-query `.cancel()` is the one advantage, and the
adapter-owned `pg_cancel_backend` path covers it. (b) Bun native
SQL — a second driver semantics to prove, for no parity gain; Bun
runs `pg` and the conformance suite proves it. (c) Per-runtime
"best" drivers — multiplies type-mapping and error-shape surfaces
exactly where §10 requires them frozen. (d) HTTP/Data-API access
for edge — changes transaction, locking, and error semantics;
rejected in the plan (§4.4 service-role separation).

*Gate.* Stage 5: db-contract type round-trip matrix and error matrix
on direct + PgBouncer paths. Stage 6: the real-pooler list above,
per runtime, as release gate (local emulator green is development
gate only, §13).

## 5. D-5 — Advisory locks: transaction-scoped only

**Decision.** Every advisory lock in TS code is transaction-scoped:
`pg_try_advisory_xact_lock` / `pg_advisory_xact_lock` inside an
explicit transaction held for the duration of the guarded work.
Session advisory locks (`pg_advisory_lock` family) are forbidden in
TS code on every path, pooled or direct. `TryAdvisoryLock`'s
replacement is try-xact-lock in the job's transaction: failure to
acquire is the same observable outcome Go produces (job does not
run), and lock release is transaction end — there is no unlock call
to fail and no pinned connection to destroy.

Impact paths, stated plainly:

- **Job paths** (the `TryAdvisoryLock` contract; no MIT caller, lock
  IDs declared for audit/health jobs imply excluded-side callers —
  gap G-05): the guarded job runs inside the lock transaction. A
  long job therefore holds a transaction id for its duration — the
  thing the upstream session lock exists to avoid. Accepted: the
  alternative on a transaction pooler is a silently wrong lock
  (measured: a second client re-entered a session lock through the
  pooler while the first believed it held it exclusively, spike §7).
  Jobs whose duration makes an open transaction untenable must say
  so as a freeze amendment, not reach for a session lock.
- **Migration/startup paths:** migrations run from CI/Node as a
  single release job (§10, plan §4.6); that single-runner
  enforcement is the exclusion mechanism. The xact lock is taken per
  transactional migration segment and is **not** held across
  `-- +goose NO TRANSACTION` migrations: a held-open lock transaction
  deadlocks against `CREATE INDEX CONCURRENTLY` (measured upstream,
  spike §7 — the waiter's open transaction blocks the holder's
  concurrent index build). Concurrent-migrator exactly-once rests on
  the single release job plus goose version-table state, and the
  harness asserts the measured semantics.
- **Queue schema migration** (D-10) follows the same rule: xact lock
  in the release job, never at edge request time.
- **Blocking `AcquireAdvisoryLock`** (amendment, PR #5 review; the
  original decision covered only the try form). Go's blocking form
  (`internal/database/postgres/advisory_lock.go`) waits up to 5
  minutes (`advisoryLockWaitTimeout`) on a dedicated session
  connection, and its callers are the migration paths:
  `migrations.go` (`AcquireMigrationLock`, goose schema) and
  `jobs/client.go` (River schema), plus the other declared lock
  IDs. The TS replacement preserves the wait semantics without a
  session lock: a dedicated connection opens a transaction, sets
  `SET LOCAL lock_timeout = '5min'`, and takes
  `pg_advisory_xact_lock(id)`; the lock transaction is held for
  the guarded section and released by commit/rollback. A
  `lock_timeout` expiry (`55P03`) is the same observable failure
  Go's 5-minute context deadline produces. Two preconditions are
  explicit, because the xact form is not a drop-in for every
  holder: (1) **mixed boot contention** — during mixed Go/TS
  operation a Go holder holds the *session* lock and a TS waiter
  waits on the *xact* lock for the same ID; Postgres treats them
  as the same advisory lock, so exclusion holds across the mix,
  but the TS holder's open transaction interacts with the Go
  holder's work exactly as in the NO TRANSACTION case below, so
  mixed-boot migration contention is a stage-6 gate case, not an
  assumption; (2) **single-runner enforcement** for migrations
  (the release job above) remains the primary exclusion, with the
  lock as the backstop for racing replicas, as in Go.
- **NO TRANSACTION segments.** A `-- +goose NO TRANSACTION`
  migration (concurrent index builds) cannot run inside the lock
  transaction, and holding the lock transaction open across it
  deadlocks against `CREATE INDEX CONCURRENTLY` (measured, spike
  §7). The frozen shape: the lock transaction covers the
  transactional segments and the version-table check; for a
  NO TRANSACTION segment the lock is released, the segment runs
  under single-runner enforcement alone, and the lock is
  re-acquired (same 5-minute wait) before the next transactional
  segment re-checks the version table. A second migrator that
  slips in during the unlocked window is therefore caught at the
  next version check, and the concurrent-index segment itself is
  idempotent-or-fails as goose leaves it — this window is the
  recorded cost of xact locks, stated here so no implementer
  "fixes" it by holding the transaction open.

*Rationale.* Session locks are unsupported through Hyperdrive and
silently wrong through transaction-mode PgBouncer (both measured /
documented, spike §§3, 7). Xact locks are the only advisory-lock
form whose semantics survive every connection path in D-4, so they
are the only form fan-out may write.

*Rejected.* (a) Lease-row lock — needs a schema addition, which the
Postgres-unchanged principle forbids as a porting move (plan §4.6);
also adds lease-expiry failure modes Go does not have. (b) Running
unlocked where Go locks — changes duplicate-execution behavior;
upstream tolerating it in one stateless wiring is not a general
license. (c) Session lock on direct connections only — two lock
semantics for one helper, and the pooled path is where the helper
is actually needed.

*Gate.* db-contract through transaction-mode pooler: try-xact-lock
contention (second contender fails, never re-enters), holder crash
releases at transaction end, session-lock lint (no
`pg_advisory_lock` string in TS code), concurrent-migrator case per
spike §5 item 2 with the measured deadlock semantics asserted.

*Amendment (stage-6 composition, 2027-01-01) — who runs
migrations.* The composition root (`cmd/api/compose.ts`) wires the
release step per runtime. Node/Bun server runtimes run the schema
migrations and the River schema migration at boot, before
readiness, exactly as Go's `main` + `jobs.Start` do: a server
deployment is its own release step, and the single-runner
enforcement above is a deployment precondition with the xact lock
as backstop for racing replicas. Vercel and the edge runtimes run
neither: boot assumes the single release job applied them (D-5/D-10
unchanged there) and logs that assumption in DB mode. Bucket
migrations run at composition init on every runtime under their
cache lock, as Go runs them before `InitDependencies`.

*Correction (PR #27 review) — the bucket-migration lock is only
as shared as the cache.* The lock is `tryLock("migration-lock")`
on the configured cache. With a shared Redis (`CACHE_MODE=redis`,
Node/Bun/Vercel) it excludes across instances, as in Go. With the
local cache it excludes only within one process/isolate: Workers
and Supabase Edge are local-only (D-18), so two isolates
cold-starting against a bucket with pending migrations can both
apply them concurrently — the lock does not prevent that, and no
claim below should be read as if it does. A DB advisory lock was
considered and does not close this within the frozen rules:
bucket migrations run before the DB engine exists in Go's order,
stateless mode has no database at all, and holding a transaction
open across bucket I/O is exactly what D-5 forbids. The
precondition is therefore operational, stated as a deployment
rule: bucket migrations are applied by a single release step
(one Node/Bun instance, or one instance against shared Redis)
before edge traffic or scale-out; after that, composition init
finds nothing pending and the isolate-local lock guards only the
no-op check. First-boot racing on an unmigrated bucket from
multiple local-cache isolates is unsupported.

## 6. D-6 — Router: ported gorilla/mux subset

**Decision.** `internal/router/` contains a ported subset of
gorilla/mux semantics, exactly the surface §11 froze: registration-
order matching, `SkipClean(true)` (matching on the unclean path;
`.`/`..` segments can fill a `{VAR}`; empty segments cannot —
stage-5 routing-matrix correction), `{VAR}` segment
variables with no regex-pattern variables (sync-time lint fails if
upstream adds one), `PathPrefix` subrouters with vars merging
(outer prefix variable wins on collision), match-time middleware
application (a `Use` chain wraps routes registered before the
`Use` call), the mux MatchErr state machine (a recorded method
mismatch is cleared by any later matching matcher, including
inherited subrouter prefixes; only a surviving mismatch answers
405 with empty body), no-match → Go `net/http` 404 bytes,
matching on the decoded
path (`%2F` is a segment separator) from the raw request target
passed explicitly by the entry point, and the public-path prefix
strip. HEAD body suppression stays in the entry/platform layer.
Route registration panics throw at bootstrap (§5).

*Rationale.* Every one of these behaviors is observable and several
are counterintuitive (SkipClean matching, match-time middleware,
405-via-OPTIONS-catch-all); the pilot's idiomatic edition diverged
most exactly here (double-d2 R-1/R-2/R-6). A configured general
router would need its normalization, trailing-slash, and middleware
timing bent to match, and each bend is a parity risk that
re-opens at every library upgrade. The used subset is small (72-LOC
router file in the pilot sample; no regex variables at the pin).

*Rejected.* (a) Hono/itty-router/etc. per runtime — normalization
and middleware-timing defaults differ, and per-runtime routers fork
the routing matrix. (b) Fetch `URL`-based matching — dot-segment
normalization happens before dispatch and silently changes route
selection (§11 raw-target rule).

*Amendment (PR #5 review) — entry-point request context.* The raw
request target reaches the router through a frozen context
parameter, not through `Request.url` (which every platform
normalizes): `FetchHandler = (request, context) => Promise<Response>`
with `context: { rawTarget, peerAddress, httpVersion }`, each
`string | null` (`cmd/api/boot.ts`). `rawTarget` is the wire
request target (origin-form, absolute-form, or `*`), Go's
`r.RequestURI`; `peerAddress` is Go's `r.RemoteAddr` form
(`ip:port`, IPv6 bracketed) or a bare client IP where the platform
exposes no port; `httpVersion` is Go's `r.Proto` form. Per entry
point: Node supplies all three (`req.url` verbatim,
`socket.remoteAddress/remotePort`, `req.httpVersion`); Bun supplies
the peer via `server.requestIP` and null raw target/version;
Workers supplies `cf-connecting-ip` (platform-set, not
client-spoofable) and `request.cf.httpProtocol`, null raw target;
Vercel supplies the first `x-forwarded-for` entry (platform-set on
that deployment shape only), null raw target/version; Supabase
Edge supplies the Deno serve-info peer, null raw target/version.
A null raw target means probe/routing decisions on that runtime
are platform-normalized — a recorded per-runtime divergence, and
no code may reconstruct a "raw" target from `Request.url` and
treat it as wire truth. The boot handler judges probes on the raw
target when present, including Go ServeMux's cleaned-path 301
(`/./hc` redirects to `/hc`, query preserved, CONNECT excepted),
because the Go boot mux is a real `ServeMux`; on null-raw-target
runtimes the normalized path decides and the redirect simply
never fires.

*Gate.* Routing-matrix differential: encoded slash, dot segments,
double slash, trailing slash, wrong method, prefix-strip edges,
preflight vs non-preflight OPTIONS, HEAD; 404/405 byte equality;
route-pattern inventory lint (no `{VAR:regex}`).

*Amendment (stage-6 composition, 2027-01-01) — waitUntil and the
composition root.* The context gains one optional field,
`waitUntil?: ((promise) => void) | null`: the edge
execution-context seam (Workers `ctx.waitUntil`) for work that must
outlive the response, absent where the process outlives the
request anyway (Node/Bun). The three frozen fields are unchanged.
The composition root itself is `cmd/api/compose.ts`, shared by all
five entry points, running Go's order: config phase (defaults
capture, dotenv, validation, metrics — synchronous and fail-fast
before bind on Node/Bun, at first invocation on edge), seams,
cache, bucket migrations under their lock, database/stateless
dependencies, services and handlers, jobs, router last; the boot
handler swaps only when composition resolves, and composition
failure keeps the boot probe shape (Node/Bun exit like Go's
`log.Fatalf`; edge never-ready, cause logged once per isolate).
Two recorded divergences ride with it: excluded-side (ee)
telemetry/observe/license surfaces stay fail-closed stubs whose
boot lines state not-supported instead of claiming Go's enabled
behavior, and stateless mode injects the configured-app list as
the app-visibility seam (the ee RBAC decision input stays null and
fail-closed in DB mode).

## 7. D-8 — Graceful shutdown: adopted, bounded, recorded

**Decision.** Graceful shutdown is adopted as an intentional
difference from Go (which has no signal handling, §14), with this
exact scope — Node/Bun entry points only:

- On SIGTERM/SIGINT: stop accepting new connections, flip `/ready`
  to 503 (same shape as boot), let in-flight request handlers run
  to completion up to a fixed 25-second drain deadline, then abort
  remaining request scopes and exit 0. A second signal exits
  immediately.
- Detached scopes (§7: publish `WithoutCancel`, cleanup deletes)
  are not cancelled by drain start; they are bounded by the same
  deadline, after which the process exits regardless — drain does
  not promise publish completion, it promises not to kill work that
  finishes inside the window.
- Supervised background tasks (prewarm, secret refresh, lease
  renewal) stop being started at drain start; running ones get the
  deadline, then abort.
- One log line at drain start and one at exit, through the redaction
  wrapper (§14). No new env keys: the deadline is fixed, so the
  config surface stays Go-compatible.
- Exit codes (amendment, PR #5 review): drain completion exits 0,
  and a second signal also exits **0**, immediately. Go's default
  SIGTERM death (143) is part of the recorded divergence; the
  second-signal code is frozen here so Node and Bun cannot drift.
- Drain/init race: a root that finishes initializing during drain
  is stored and cleaned up by shutdown (fetch stays on the boot
  shape); init failure during drain is logged and the drain owns
  the exit, instead of racing it with a fatal. Bun in-flight
  tracking counts a request until its response body finishes
  streaming or the client disconnects, not until the handler
  returns. Bun loads `.env` before user code runs, so the Go
  pre-dotenv capture order (§14) cannot be reproduced there — a
  recorded Bun divergence; Node preserves the order. Node server
  timeouts match Go's shape: `headersTimeout` 10s
  (ReadHeaderTimeout), `keepAliveTimeout` 120s (IdleTimeout), and
  `requestTimeout` disabled (Go has no whole-request ReadTimeout;
  Node's 300s default would be a divergence).
- Edge entry points have no signals and invent none: `waitUntil`
  wiring (§6) is their whole lifecycle story, and probe semantics
  are reproduced or recorded per entry point (§14).

Recorded in `MAPPING.tsv` divergence and the compatibility table's
intentional differences (gap G-22).

*Rationale.* Every orchestrator that runs the Node/Bun deployment
sends SIGTERM and expects drain; Go's instant death is an upstream
omission, not a contract clients depend on — no client can observe
a difference except "request that would have been cut off
completed", which is strictly the behavior operators already assume.
Bounding it (fixed deadline, second-signal force, no config surface)
keeps the divergence small, stated, and judgeable.

*Rejected.* (a) Faithful no-drain — parity with an omission, at real
operational cost, and unobservable as a benefit. (b) Unbounded drain
— a hung handler blocks rollout forever; Go's behavior under
orchestrator kill-after-grace is then reproduced by SIGKILL anyway,
minus the log line. (c) Configurable deadline via new env key —
breaks config compatibility for a knob nobody asked for.

*Gate.* Kill-during-manifest and kill-during-publish differential
cases labeled as expected divergence (layer ③, §13): in-flight
request completes inside the window, `/ready` flips, second signal
forces exit, deadline aborts a hung handler.

## 8. D-9 — Bounded-memory hashing: pure-TS incremental hashers

**Decision.** `gostd/crypto_sha256.ts`, `crypto_md5.ts`, and
`crypto_sha512.ts` (the `CreateHash` set, §9) are pure-TS
incremental hashers: `update(chunk)` / `digest()` over
`Uint8Array`, constant memory, synchronous. They are the only
hashing path for anything whose size is not bounded by construction:

- upload hash verification and legacy asset hashing over bundles,
- manifest/body hashing for signature-cache keys (D-22 cache-key
  rule),
- rollout bucketing (D-22 bucketing rule),
- any stream hashing-while-reading (§15).

WebCrypto `subtle.digest` (whole-input) is forbidden on those paths
and allowed only where the input is small and bounded by
construction and the caller is already async — the certificate
serial derivation over a PEM string (§9) is the named example; even
there, gostd SHA-256 is preferred so the code stays sync. HMAC goes
through `subtle.sign`/`verify` (D-22), never a hand-rolled HMAC
over gostd hash, because constant-time verification is the point
(§9). Lone-surrogate rejection (§3) applies at every string entry
point; byte entry points take `Uint8Array`.

*Rationale.* `subtle.digest` requires the whole input in memory;
bundles are the largest objects in the system and edge runtimes cap
memory and CPU. The pilot streaming/bounded-hash spikes passed
locally with incremental hashing (stage3.md §7 gate 1); what
remains unproven is edge CPU cost, which is a stage-6 measurement,
not a reason to buffer whole bundles. Pure TS (not WASM) keeps the
code in the tree-mirroring, reviewable, no-binary-asset shape, and
SHA-256/MD5/SHA-512 are small, vector-rich algorithms.

*Rejected.* (a) Whole-input `subtle.digest` with a size cap —
changes behavior for large bundles Go handles. (b) Platform crypto
(`node:crypto` `createHash`) in mirrored code — §12 boundary;
platform may substitute behind the gostd interface only with
conformance proof of identical output, which for a hash is trivial
but for the import boundary is not worth it. (c) WASM hash module —
binary asset, build pipeline, and audit surface for three small
algorithms.

SHA-512 is declared here as part of the `CreateHash` set but is
**not implemented** at this freeze (§1 table); it is an explicit
§16 gate that must land, golden-tested, before the first bundle
that calls it — the declaration does not make it callable today.

Blocking bound (amendment, PR #5 review), stated numerically so
stage 6 can falsify it: measured locally (Node, 2026-12-31)
pure-TS SHA-256 runs ≈25 MB/s and MD5 ≈39 MB/s. The freeze
assumes a worst-case edge isolate floor of **5 MB/s** for SHA-256
(one fifth of local). Callers therefore feed hashers in chunks of
at most **256 KiB** and yield to the event loop between chunks on
request paths, bounding one synchronous block to ≈50 ms at the
assumed floor (≈10 ms locally). If stage-6 measurement finds a
runtime below the 5 MB/s floor, the chunk bound for that runtime
shrinks by the measured ratio or the runtime takes a recorded
restriction (§8 gate) — the bound is an assumption with a
measurement gate, not a claim about edge hardware.

*Gate.* Golden: NIST/RFC vectors incl. empty, 55/56/64-byte padding
boundaries, chunk-boundary invariance (every split point of a
multi-block input), non-ASCII and invalid-UTF-8 byte inputs.
Mutation: drop a length-encoding byte → red. Stage 6: edge
CPU/memory conformance hashing a maximum-size bundle inside runtime
limits; failure there is a recorded per-runtime restriction, not a
silent whole-input fallback.

## 9. D-10 — River replacement: poll-only TS queue, same tables

**Decision.** The job queue is a poll-only TypeScript implementation
over the same River tables with the same observable semantics.
Job definition files port 1:1 at their upstream paths; the queue
engine lives behind `internal/jobs/` interfaces, with execution
hosted per runtime (Node/Bun worker process, or an external runner
invoked by platform cron on edge deployments; edge request paths
enqueue only). Frozen semantics:

- Same tables, same row shapes: a Go deployment and a TS deployment
  sharing one database enqueue and work each other's jobs during
  mixed operation. Schema creation/migration stays a release-job
  step (the `rivermigrate` equivalent, xact-locked per D-5), never
  folded into app migrations and never run at edge request time
  (§10).
- Fetch is poll-only: `SELECT … FOR UPDATE SKIP LOCKED` on an
  interval with jitter, no `LISTEN`/`NOTIFY`, no leader election.
  Periodic jobs are claimed through the same table state, so two
  schedulers cannot double-fire a period.
- At-least-once execution; worker kill mid-job leaves the job
  retryable; handlers must be idempotent exactly where Go's are.
- Enqueue is non-atomic, matching Go: plain insert after the caller
  commits its own state; enqueue failure does not roll back publish
  (§10). No transactional enqueue is invented.
- Unique-skip surfaces as `ErrAlreadyRunning`; queue concurrency
  matches Go (default 10, bsdiff 2, sourcemap-index 1); retry
  backoff and max-attempts match the River configuration at the pin.
- `TryAdvisoryLock`-guarded jobs use D-5 xact locks.
- **Periodic single-fire** (amendment, PR #5 review). No leader
  election means every scheduler may tick; exactly one insert per
  period is enforced by the table, not by coordination: a
  periodic insert carries a `unique_key` computed River-style
  over kind + unique args + period bucket (interval schedules:
  `floor(now / interval) * interval`; cron schedules: the
  scheduled instant), with live-state uniqueness, so the
  `river_job` unique index rejects every duplicate insert for the
  period and the loser treats the conflict as already-fired. The
  claim is the insert itself — there is no separate claim row and
  no schema change. Mixed-operation caveat, explicit: a Go leader
  inserting the same periodic job without that unique key does
  not conflict with a TS insert, so during mixed Go/TS operation
  periodic firing is owned by one side only (Go leader **or** TS
  schedulers) as a deployment precondition, recorded in the
  compatibility table; TS-only operation needs no such rule.
- **Rescuer.** Stuck `running` jobs are recovered by an atomic
  claim transition any poller may run (no leader): at most every
  30 s per process, one `UPDATE` moves rows with
  `state = 'running'` and `attempted_at` older than
  `max(1h, worker Timeout)` (River's rescue-after default is 1h;
  the worker timeouts at the pin are bsdiff 15m and history 1h)
  to `retryable` with the next-retry backoff when
  `attempt < max_attempts`, else to `discarded` with
  `finalized_at` set — the same transitions River's rescuer
  makes, with the error appended to the row's error list. The
  transition is conditional on the row still being `running` with
  the same `attempted_at`, so a job that completed or was already
  rescued by another poller is never double-transitioned. A
  worker with no timeout is never rescued (River's rule), which
  is why every ported worker declares one.
- **Poll bounds.** Fetch poll interval is at most **1 s** (plus
  ±20% jitter), so enqueue-to-start latency is bounded by ≈1.2 s
  plus fetch time; there is no empty-fetch backoff beyond that
  cap, because the jobs are latency-tolerant but the bound is
  what mixed-operation tests assert. The floor is 100 ms, bounding
  fetch load per queue per poller; periodic tick checks ride the
  same cycle. Job execution timeouts are enforced with
  `AbortSignal` at the worker's declared `Timeout` (River's
  default job timeout where a worker declares none).

*Rationale.* The tables are the mixed-deployment contract: changing
schema breaks Go↔TS shared-database operation, which is a core
parity gate (plan §4.6). LISTEN and leader election are the two
session-scoped mechanisms that break on transaction poolers (gap
G-07); poll-only fetch with `SKIP LOCKED` needs neither, at a
latency cost bounded by the poll interval — acceptable for
bsdiff/sourcemap/audit-class jobs, none of which are
request-latency-critical.

*Rejected.* (a) External runner with its own schema (platform queue
products) — breaks shared-database mixed operation and forks retry/
unique semantics per platform. (b) New TS-native schema — same
mixed-operation break, plus a data migration Go never had.
(c) LISTEN-based fetch with poll fallback — two wakeup paths to
prove, and the LISTEN path is dead code on every pooled deployment.

*Gate.* db-contract job cases: duplicate enqueue skipped as
already-running, enqueue failure after publish does not roll back,
worker-kill idempotency, periodic single-fire under two schedulers,
fetch through transaction pooler. Stage 6: mixed Go/TS queue on one
database (Go enqueues → TS works, TS enqueues → Go works).

*Amendment (stage-6 composition, 2027-01-01) — execution host
wiring.* Node/Bun run the in-process poll loop. Edge runtimes are
enqueue-only: the client starts without a poll loop and each
platform-cron invocation runs one `pollOnce` cycle that waits for
the jobs it starts before resolving (the invocation is what keeps
the isolate alive; resolving after start would strand claimed
jobs) — Workers via its `scheduled` handler, Vercel via the
platform-set `x-vercel-cron` HTTP header, Supabase Edge via an
exported `scheduledHandler` the scheduler invokes; HTTP cron to
the Supabase fetch URL is not dispatched, because no standard
header distinguishes it from user traffic and inventing one would
be a new surface. Worker registration happens in the router wiring
(`internal/router/wire.ts`); starting the host is the composition
root's step, after the router is built.

*Correction (PR #27 review).* Two statements above were weaker
than the shipped behavior must be. (1) Vercel cron authentication:
the `x-vercel-cron` header alone authenticates nothing (any
client can send it), so `CRON_SECRET` — the platform convention,
read as platform surface rather than app config — is required,
compared in constant time as a bearer token, and the cron path
fails closed (401) when it is unset; "required when set" left an
unauthenticated dispatch. (2) Supabase Edge periodic execution
is unwired in practice: no hosted scheduler can invoke the
exported `scheduledHandler` (pg_cron reaches only SQL or an HTTP
call to the fetch URL, which is not dispatched), so on that
runtime jobs enqueue but do not execute until an authenticated
cron dispatch is designed. The templates say so; nothing should
claim periodic execution there.

## 10. D-11 — bcrypt: pure-TS, format-compatible

**Decision.** bcrypt is a pure-TS implementation at
`internal/crypto/bcrypt.ts` (TS-only file, recorded in
`MAPPING.tsv`), mirroring `password.go`'s contract: `$2a$` hashes,
`DefaultCost` (10), generation rejects passwords over 72 bytes with
Go's wrapped error (never truncate-and-hash, §9), verification of
existing Go-produced hashes, constant-time comparison of the final
hash bytes. The API is async with periodic yields to the event loop
so a cost-10 hash does not monopolize a request isolate; yielding
does not reduce total CPU and is not claimed to.

Edge CPU is a stage-6 measurement gate: if cost-10 bcrypt exceeds a
runtime's CPU budget, dashboard/admin auth on that runtime becomes
a recorded per-runtime restriction in the compatibility table. The
algorithm, cost, and hash format do not change per runtime, and no
runtime substitutes scrypt/argon2/PBKDF2 (§9: mixed deployments
must verify each other's hashes).

*Rationale.* WebCrypto has no bcrypt; a native dependency breaks
the runtime matrix (§1 dependency rule — must run everywhere
without a partial-compatibility layer); existing hashes in shared
databases make format compatibility non-negotiable (gap G-14).
bcrypt's EksBlowfish core is small, fully specified, and
vector-testable in both directions against Go.

*Rejected.* (a) Native/WASM bcrypt dependency — runtime-matrix and
binary-asset costs, same as D-9. (b) Hash-algorithm migration for
new hashes — a divergence requiring explicit approval (§9), not
taken here. (c) Offloading password verification to a job runner —
auth is a request path; latency and failure shape would diverge.

*Gate.* Cross-verify vectors both directions (Go hash → TS verify,
TS hash → Go verify) incl. 72/73-byte and non-ASCII passwords, wrong
password, malformed hash strings with Go's error text. Stage 6:
edge CPU timing at cost 10 per runtime; result recorded in the
compatibility table either way.

## 11. D-12 — X.509: template-shaped DER encoder

**Decision.** Certificate minting is a ported DER encoder for
exactly the one self-signed template shape in `internal/crypto`
(serial from SHA-256 prefix of the public-key PEM, §9; subject,
validity window, key usages, basic constraints as the template sets
them), at `internal/crypto/x509.ts` (TS-only, recorded). RSA-2048
key generation is WebCrypto `generateKey` (D-22 boundary); the
TBSCertificate is signed RSASSA-PKCS1-v1_5 with SHA-256 via
`subtle.sign`. No general ASN.1/X.509 library, no other certificate
shapes: a new template field upstream is a freeze amendment with a
new parsed-field vector.

Equivalence is parsed-field, not byte identity (serial/signature
inputs include fresh key material): parse Go-minted and TS-minted
certificates and compare every field, plus signature verification
under the embedded public key, plus Go parsing a TS-minted
certificate and vice versa (cross-verify).

*Rationale.* WebCrypto cannot mint certificates (gap G-15); the
template is one fixed shape, so a general encoder is unjustified
surface. DER encoding of a fixed template is deterministic and
golden-testable at the field level.

*Rejected.* (a) ASN.1/X.509 dependency — general-purpose defaults
(extensions, string types, time encoding choices) are exactly where
field-level divergence hides, and §1 prefers porting the used
subset. (b) Platform certificate APIs — none exist across the
matrix. (c) Pre-minting in a Node-only admin path and forbidding
edge minting — app creation is an admin API path on every runtime;
restricting it is a per-runtime functional difference taken only if
the stage-6 keygen timing gate forces it, recorded then.

*Gate.* Parsed-field comparison vectors; cross-verify parse both
directions; serial-derivation golden vector (first 8 bytes of
SHA-256 over public-key PEM, §9 — vector created with this port,
none exists yet); stage-6 RSA keygen timing per runtime.

## 12. D-13 — `timestamptz`: `bigint` nanoseconds

**Decision.** In the generated query layer, every `timestamptz`
column maps to `bigint` nanoseconds since the Unix epoch. The
driver returns raw text (D-4 type parser); the generated layer
parses PostgreSQL's microsecond-precision text to nanoseconds
(multiple of 1000 — PostgreSQL stores microseconds, so nothing is
truncated and nothing is invented) and formats back on bind.
Conversion to `Date`, milliseconds, or RFC3339Nano text happens
explicitly at wire/timer boundaries through `gostd/time.ts`. This
is the same scalar as the §8 injected clock, so DB time, clock
time, and `time.Duration` arithmetic compose without conversion.

*Rationale.* §8 already decided the clock's wall reading is a
single `bigint` nanosecond count for exactly these reasons: one
scalar compares, subtracts, and formats directly. The generated
layer using a different shape would force conversion at every
repository boundary and invite the millisecond truncation §8/§10
forbid (measured: driver `Date` loses microseconds client-side
while the server preserves them, spike §7).

*Rejected.* (a) `{seconds, nanos}` pair — two fields every caller
must normalize and compare pairwise; inconsistent with the clock
decision. (b) ISO string — comparisons and arithmetic become
parse-per-use, and string equality is not instant equality across
offsets. (c) `Date` — millisecond truncation, forbidden. (d)
Per-column choice — the decision table's original framing; declined
because mixed shapes for one type across the generated layer is the
inconsistency §2's bounded-int rule already forbids for integers.

Premises and edges (amendment, PR #5 review): the text form is
parsed only under `DateStyle = ISO` — the adapter sets it
explicitly (startup parameter or `SET LOCAL` in transaction), so a
server or role default of another style cannot silently change
the wire format. `infinity` / `-infinity` timestamptz values have
no `bigint` representation: parsing one is an error, and a column
that can hold them is unsupported until an amendment gives them a
representation — never mapped to a sentinel instant. BC dates and
years outside [0, 9999] in PostgreSQL text (`4713-01-01 BC`) are
representable in the scalar but the parser's handling is a §16
gate case, as are offsets carrying seconds (`+05:53:28`, historical
LMT offsets PostgreSQL can emit), which the parser must accept.
Offset preservation is decided **against**: the scalar is the
instant, formatting is UTC, and an offset input re-formats in Z
form (instant-equal, not byte-equal) — the same decision
`gostd/time.ts` records for RFC3339.

*Gate.* db-contract round-trip: microsecond values, pre-1970,
far-future within PostgreSQL range, NULL vs zero; golden
parse/format table incl. offsets; ordering/equality at sub-
millisecond differences; DateStyle premise, infinity rejection,
BC/year-range and seconds-offset cases above.

## 13. D-18 — Redis availability per runtime; in-memory scope

**Decision.** Cache semantics are §6/gap G-08 exactly, including the
asymmetries: `TryLock` is `SetNX "locked"` with TTL and no owner
token or unlock, Redis `Clear()` is a no-op print while local
`Clear()` clears, the `incrWithTTL` Lua script is carried verbatim,
and a configured TLS CA replaces system roots. Availability:

| Runtime | local (in-memory) | redis | redis + Sentinel |
|---|---|---|---|
| Node.js | yes | yes | yes |
| Bun | yes | yes | yes |
| Vercel (Node functions) | yes | yes (TCP, connection-capped) | no |
| Workers | yes (per-isolate) | **no** | **no** |
| Supabase Edge | yes (per-instance) | **no** | **no** |

`CACHE_MODE=redis` (or Sentinel) on a runtime marked no **refuses
startup** with a clear error. It never silently falls back to local:
a silent fallback turns a shared-state deployment into per-instance
state without telling the operator, which is the fail-open shape
§12 forbids in authorization and which is equally wrong here.

In-memory scope, frozen: local cache is allowed only for
regenerable state — protocol/channel/app-config caches with
generation-key invalidation (gap G-09), deterministic rollout
computation, and rate limiting **only** where per-instance limiting
is the Go local-mode behavior the operator selected. State whose
correctness needs sharing — security-relevant global rate limits,
duplicate-publish prevention, job/retry state — lives in Postgres
or Redis, never in local memory, on every runtime (plan §4.3).
Manifest responses are never shared-cached (plan §4.3). Hit-rate
parity on serverless is not required and not claimed (gap G-09).

*Rationale, premises corrected (PR #5 review).* The original
premise — raw TCP unavailable on the edge runtimes — is wrong and
is withdrawn: Workers has the `cloudflare:sockets` `connect()` API
and Deno has `Deno.connect`, so a Redis wire client is *possible*
on both. The decision stands on narrower grounds: a Workers
socket cannot be created in global scope or shared across
requests, so every request would pay a fresh TCP+TLS+AUTH
handshake with no pooling; Sentinel additionally needs several
long-lived connections plus a pub/sub failover subscription,
which neither Workers' per-request sockets nor Supabase Edge's
ephemeral instances can hold; and a configured TLS CA replacing
system roots (§13 semantics) is not expressible through either
socket API's TLS options as documented. REST-shaped Redis proxies
remain rejected: they do not preserve Lua script, `SetNX`+TTL, or
Sentinel semantics. Vercel Sentinel is "no" on the same
long-lived-connection grounds — Node functions can open TCP (hence
redis yes), but instance freeze/thaw between invocations breaks
the Sentinel subscription and multiplies persistent connections
per warm instance. If a stage-6 spike proves a Redis-over-TCP
client preserving the §13 semantics on Workers or Supabase Edge
within request budgets, availability changes by amendment with
that measurement; until then local-only with loud refusal stands.
Go itself supports local mode as a first-class configuration, so
per-runtime availability is a deployment-shape difference,
recorded in the compatibility table, not a functional fork.

Refusal timing and probe semantics (amendment): on Node/Bun the
refusal happens during composition init, before readiness — the
process exits like a Go config fatal and never serves. Edge
runtimes have no startup phase to refuse in: refusal happens at
composition init on first invocation, readiness never flips, and
the probe shape is `/hc` 200 with `/ready` 503 (the boot shape) —
liveness stays green so the platform does not restart-loop the
function, readiness carries the misconfiguration signal, and the
error is logged once per isolate. That probe shape is a recorded
edge divergence from the Node/Bun exit.

*Rejected.* (a) Silent local fallback — above. (b) REST Redis
client on edge — semantics divergence (Lua, atomicity, error
shapes). (c) Requiring Redis everywhere — breaks the local-mode
deployments Go supports and the stateless shape. (d) In-memory
shared-state emulation across isolates — impossible honestly;
generation keys already make per-instance caches correct.

*Gate.* Conformance: cache interface suite (local + Redis where
available) incl. `TryLock`/`Incr` deadline-filling agreement between
implementations (gap G-08: rate limiting must not depend on
`CACHE_MODE`), Lua script behavior against Redis 6 semantics,
startup-refusal differential on Workers/Supabase Edge shapes,
TLS-CA-replaces-roots case.

*Amendment (stage-6 composition, 2027-01-01) — activation, not
availability change.* The table above is unchanged; the
composition root now connects it. Node/Bun wire the Redis socket
adapter with Sentinel allowed, Vercel wires the same adapter with
Sentinel refused, and cache construction pings Redis at boot, so a
configured-but-unreachable Redis fails composition instead of
degrading per request. Workers and Supabase Edge wire no adapter:
`CACHE_MODE=redis` there is the refusal above, enforced at
composition init before any bucket or database work. The
Workers/Supabase socket adapters in `platform/` stay unwired
pending a future availability amendment with its measurement.

## 14. Token cap adoption

**Decision.** The stage-3 measured cap proposal (stage3.md §4) is
adopted as the operating cap for stages 4–6, with the ledger format
and checkpoint rules in `docs/porting/token-ledger.md`:

- Translation (203-file population): **cap 9.0M tokens**.
- Stages 4–6 all-in: **cap 18M metered-equivalent tokens**,
  including opposite-family review, fix rounds, P0 test translation
  (plan §4.3 scope only — full test-population translation is
  outside this cap and needs its own decision), generators,
  platform, and glue.
- Checkpoint at **100 files or 4.5M translation tokens, whichever
  first**: re-fit grade rates from fan-out ledgers, re-estimate both
  caps including metered reviewer tokens, before spending the
  second half. Re-estimate again at stage-4 exit.
- Exceeding 12M all-in before core parity is demonstrably close
  triggers a scope/pace decision, not silent continuation.
- Quota bands unchanged: <40% normal allocation, 40–70% reserved
  for key work, ≥70% fan-out stops (stage3.md §5–6).

Accounting definitions (amendment, PR #5 review).
**Metered-equivalent** is defined, not a conversion: one
metered-equivalent token is one token as reported by the running
family's own session meter (input + output), summed across
families with no cross-family weighting; quota percentages are
recorded beside the counts and are never converted into tokens.
The pilot's measurement shortfall (stage3.md §2) must not recur
where measurement is possible: a row's token fields are either
metered (split, or a total where the meter reports only a total)
or the literal `unknown` with the reason in notes, and an
unknown-token row is incomplete and excluded from checkpoint
re-estimation until completed. Fields no meter exposes — the
four-way context composition, and quota before/after where the
operator did not read it — are optional recordings, not required
fields; requiring the unmeasurable only manufactures estimates.
`token-ledger.md` is normative for the row format, and
`scripts/porting/check-token-ledger.mjs` enforces it in CI.
Stage-4 actuals are recorded retroactively in
`docs/porting/ledger-stage4.tsv` with unknown values explicit.

## 15. Interface freeze rules

Frozen set: gostd home/API/import boundaries (D-20), marshal/decode
generator and output shape (D-21), async inventory (D-22), executor
interface and driver configuration (D-4), lock discipline (D-5),
router surface (D-6), shutdown scope (D-8), hashing paths (D-9),
queue semantics (D-10), bcrypt/X.509 shapes (D-11/D-12),
`timestamptz` representation (D-13), cache availability and
in-memory scope (D-18), plus the previously frozen error convention
(D-1) and clock contract (§8). Dependency stub shapes for
untranslated packages join the frozen set when the integrator lands
them (§6 stub contract); two shards inventing different shapes for
one dependency is a merge blocker.

Change procedure:

1. A frozen-interface change is proposed as an amendment to this
   document (decision, rationale, rejected alternative, gate),
   listing every caller/package affected. Implementers do not change
   frozen interfaces inside a translation batch, and do not paper
   over a mismatch with an adapter in a translated file.
2. The integrator lands the amendment first (interface + lint/judge
   updates), then dependent batches rebase onto it. The amendment
   commit references the measurement or judge failure that forced
   it; "cleaner" alone is not grounds during fan-out.
3. `PORTING.md`'s decision table is updated in the same change so
   the table never disagrees with this document.
4. Emergency exception: a security fix may land ahead of the
   amendment, with the amendment following in the same batch train
   and the deviation stated in the batch report.

## 16. Remaining gates (decision ≠ verification)

Nothing below reopens a decision; each is the proof obligation the
decision carries, with its stage.

| Gate | Decision | Stage |
|---|---|---|
| gostd lint boundary + golden tables on Node/Bun | D-20 | 4 |
| gostd unimplemented files, each lands golden-tested before its first caller: `bytes.ts`, `encoding_hex.ts`, `net_netip.ts`, `sort.ts`, `math.ts`, `path.ts`, `path_filepath.ts`, `regexp.ts`, `crypto_sha512.ts` | D-20, D-9 | 5 (before first use) |
| gostd unimplemented functions, same rule: `strings.split`, `strings` case mapping (`toLower`/`toUpper`), full SimpleFold table for `equalFold`, `strconvParseFloat`, strconv `formatFloat`, `fmt.errorf` + `%+v`/`%#v`/`%w`/width/precision, `net_url.parseQuery`, `time.parseDuration`/`formatDuration`, offset-preserving time forms | D-20 | 5 (before first use) |
| gostd recorded-divergence closure: encoding/json scanner error messages (with the D-21 raw-token scan), base64 truncated-group error offsets, strconv clamped-value-on-range-error if a caller needs it, unicode predicate full-table parity | D-20, D-21 | 5 |
| D-21 raw-token decode scan in gostd (duplicate-key merge, null no-op, slice-backing reuse, int64 precision) before the first generated decoder | D-21 | 5 |
| Cancellation pid identity per pooler (PgBouncer/Supavisor/Hyperdrive); degrade-to-connection-destroy recorded where unverifiable | D-4 | 6 |
| Mixed Go/TS boot migration contention (session vs xact lock, NO TRANSACTION window) | D-5 | 6 |
| Periodic single-fire under two TS schedulers; mixed-operation single-owner precondition check | D-10 | 5–6 |
| timestamptz DateStyle premise, infinity rejection, BC/year-range, seconds-offset parse cases | D-13 | 5 |
| Redis-over-TCP semantics spike on Workers/Supabase Edge (only reopens D-18 availability with a measurement) | D-18 | 6 |
| Generator golden + `--check` zero-diff in CI | D-21 | 4 |
| Async-inventory lint diff; floating-promise gate | D-22 | 4–5 |
| Hash golden vectors + mutation | D-9 | 4 |
| Routing-matrix differential | D-6 | 5 |
| bcrypt cross-verify; X.509 parsed-field + cross-parse | D-11, D-12 | 5 |
| db-contract: type/error matrices, xact-lock contention, job cases (direct + PgBouncer) | D-4, D-5, D-10, D-13 | 5 |
| Real poolers: Hyperdrive + Supavisor paths, cancellation to backend, prepared statements under churn, read-after-write, pool exhaustion | D-4 | 6 |
| Mixed Go/TS shared database incl. queue both directions | D-10, plan §4.6 | 6 |
| Edge conformance: streaming/hash CPU+memory, bcrypt CPU, RSA keygen timing, cache startup refusal, signed manifest on hosted runtimes + real devices | D-9, D-11, D-12, D-18 | 6 |
| Graceful-shutdown divergence cases | D-8 | 6 |
| Token checkpoint re-estimate (100 files / 4.5M), stage-4-exit re-estimate | §14 | 4–5 |
| Fail-closed differential fixtures (restricted API key, protected branch, Go-written rows) | D-17 (policy already decided) | 5–6 |
| bzip2 codec choice (gap G-17) — **not decided here**; blocks only the bsdiff generation path, which is runner-hosted | — | before bsdiff fan-out |

Explicitly still unproven after this freeze, carried from stage3.md
§7: service/keyStore logic (pilot ran on glue), hosted/device
behavior, history-import memory at scale, Go↔TS sealed-key
cross-verify. The freeze removes interface indecision as a fan-out
blocker; it does not upgrade any local result into a release-gate
pass.
