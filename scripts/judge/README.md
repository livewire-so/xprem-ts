# Judge harness (stage 1: judge-first; stage 11: port-connected)

Machine judge for the TypeScript port, built before translation starts.
No external dependencies beyond the repo's pinned `pg` driver (live
judge TS server and fault sequences): Node 24 or Bun standard library
otherwise.

Since stage 11 the golden vectors execute against the **ported
TypeScript modules** (`lib/ported.mjs` imports them directly:
bucketing, signing, and the Go-JSON encoder primitives composed the
way generated marshal functions compose them). The reference
implementation (`lib/reference.mjs`) is a cross-check oracle, not the
subject. Shapes with no port counterpart are reported as excluded
checks with reasons, never as passes: the uint64 boundary conversion
(no exported port function; pinned via named/bulk bucket values and
the fuzz differential), `escapeHTML=false` (no port call site), and
invalid-UTF-8 map keys (not representable as JS string keys).

## The three layers (and failure categories)

Every gate is judged in three separate layers, because passing one does not
imply the others. Black-box diffs are reported under exactly these
categories, with per-category counts:

1. **Behavioural equivalence with the Go original** (`differential`).
   Golden vectors (bucketing, signing, Go JSON encoding) and black-box
   differential runs (same request sequence to the Go server and to the
   port, byte-level comparison). Two implementations making the same
   mistake pass this layer, which is why the other two exist.
2. **Expo protocol conformance** (`protocol`). Absolute assertions that do
   not depend on the Go original, checked on **each side independently**:
   every black-box case carries `expectStatus` plus an `expect` block
   (required headers with exact values or patterns, forbidden headers,
   body kind/shape, multipart part count/names/header sequence,
   directive/update identity). Both targets returning the same wrong
   answer is a protocol failure, never a pass. A case without absolute
   expectations is rejected by fixture validation.
3. **Security / operational invariants** (`invariant`). Signature
   presence/absence, expected `keyid`, cryptographic verification under
   the registry key for `(appId, keyid)`, and the cross-key negative (the
   signature must not verify under any other registered key for the app);
   empty `EAS-Client-ID` is never inside a rollout; a tampered signed body
   never verifies; a missing differential target or registry key is
   reported as NOT RUN, never as a pass or a skip; the fixture signing
   keys are test-only and treated as public.

Fixture integrity cuts across all three: every fixture has a version,
required case IDs, minimum cardinalities, unique IDs, and dimension checks
(`lib/fixture-integrity.mjs`). Removing the bulk devices, a uint64
boundary, a signing key, or any required case turns the harness red (or
NOT RUN) instead of leaving it green with less coverage. Each required
black-box case additionally carries a pinned request+assertion fingerprint
(canonical-JSON SHA-256): replacing a case with a weaker one under the
same ID (e.g. `manifest-v1-android` swapped for the health check) is
rejected, so coverage cannot be lost silently. Changing a case
deliberately means updating its fingerprint in the same reviewed diff.
The contract is also enforced at the runner's execution boundary:
programmatic `runBlackbox` inputs must be the frozen sequence exactly
(IDs in frozen order, per-case fingerprints under the declared
substitutions), so replacing cases in code is rejected the same way;
intentional mutations go through the explicit `testOnlyMutatedCases`
option used by negative controls, never through a judging run.

## Running

```sh
node scripts/judge/run.mjs            # golden (port + reference) + mutation self-check
bun  scripts/judge/run.mjs            # same, under Bun
node scripts/judge/fuzz.mjs           # property fuzz of the ported pure functions
bun  scripts/judge/fuzz.mjs           # same, under Bun (deterministic seed)
node scripts/judge/source-mutations.mjs  # mutate port source copies, require red
bun  scripts/judge/source-mutations.mjs
node scripts/judge/blackbox-selftest.mjs   # runner self-test, local throwaway servers
bun  scripts/judge/blackbox-selftest.mjs
node scripts/judge/blackbox.mjs --a http://localhost:3000 --b http://localhost:3001 \
    --key-registry keys.json
JUDGE_A_URL=... JUDGE_B_URL=... JUDGE_KEY_REGISTRY_JSON='[...]' \
    node scripts/judge/blackbox.mjs
node scripts/judge/generate-fixtures.mjs           # deterministic regen
node scripts/judge/generate-fixtures.mjs --check   # verify, write nothing
node scripts/judge/generate-fixtures.mjs --rotate-keys  # mint NEW signing keys
# Live judge (Go oracle + TS server + Postgres; see "Live judge" below).
# The reference server is a prebuilt oracle binary supplied by the
# caller; live.mjs never builds server source and is NOT RUN without it:
JUDGE_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/judge_admin?sslmode=disable \
JUDGE_ORACLE_BIN=/path/to/reference-api \
    node scripts/judge/live.mjs
# Stateful sequences create their own owned database from the admin URL:
JUDGE_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/judge_admin?sslmode=disable \
    go test ./scripts/judge/stateful/ -count=1 -v
```

`run.mjs` exits 0 only when the port passes every golden check that has
a port counterpart, the reference passes every check, **and** every
mutation of the ported subject is detected. `fuzz.mjs` is deterministic
(default seed/scale are what CI runs; `--seed`/`--scale`/`--section`
explore adversarially, and a failure at any seed is a real failure).
`source-mutations.mjs` exits 0 only when every mutated port source copy
is detected and every unmutated control stays green. `blackbox.mjs` exit codes: `0` identical and conforming,
`1` differences, `2` NOT RUN (missing target, missing registry key, or
fixture-integrity failure), `3` target unreachable.

The key registry is a JSON array of
`{"appId": "...", "keyid": "main", "publicKeyPem": "-----BEGIN ..."}` entries
(`publicKeyPath` also accepted). `--public-key <file>` is a shorthand that
registers one key as `(appId, "main")` only; it never stands in for another
keyid, and a case whose cross-key check has no second registered key is
NOT RUN.

Starting servers is out of scope for the runner itself; `live.mjs` (below)
boots them. The seed contract is recorded in `fixtures/blackbox-cases.json`:
same app/channel/branch, a normal update for the runtime on both
platforms, **two signing keys** (`main` and `secondary`), branch surfing
enabled on the channel, and no legacy app-id fallback
(`EXPO_APP_ID` unset or `SKIP_LEGACY_APP_ID_FALLBACK=true`). Two further
channels carry the rollout/surfing cases without disturbing that plain
channel: `rollout` (mapped to the same branch, active 50% channel rollout
to the second branch, rollout-row UUID
`55555555-5555-4555-8555-555555555555` fixed as the known bucketing salt,
boundary client ids bucketing to 0.4999990280... in and 0.5000002312...
out, surfing disabled) and `surf-blocked` (same mapping, surfing
disabled). Seed values are
substituted from `JUDGE_APP_ID`, `JUDGE_CHANNEL`, `JUDGE_RUNTIME`,
`JUDGE_CLIENT_ID`, `JUDGE_BRANCH`, `JUDGE_MAIN_KEY_ID`,
`JUDGE_SECONDARY_KEY_ID` (defaults in the fixture).

## Live judge (stage-1 gates 1-2, stage-11 port gates)

`live.mjs` plus `stateful/` close the two stage-1 gates that need a real
server. CI runs both in the `live-judge` job of
`.github/workflows/judge.yml` (Go 1.26 + Postgres 16 service container).
With no option, `live.mjs` runs everything: gate 1 Go-vs-Go x2, gate 1
Go-vs-TS x2 (the port as side B, `node cmd/api/main.ts`), sequence 3
against both servers, and the TS fault sequences. `--gate1`,
`--gate1-ts`, `--seq3`, `--seq3-ts`, `--fault-ts` select subsets.

**Go-vs-TS black-box.** Identical seeding and absolute assertions as
Go-vs-Go; the 32 cases must pass differentially and per side, twice
from fresh state with identical per-case results. The one legitimate
post-boot state divergence is shape-checked, not ignored: the Go
server's River job queue writes leader/queue bookkeeping rows at boot
and the port does not use River tables, so those two tables must be
exactly Go-side rows vs TS-side empty while every other table and
bucket object is identical.

**TS fault sequences** (`--fault-ts`). Staged-publish failure
retention over HTTP (stateful sequence 2's first failure point): a
directory where the accepted `expoConfig.json` belongs makes
`markUpdateAsUploaded` fail with 500; the staged upload must survive
byte-identical, the update stays unchecked and invisible, and the
retry after removing the fault publishes the same staged upload.
Channel-rollout promotion rollback (stateful sequence 1) is driven at
the service level — the ported `RolloutService` over the ported
Postgres repository, as the Go suite drives the Go service — because
in DB-mode community deployments the permission-gated dashboard route
refuses every principal by design (D-17), so HTTP cannot reach the
promotion transaction. A trigger fails the rollout-row delete after
the repoint executed; state must be identical to before, and the
retry must delete the rollout row and repoint only `channels.branch_id`.

**Gate 1 — seeded Go-vs-Go black-box.** `seed/` (Go, over `livekit/`)
migrates and seeds a fresh database and local bucket directory
deterministically: fixed app/channel/branch/runtime, checked updates for
both platforms on the mapped branch and a second surfable branch (fixed
row ids, UUIDs, row timestamps), the fixture signing keys sealed through
the production `keyStore` path (`main` + `secondary`), CAS blobs and
update-folder config files with fixed object timestamps (manifest
`createdAt` derives from `metadata.json` mtime), a fixed bucket instance
id and migration ledger, and API keys with known test-only plaintexts.
`live.mjs` seeds two independent sides into databases it creates
exclusively (an existing database is a hard failure; only the ownership
token from creation may drop it, so the judge can never seed into or
destroy a database it did not create in this run). It proves the seeds
match — DB rows after normalizing only shape-checked seed-volatile values
(sealed signing keys are compared by the SHA-256 of their *decrypted*
PEMs, pinned to the fixture keys; the first-admin UUID/bcrypt/timestamps
and job-queue leader bookkeeping are marker-replaced only when they have
the expected shape, everything else compares byte for byte, with >2^53
integers carried exactly); bucket objects exactly, nanosecond mtimes as
decimal strings included — boots two server processes with a fixed public
`BASE_URL` (`http://judge.invalid:3000`, deliberately unresolvable),
isolated per-process caches (`CACHE_MODE=local` forced, inherited cache
configuration stripped), telemetry and device check-in recording disabled
(supported deployment switches; wire behaviour unchanged), proves the
post-boot state still matches, and runs the frozen 32-case sequence. The
absolute assertions pin the seeded identity itself (per-platform update
UUID, launch/asset hash+key+URL, branch-list membership), response
headers are compared as raw ordered field lists (multiplicity exact, no
fetch merging), signatures must be canonical base64 before verification,
and a JSON `null` manifest/directive is a protocol failure, never a
skipped shape check. The whole cycle then repeats from fresh state and
per-case results (verdict, HTTP status, and a fingerprint over status +
headers + framing-normalized body per side) must be identical across
runs.
First live run 2026-12-31: 24/24 both cycles (the then-current sequence),
identical results; every
absolute expectation derived from handler code matched the live server
(405 empty body, 204 headers, mux 404, duplicate part `content-type`,
signature keyids). One expectation was tightened from live evidence: the
204 case now pins `Content-Type: text/plain; charset=utf-8`, which
`http.Error` sets before `WriteHeader(204)` and net/http keeps while
suppressing the body.

**Gate 2 — stateful sequences with negative controls.** DB rows and bucket
objects are compared per step.

1. *Rollout promotion failure rolls back* (`stateful/`): channel rollout
   promotion repoints the channel and deletes the rollout row in one
   transaction; a trigger fails the delete after the repoint executed and
   the state must be byte-identical to before. The per-update rollout
   finish (100%) is judged the same way with the failure injected on
   *each* platform row in turn (the production UPDATE has no guaranteed
   row order), and the retry outcome is asserted row by row: only
   `rollout_percentage` clears, `checked_at`/`control_update_id` and every
   other table (including `runtime_versions`) are retained exactly.
   Negative control: a simulated partial promotion must be detected by
   the same comparison.
2. *Transient publish failures retain the staged upload* (`stateful/`):
   uploads sit only under `.uploads/` exactly as upload URLs leave them.
   Two failure points are judged separately: a directory where the
   accepted `expoConfig.json` belongs makes `AcceptUploads` fail before
   verification (direct verification of the same state is classified
   `ErrExpoConfigUnreadable`, and the service error must not masquerade
   as a verification outcome); and a staged launch blob that cannot be
   promoted makes verification fail *after* acceptance succeeded, where
   the service must surface `ErrBlobVerificationUnavailable` and keep
   the upload folder instead of deleting it. In both, the staged
   objects must survive byte-identical, the update must stay invisible
   through the real manifest-serving read (`GetLatestUpdateForClient`
   over the cached rollout query, cached and uncached), and the retry
   must publish the same staged upload, invalidate the cached envelope,
   and land in exactly the expected final DB/bucket state. Negative
   control: prematurely checking the update (scoped by the composite
   `(branch_id, id)` key, with a same-id decoy row on another branch
   that must stay untouched) must become visible through the same
   serving read.
3. *Unauthorized publish, zero side effects* (`live.mjs`): every publish
   route (`requestUploadUrl`, `markUpdateAsUploaded`, `rollback`,
   `republish`, `uploadLocalFile`) crossed with every bad credential
   (none, wrong, revoked, cross-app, valid-key-on-other-app-path) answers
   401, each attempt bracketed by its own snapshot so compensating side
   effects cannot cancel out. A valid key with a garbage upload token
   answers 403 (the route guard cannot resolve a branch from the token)
   and may change exactly one field of exactly one row — its own
   `last_used_at` — checked field by field. Negative controls: clearing
   another key's `revoked_at` or mutating a bucket object in the snapshot
   must be detected and rejected; the authorized publish must create
   exactly the expected unchecked row, staged objects, final config/CAS
   objects and served manifest identity (parsed, exact — an auth touch
   alone passes none of it); each mutated black-box expectation and the
   swapped key registry must turn the runner red individually.

**Clean-room oracle.** The reference Go server the live judge boots is a
prebuilt binary of the unmodified upstream pin (`UPSTREAM.md`). In CI a
separate `oracle-build` job is the only job that checks out that commit;
it builds the binary and hands it to the `live-judge` job as an artifact,
so the judge job contains no upstream source and builds no server
source. Locally the caller supplies the binary via `JUDGE_ORACLE_BIN`
(alias `JUDGE_SERVER_BIN`; `JUDGE_UPSTREAM_DIR` may name a directory
already containing a prebuilt `api`). Without an executable oracle
binary `live.mjs` is NOT RUN (exit 2) — there is no build-from-source
fallback, from an upstream checkout or from this tree. The oracle is a
test reference only, never a distribution artifact, and no port code is
derived from building or running it. The seed tool
(`scripts/judge/seed`) is this repo's own test-fixture code and may be
built by the harness.

Database ownership: every judge database is created exclusively by its
run (an existing database is a hard failure), stamped with a random
ownership token, identity-checked (`current_database()`) before any
mutation, and dropped only when the token still matches immediately
before the drop. Admin URLs carrying `dbname`/`database` query
parameters — which pgx would apply over the path database — are refused.
The stateful suite likewise creates its own owned database from
`JUDGE_PG_ADMIN_URL`; it never mutates a pre-existing `TEST_DATABASE_URL`
database.

Limits: local bucket storage only (S3/GCS/Azure object semantics are not
judged here); the sourcemap verification-unavailable sentinel is not
exercised (the expoConfig and blob variants are); device
telemetry/check-in writes are disabled, so their side effects are out of
scope; the authorized-publish control rewrites only the origin of minted
upload URLs (they are minted under the fixed public `BASE_URL`).

## What is pinned

### Rollout bucketing — `fixtures/rollout.json`

Mirrors `internal/rollout/bucketing.go` exactly:

```go
sum := sha256.Sum256([]byte(clientID + ":" + salt))
bucket := float64(binary.BigEndian.Uint64(sum[:8])) / float64(math.MaxUint64)
inBucket := bucket < float64(percentage)/100   // strict, percentage not clamped
```

Empty `clientID` returns `1.0`. Channel rollout salt is the rollout row
UUID; update rollout salt is `update:<app>:<branch>:<runtime>:<updateId>`
(`UpdateSalt`), where `<updateId>` is the **decimal int64 row id**
(`strconv.FormatInt(row.ID, 10)` in the repositories, e.g.
`17672256000001`), not the update UUID. The reference implementation
extracts the uint64 with `BigInt` and only then converts to a double,
reproducing Go's conversion order (`float64(math.MaxUint64)` is exactly
2^64), and keeps the row id a string end to end.

Pinned consequences, some surprising:

- Threshold equality is **out** (`<`, not `<=`); bucket exactly `0.5` is out
  at 50%, in at 51%.
- A hash that rounds up to 2^64 yields bucket exactly `1.0` for a non-empty
  client, so it is out even at 100% (the Go doc comment claims `[0, 1)`;
  the arithmetic does not quite deliver that).
- Percentage is not clamped: 0% admits nobody, 101% admits everybody
  including the empty client.
- `("a:b", "c")` and `("a", "b:c")` hash the same input and share a bucket.
- Update ids above 2^53 (`9007199254740993`, int64 max) stay exact;
  routing one through a JS `Number` rounds it and salts a different cohort
  (pinned by cases and by the `update-salt-id-via-number` mutation).

Coverage: 15 named cases (empty/Unicode/whitespace/colon/long IDs, both salt
kinds), 11 uint64 boundary values (0, 2^53±rounding, just below/at/above
1/2, near-max rounding to 1.0, max), update-salt derivation (decimal row
ids, including >2^53), and 2,000 deterministic devices × 2 salts with exact
bucket values and per-device assignment masks at 1/10/30/50/90/99%.
Assignment must match device-for-device; a distribution check is not a
substitute.

### Signing — `fixtures/signing.json`

Mirrors `internal/crypto/crypto.go` `SignRSASHA256`: private key PEM parsed
as PKCS#1 then PKCS#8, SHA-256 over the raw data bytes, RSA PKCS#1 v1.5
(deterministic, so a golden signature value exists), base64 StdEncoding
output. `GenerateRSAKeyPair` emits 2048-bit keys (PKCS#1 private, SPKI
public); the fixture carries PKCS#1 and PKCS#8 encodings of each
**test-only** key (WebCrypto imports PKCS#8 only) plus the SPKI public key.

There are **two** keys (`main`, `secondary`). With one key, an
implementation that ignores the key argument — or the requested `keyid` —
and always signs/verifies with the one key it has is indistinguishable from
a correct one. Seven fixed bodies (manifest-shaped JSON, directives, empty,
Unicode, binary, 100 KB) each check, per key: node:crypto signature from
both PEM encodings equals that key's golden value, WebCrypto
`RSASSA-PKCS1-v1_5`/SHA-256 signature equals it, both stacks verify it,
both reject a one-byte tamper, and **neither stack verifies it under the
other key** (cross-key negative). In the manifest path
(`internal/services/expo_protocol_service.go`) the signed bytes are exactly
the `json.Marshal` output served in the multipart part, with part header
`expo-signature: sig="<base64>", keyid="<id>"`; the black-box cases request
each keyid in turn and assert the label, verification under the registry
key for `(appId, keyid)`, and the cross-key negative per side.

### Go JSON encoding — `fixtures/go-json.json`

Hand-authored expected bytes for `encoding/json` Marshal semantics (HTML
escaping on, as in every `json.Marshal` call in the MIT tree; no
`SetEscapeHTML(false)` exists there today). The tagged fixture model
expresses what JS cannot distinguish:

| Fixture shape | Go meaning |
| --- | --- |
| `{"$type":"struct","fields":[[name,value],["x",v,"omitempty"]]}` | struct, declaration order (embedded fields listed promoted, in place) |
| `{"$type":"nilSlice"}` / `{"$type":"nilMap"}` / `{"$type":"nilBytes"}` | nil slice/map/`[]byte` → `null` |
| `[]`, `{"$type":"map","entries":[]}`, `{"$type":"bytes","bytes":[]}` | empty non-nil → `[]` / `{}` / `""` |
| `{"$type":"bytes","bytes":[...]}` | `[]byte` → base64 StdEncoding |
| `{"$type":"map","entries":[[k,v],...]}` | map; keys sort by rendered string in byte order (integer keys stringified first: `-1, 10, 2`) |
| `{"$type":"int64Key","value":"..."}` as a map key | int64 map key, exact beyond 2^53 |
| `{"$type":"ptr","value":v}` | non-nil pointer (never `omitempty`-empty, even to a zero) |
| `{"$type":"raw","json":"..."}` | `json.RawMessage`: compacted, HTML-escaped, number literals preserved; nil → `null`, **empty non-nil → Marshal error** |
| `{"$type":"int64"/"uint64"/"durationNs","value":"..."}` | exact integer digits beyond 2^53 (`time.Duration` is its ns count) |
| `{"$type":"float","value":"1e21"}` | float64 formatting (`f` for 1e-6 ≤ \|x\| < 1e21, else cleaned `e`; `-0` keeps sign; NaN/Inf error) |
| `{"$type":"float32","value":"0.1"}` | float32 shortest round-trip |
| `{"$type":"stringBytes","bytes":[...]}` | Go string as raw bytes; each invalid UTF-8 byte → the escape `\ufffd` |
| `{"$type":"stringCodeUnits","units":[...]}` | JS string by UTF-16 code units (lone surrogates) |

Also pinned: `<>&` → `\u003c\u003e\u0026`, U+2028/U+2029 escaping, `\n\r\t`
short escapes including `\b`/`\f` (Go 1.26, verified in CI), raw DEL,
raw non-ASCII, astral map keys in UTF-8 byte order (U+E000 before
U+10000, unlike JS UTF-16 order), malformed multibyte sequences replaced
byte by byte (truncated, overlong, surrogate halves), a BOM preserved raw
(a lossy `TextDecoder` would strip it and collapse malformed sequences —
the reference encoder scans bytes the way Go does instead),
`Encoder.Encode` trailing newline (`options.newline`).

`gocheck` marshals the equivalent Go type for **every** case and compares
bytes; a fixture case with no registered Go value (or vice versa) fails.
The one deliberate exclusion, named in the test, is
`string-lone-surrogates`: a lone UTF-16 surrogate is a JS-string state
with no Go string equivalent, and the invalid-UTF-8 byte cases cover the
Go side of that rule. That case is JS-reference-only.

### Black-box differential — `fixtures/blackbox-cases.json`

32 cases: `/hc`, `/ready`, `/manifest` (protocol v0/v1, iOS/Android, no
client ID, expect-signature for **both** keyids, unknown signing key,
runtime mismatch as v1 directive and as v0 204, unknown channel,
missing/invalid headers, query-parameter fallback, wrong method, active
channel-rollout boundary in/out/no-client, surf honoured, surf refused
by echoed block token and by failed-update report, surf-blocked channel),
`/branch_lists` (valid, `all=1`, missing channel, invalid platform,
surf-blocked channel), unknown route. The eight rollout/surfing cases
(fixture version 3) are derived from `branch_rules.go`,
`branch_surf_block.go`, `header_dictionary.go` and the seeded preview
identity, and are pinned by the self-test's flip-rollout /
ignore-surf-block mutations. The extended seed itself is verified: two
independently seeded Postgres databases produce identical seed
summaries and identical normalized DB/bucket snapshots, including the
rollout and surf-blocked channel rows and the fixed-UUID rollout row
(2026-12-31). The HTTP expectations are live-verified: the 32-case sequence passes
`live.mjs` Go-vs-Go and, since stage 11, Go-vs-TS (32/32 both cycles),
so a mismatch is a port result, not a fixture question. Header/status/body expectations follow
`internal/handlers/manifest_handler.go` and `branch_list_handler.go`,
`internal/services/expo_protocol_service.go` (`writeResponse` /
`putRawResponse`: protocol/sfv/cache headers, `expo-manifest-filters` only
on update responses, single part, part header sequence
`Content-Disposition`, `Content-Type`, `content-type` — the duplicate is
real — then `expo-signature` when signed), and
`internal/router/routes_client.go` / `routes_infra.go` (`/hc` is 200 with
an empty body). Error bodies are asserted exactly, per side.

## Normalization rules (complete list)

Normalization is deliberately minimal; anything not listed is compared
byte-for-byte.

- Multipart `boundary` parameter **in the `content-type` header** →
  placeholder, and the boundary in the multipart **framing** is consumed
  by parsing parts. Boundary values themselves are never compared, and a
  boundary string appearing inside a part body is body content, compared
  verbatim — substitution never touches body bytes.
- Header names are lowercased for response-header comparison (HTTP field
  names are case-insensitive). Values are compared exactly after trimming
  HTTP optional whitespace (SP/HTAB only — a trailing NBSP is part of the
  value): internal whitespace is **never collapsed**, inside quoted
  strings or anywhere else (`branch="a  b"` ≠ `branch="a b"`). **Every**
  non-volatile response header is compared, listed or not — an unexpected
  application header on one side is a differential diff. Volatile
  transport headers (`date`, `content-length`, `connection`,
  `keep-alive`, `transfer-encoding`) are excluded from the differential
  comparison (absolute expectations may still assert e.g.
  `content-length: 0` per side). The runner speaks raw HTTP
  (`node:http`), so repeated response fields are observed as an ordered
  list with multiplicity exact — two `x-d4` fields are not one
  comma-joined field; part headers are likewise parsed from raw bytes
  with full multiplicity and order. Each request carries an absolute
  deadline: a trickling response cannot hold the judge past it.
- Multipart framing is strict: the body must start with `--boundary` CRLF,
  part headers are CRLF lines (no folding, no bare LF), duplicates are
  preserved as an ordered list with raw values, and the closing delimiter
  must be exactly `--boundary--` CRLF at end of body. LF-only framing,
  preambles, truncated closing delimiters, and epilogues are protocol
  failures. Part count, names, header sequence, and body bytes are
  compared differentially and asserted absolutely.
- `expo-signature` is **never normalized**: compared byte-for-byte between
  sides (deterministic PKCS#1 v1.5, same key and body ⇒ identical), and
  per side the `keyid` must equal the expected one, the signature must
  verify under the registry key for `(appId, keyid)`, and must not verify
  under any other registered key for the app. A case may set
  `"signatureMode": "verify-only"` to skip byte equality (key-rotation
  scenarios where the two sides legitimately hold different keys); the
  absolute and invariant checks still apply. No frozen case uses it.
- `bodyNormalizations` (per case, regex replace) defaults to **none** and
  is forbidden in the frozen fixture by validation. Add one only for a
  value that is nondeterministic by design (e.g. a request ID echoed in an
  error body), never for manifest IDs, timestamps, or signatures — with
  identical seed data those must match exactly. Normalizations never apply
  to the bytes used for signature verification.

## Mutation self-verification

`lib/mutations.mjs` breaks one rule at a time in the **ported subject**
(wrappers around `lib/ported.mjs`) and requires the golden judge to go
red; an undetected mutation fails `run.mjs`. Each mutation runs only
the suite that pins its rule and stops at the first red check.

`lib/source-mutations.mjs` goes one level deeper: it copies a port
source file, applies one textual mutation (hash separator, comparator,
endianness, signing hash, JSON escape/threshold/map sort, header
dictionary sort/escape/bound, SFV key case, empty-keyid fail-open,
failed-id cap, UUID casing, branch-pattern anchor overlap), imports
the mutated module with its relative imports rewritten to the original
tree, and requires the golden judge or the fuzz harness pointed at
that module to go red. An unmutated copy runs the same detection first
as a control. A mutation whose find string no longer occurs exactly
once fails the harness — re-aim it, never drop it silently.

`lib/fuzz.mjs` explores around the fixed vectors with a deterministic
seeded PRNG: bucketing vs the reference formula (monotonicity, range,
unclamped percentages, >2^53 salt ids), JSON encoding vs the reference
encoder (generated values, floats from raw bit patterns in both
widths, notation thresholds, RawMessage, integer ranges), SFV
dictionary round-trips and fail-closed keyid negotiation on garbage,
header-dictionary encode/parse round-trips, failed-id list invariants,
branch-pattern matching vs an independent DP glob oracle, and signing
random bodies against the reference signature with tamper/cross-key
negatives. Fuzzing found reference-encoder bugs (float32
overflow/underflow, and the shortest-decimal tie choice), fixed in
`lib/reference.mjs` and pinned in the `float32-format` golden case;
the port already matched Go in both. Current mutations (18): salt separator `:`→`|`,
comparator `<`→`<=`, empty client admitted, uint64→float conversion via
top-53-bits, little-endian uint64, update-salt row id via `Number`
(>2^53 rounding), one signed byte flipped, RSA-PSS instead of PKCS#1 v1.5,
signing key argument ignored, verify key argument ignored, JSON HTML
escaping omitted, nil slice/map as empty, map keys unsorted, integer map
keys sorted numerically, astral map keys sorted by UTF-16 code units,
invalid UTF-8 as raw U+FFFD, `\b`/`\f` short escapes, empty RawMessage as
null.

The black-box self-test additionally runs variant servers as mutations of
the wire behaviour (both sides wrong the same way, framing abuse, key
selection ignored, wrong keyid label, unexpected headers, fixture
shrinkage) and requires each to be detected in the right category.

## Adding cases

- **Bucketing/signing:** add the input to `generate-fixtures.mjs`,
  regenerate deterministically, add the case ID to
  `lib/fixture-integrity.mjs`, and review the fixture diff like a spec
  change. Never regenerate to make a failing port pass. Key rotation is a
  separate, explicit operation (`--rotate-keys`); ordinary regeneration
  re-signs with the existing keys and is byte-identical when nothing
  changed (`--check` verifies).
- **Go JSON:** hand-write the case and its expected bytes in
  `fixtures/go-json.json` from Go semantics; do not generate expected values
  from the JS encoder. Register the equivalent Go type in `gocheck` (or
  name the exclusion there and here), and add the ID to fixture integrity.
- **Black-box:** append a case to `fixtures/blackbox-cases.json` with
  `id`, `request`, `expectStatus`, and a full `expect` block (required and
  forbidden headers, body kind/shape, part names/headers, signature
  requirement with keyid) derived from the Go handler, and add the ID to
  fixture integrity. Keep the sequence deterministic: no case may depend
  on wall-clock time, randomness, or state created by an earlier case
  unless both targets start from the same seed and the dependency is the
  point of the case.
- **Mutation:** when a new rule is pinned, add the mutation that breaks it.
  A rule without a mutation is assumed unpinned.

`generate-fixtures.mjs` recomputes `rollout.json` from the reference
implementation and re-signs `signing.json` with the existing keys. That is
circular by construction: fixtures become an oracle only once CI has
confirmed them against Go (next section). Hand-derived boundary facts are
asserted inside the generator so a reference change cannot silently move
them.

## CI cross-checks

The following run in CI (GitHub Actions, Go 1.26 + Postgres 16) before
these fixtures are treated as ground truth:

1. **Rollout:** `gocheck` reads `fixtures/rollout.json` and asserts
   `rollout.Bucket`/`InBucket`/`UpdateSalt` reproduce every named,
   update-salt, and bulk value device-for-device, and recomputes **every
   uint64 boundary** as `float64(u)/float64(math.MaxUint64)` with its
   in-bucket thresholds. Cardinality minimums are asserted there too.
2. **Signing:** `gocheck` asserts Go `crypto.SignRSASHA256` with each
   fixture key's PKCS#1 and PKCS#8 PEMs reproduces every golden signature,
   `rsa.VerifyPKCS1v15` accepts each under its own key, and rejects it
   under the other key.
3. **Go JSON:** `gocheck` marshals the equivalent Go type for every
   `go-json.json` case (struct/map/slice/`[]byte`/`json.RawMessage`/float
   widths/invalid-UTF-8 strings/astral and integer keys) and compares
   bytes, including expected Marshal errors. Sole exclusion:
   `string-lone-surrogates` (JS-only state, see above).
4. **Black-box:** `live.mjs` boots the Go oracle and the TS server on
   identically seeded Postgres fixture databases and runs the frozen
   32-case sequence Go-vs-TS twice (identical per-case results), in
   addition to the original Go-vs-Go determinism proof, sequence 3
   against both servers, and the TS fault sequences. The judge job
   also runs the golden/fuzz/source-mutation harnesses under Node and
   Bun.

## Files

| Path | Role |
| --- | --- |
| `run.mjs` | Entry point: golden (port + reference) + mutations |
| `fuzz.mjs` | Entry point: property fuzz of ported pure functions |
| `source-mutations.mjs` | Entry point: source-level mutation testing |
| `lib/ported.mjs` | Ported-subject adapter (imports the TS port) |
| `lib/reference.mjs` | Reference bucketing / signing / Go-JSON encoder (oracle) |
| `lib/golden.mjs` | Golden checks against fixtures, per subject |
| `lib/mutations.mjs` | Wrapper mutations of the ported subject |
| `lib/fuzz.mjs` | Seeded property/fuzz sections and oracles |
| `lib/source-mutations.mjs` | Textual port-source mutations + controls |
| `lib/fixture-integrity.mjs` | Fixture versions, required IDs, cardinalities |
| `blackbox.mjs` | Differential + protocol + invariant runner (library + CLI) |
| `blackbox-selftest.mjs` | Runner self-test on throwaway local servers |
| `generate-fixtures.mjs` | Deterministic regen / `--check` / `--rotate-keys` |
| `gocheck/judge_golden_test.go` | Go cross-check of all golden fixtures |
| `live.mjs` | Live judge: gate-1 Go-vs-Go/Go-vs-TS x2, sequence 3 Go+TS, TS fault sequences |
| `livekit/livekit.go` | Deterministic seed + DB/bucket snapshot comparison (Go) |
| `livekit/livekit_test.go` | Seed-normalization / DB-ownership unit proofs |
| `seed/main.go` | Seed/snapshot CLI driven by `live.mjs` |
| `stateful/stateful_test.go` | Gate-2 sequences 1-2 against real Postgres + bucket |
| `fixtures/*.json` | Frozen golden vectors and differential cases |
