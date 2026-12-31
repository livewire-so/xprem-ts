# Judge harness (stage 1: judge-first)

Machine judge for the TypeScript port, built before translation starts.
No external dependencies: Node 24 or Bun standard library only.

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
NOT RUN) instead of leaving it green with less coverage.

## Running

```sh
node scripts/judge/run.mjs            # golden vectors + mutation self-check
bun  scripts/judge/run.mjs            # same, under Bun
node scripts/judge/blackbox-selftest.mjs   # runner self-test, local throwaway servers
bun  scripts/judge/blackbox-selftest.mjs
node scripts/judge/blackbox.mjs --a http://localhost:3000 --b http://localhost:3001 \
    --key-registry keys.json
JUDGE_A_URL=... JUDGE_B_URL=... JUDGE_KEY_REGISTRY_JSON='[...]' \
    node scripts/judge/blackbox.mjs
node scripts/judge/generate-fixtures.mjs           # deterministic regen
node scripts/judge/generate-fixtures.mjs --check   # verify, write nothing
node scripts/judge/generate-fixtures.mjs --rotate-keys  # mint NEW signing keys
```

`run.mjs` exits 0 only when every golden check passes **and** every mutation
is detected. `blackbox.mjs` exit codes: `0` identical and conforming,
`1` differences, `2` NOT RUN (missing target, missing registry key, or
fixture-integrity failure), `3` target unreachable.

The key registry is a JSON array of
`{"appId": "...", "keyid": "main", "publicKeyPem": "-----BEGIN ..."}` entries
(`publicKeyPath` also accepted). `--public-key <file>` is a shorthand that
registers one key as `(appId, "main")` only; it never stands in for another
keyid, and a case whose cross-key check has no second registered key is
NOT RUN.

Starting servers is out of scope for the runner. CI boots the Go original
(Go 1.26 + Postgres 16, as in `.github/workflows/push.yml`) and the port
against identically seeded fixture databases, then runs the differential
sequence. The seed contract is recorded in `fixtures/blackbox-cases.json`:
same app/channel/branch, a normal update for the runtime on both
platforms, **two signing keys** (`main` and `secondary`), branch surfing
enabled on the channel, and no legacy app-id fallback
(`EXPO_APP_ID` unset or `SKIP_LEGACY_APP_ID_FALLBACK=true`). Seed values are
substituted from `JUDGE_APP_ID`, `JUDGE_CHANNEL`, `JUDGE_RUNTIME`,
`JUDGE_CLIENT_ID`, `JUDGE_BRANCH`, `JUDGE_MAIN_KEY_ID`,
`JUDGE_SECONDARY_KEY_ID` (defaults in the fixture).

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
short escapes but **no `\b`/`\f`** (Go emits `\u0008`/`\u000c`), raw DEL,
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

24 cases: `/hc`, `/ready`, `/manifest` (protocol v0/v1, iOS/Android, no
client ID, expect-signature for **both** keyids, unknown signing key,
runtime mismatch as v1 directive and as v0 204, unknown channel,
missing/invalid headers, query-parameter fallback, wrong method),
`/branch_lists` (valid, `all=1`, missing channel, invalid platform),
unknown route. Header/status/body expectations follow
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
  names are case-insensitive; `fetch` already canonicalizes them). Values
  are compared exactly after trimming outer whitespace: internal
  whitespace is **never collapsed**, inside quoted strings or anywhere
  else (`branch="a  b"` ≠ `branch="a b"`). **Every** non-volatile response
  header is compared, listed or not — an unexpected application header on
  one side is a differential diff. Volatile transport headers (`date`,
  `content-length`, `connection`, `keep-alive`, `transfer-encoding`) are
  excluded from the differential comparison (absolute expectations may
  still assert e.g. `content-length: 0` per side). One platform limit:
  `fetch` combines repeated response headers into one value (except
  `set-cookie`, kept exact), so response-header multiplicity beyond that
  is not observable through this runner; part headers are parsed from raw
  bytes and keep full multiplicity and order.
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

`lib/mutations.mjs` breaks one rule at a time in the reference
implementation and requires the golden judge to go red; an undetected
mutation fails `run.mjs`. Current mutations (18): salt separator `:`→`|`,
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

Locally there is no Go/Postgres, so the following must run in CI
(GitHub Actions, Go 1.26 + Postgres 16) before these fixtures are treated
as ground truth:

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
4. **Black-box:** boot the Go server and the port on identically seeded
   Postgres fixture databases (seed contract above, including both signing
   keys), run `blackbox.mjs` with `--key-registry` carrying both public
   keys, and require exit 0. Until the port exists, run Go-vs-Go (two
   instances, same seed) to prove the sequence itself is deterministic
   and the absolute expectations match the Go original's wire behaviour.

## Files

| Path | Role |
| --- | --- |
| `run.mjs` | Entry point: golden + mutations |
| `lib/reference.mjs` | Reference bucketing / signing / Go-JSON encoder |
| `lib/golden.mjs` | Golden checks against fixtures |
| `lib/mutations.mjs` | Mutation definitions and detection run |
| `lib/fixture-integrity.mjs` | Fixture versions, required IDs, cardinalities |
| `blackbox.mjs` | Differential + protocol + invariant runner (library + CLI) |
| `blackbox-selftest.mjs` | Runner self-test on throwaway local servers |
| `generate-fixtures.mjs` | Deterministic regen / `--check` / `--rotate-keys` |
| `gocheck/judge_golden_test.go` | Go cross-check of all golden fixtures |
| `fixtures/*.json` | Frozen golden vectors and differential cases |
