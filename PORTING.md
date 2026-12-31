# Porting rulebook (Go → TypeScript)

Status: minimal rulebook for stage 1 (judge-first). It fixes the comparison
baseline the judge measures against; stage 2 expands it with the gap
inventory. A rule here is normative for translated code. Anything not covered
is not license to improvise: record it as an open question (last section) or a
divergence in `MAPPING.tsv`.

How to read each rule: **Rule** — what to write. *Why* — the Go/JS semantic
gap it closes. *Verify* — the judge case kind that proves it. Case kinds:
`golden` (fixed input → fixed bytes/value vector), `differential` (same
request sequence to Go and TS, compare HTTP + state), `mutation` (judge must
go red on a deliberately broken variant), `conformance` (same case on every
runtime), `lint` (AST/import/grep gate), `db-contract` (real Postgres),
`cross-verify` (one side produces, the other verifies).

General principle: parity is defined by what clients, operators, automation,
and stored data observe — bytes on the wire, rows in the database, error
text, and state transitions — not by idiomatic TypeScript. Idiomatic cleanup
is a later stage, behind the judge.

## 1. Structure correspondence

- **Rule:** Mirror the upstream tree. Go package = TS module directory at the
  same path; `foo.go` → `foo.ts`, `foo_test.go` → `foo.test.ts` (recorded
  exception). SQL, migrations, and config files keep path, name, and content.
  *Why:* upstream diffs must translate file-by-file; any restructure makes
  synchronization a re-derivation. *Verify:* `lint` (mapping-ledger check:
  every Go file has exactly one row and one TS counterpart or a reason code).
- **Rule:** Keep declaration order and in-file placement identical to the Go
  original. Exception only where TS module initialization or circular imports
  force a reorder; record it as a divergence. *Why:* line-level review
  against the original is the cheapest correctness check we have.
  *Verify:* adversarial review; `lint` for recorded exceptions.
- **Rule:** Symbol renaming is mechanical, never inventive:
  - Types, interfaces, classes (Go struct/interface names): PascalCase,
    unchanged.
  - Functions, methods, fields, variables, constants: camelCase by
    lowercasing the leading word or acronym run (`GetUser` → `getUser`,
    `URLValue` → `urlValue`, `UserID` → `userId`, `HTTPClient` (value) →
    `httpClient`). Unexported Go names map by the same rule, so an exported
    and an unexported symbol can collide (`GetUser`/`getUser`); collisions
    are detected at translation time and resolved by a recorded rename, never
    silently. *Why:* a rename table that needs judgment per symbol does not
    scale and breaks diff review. *Verify:* `lint` (AST collision and
    rename-table check); renames recorded in `MAPPING.tsv` notes.
  - JSON field names come from Go json tags verbatim; header names, error
    strings, log messages, route patterns, env var names, and SQL text are
    byte-identical to Go. *Why:* these are observed contracts.
    *Verify:* `golden`/`differential` byte comparison.
- **Rule:** No barrel files. Import the concrete file by relative path, the
  same path the Go import resolves to. *Why:* barrels create circular-import
  hazards and diff noise, and hide which upstream file a symbol came from.
  *Verify:* `lint` (no `index.ts` re-exports in mirrored code).
- **Rule:** Runtime-specific code lives only in `platform/<runtime>/` and
  `cmd/api/*.ts` entry points. Mirrored code uses web-standard APIs only
  (`Request`/`Response`, `crypto.subtle`, `TextEncoder`, `URL`,
  `AbortSignal`, `fetch`). *Why:* one codebase must run on Node, Bun,
  Workers, Vercel, and Supabase Edge; a runtime import in mirrored code
  silently forks behavior. *Verify:* `lint` import boundary + `conformance`.
- **Rule:** Every intentional difference from Go is recorded in
  `MAPPING.tsv` (`divergence` column) with a reason. An unrecorded
  difference is a defect, however sensible. *Why:* synchronization must be
  able to tell "deliberate" from "drift". *Verify:* review gate;
  `differential` failures triaged against the ledger.
- **Rule:** Keep license headers and behavior-explaining comments; do not add
  long self-justifying comments. *Why:* comment drift obscures the
  line-level correspondence. *Verify:* review.

## 2. Integers and hashing

- **Rule:** Go `int64`/`uint64` (and any integer that can exceed
  `Number.MAX_SAFE_INTEGER`) → `bigint`. Narrower Go integers → `number`
  only if every intermediate result stays within safe-integer range;
  otherwise `bigint`. *Why:* JS `number` is float64; silent rounding of a
  64-bit ID or hash word is a parity break that typechecking cannot see.
  *Verify:* `golden` vectors at 2^53±1, 2^63−1, 2^64−1.
- **Rule:** After every arithmetic operation that can overflow 64 bits, wrap:
  `BigInt.asUintN(64, x)` for `uint64`, `BigInt.asIntN(64, x)` for `int64`.
  Shifts need explicit masking too: Go shifts ≥ width yield 0 (or sign
  extension for signed right shift); `bigint` shifts are unbounded.
  *Why:* Go wraps modulo 2^64; `bigint` does not wrap at all.
  *Verify:* `golden` overflow/shift vectors; `mutation` (drop a mask → red).
- **Rule:** Shift counts are Go semantics, not JS semantics. A shift count
  ≥ 64 (for a 64-bit operand; ≥ width in general) yields 0 for `<<` and
  unsigned `>>`, and 0 or −1 (full sign extension) for signed `>>` —
  mask/clamp explicitly, because `bigint` happily shifts by 64 or 1000.
  A **negative** shift count panics in Go (runtime error) but reverses
  direction for `bigint`; where the count is not provably non-negative,
  check and throw at the same point Go panics (§5), never let the
  reversed shift produce a plausible-looking value. Shift counts that
  are themselves 64-bit values must be range-checked before conversion
  to `number`/`bigint` count. *Verify:* `golden` shift table at counts
  63/64/65/1000 and −1 for signed/unsigned, left/right.
- **Rule:** Never use JS 32-bit bitwise operators (`| 0`, `>>>`, `<<` on
  `number`) on values that are 64-bit in Go. Bit work on 64-bit values is
  `bigint` work. *Why:* JS bitwise ops truncate to 32 bits.
  *Verify:* `lint` on ported arithmetic files; `golden`.
- **Rule:** Integer division/remainder: Go truncates toward zero and the
  remainder takes the dividend's sign; `bigint` `/` and `%` do the same —
  use them, and never route through float division. Division by zero panics
  in Go and throws `RangeError` for `bigint`; map it at the panic boundary
  (§5), do not pre-check it into a different error unless Go does.
  The minimum-integer corner is defined in Go, not a panic:
  `MinInt64 / -1 == MinInt64` (overflow wraps) and `MinInt64 % -1 == 0`;
  `bigint` computes the unwrapped `2^63`, so wrap the quotient with
  `BigInt.asIntN(64, …)` like any other overflow. The same applies at
  narrower widths (`MinInt32 / -1`). *Verify:* `golden` sign table
  (±7/±2), zero-divisor case, `MinInt64 / -1` and `% -1`.
- **Rule:** Conversions preserve Go's order of operations. In particular
  rollout bucketing extracts a big-endian `uint64` from the hash, converts
  to float64, then divides by `MaxUint64`: `Number(word) / Number(2n**64n - 1n)`
  in that order — no `bigint` division, no pre-scaling. *Why:* float64
  rounding at the boundary decides device assignment; a mathematically
  equal formula can flip devices near the threshold. *Verify:* `golden`
  mass vectors (per-device assignment mismatch count must be 0, not a
  distribution tolerance), boundary cases 0%/100%/threshold±ε, empty
  client ID; `mutation` (wrong salt, flipped comparison → red).
- **Rule:** Hash inputs are UTF-8 bytes via `TextEncoder`. Never
  `charCodeAt`/`codePointAt` arithmetic as a byte source. *Why:* JS strings
  are UTF-16; Go hashes the string's bytes. *Verify:* `golden` with
  non-ASCII, astral-plane, and empty inputs.
- **Rule:** 64-bit values crossing a JSON boundary follow §4: on a
  Go-compatible wire they keep Go's exact decimal representation (produced
  by the bigint-aware encoder, never via `Number`); in TS-internal or new
  surfaces they travel as decimal strings. *Why:* `JSON.parse` into
  `number` destroys precision before application code runs.
  *Verify:* `golden` round-trip at 2^64−1; `differential`.

## 3. Strings and bytes

- **Rule:** Go `string` length, indexing, and slicing are byte operations;
  JS `length`/indexing/`slice` are UTF-16 code-unit operations. Where Go
  code measures, truncates, or slices by bytes, encode first and operate on
  `Uint8Array`. Where Go ranges over runes, iterate code points — and note
  Go yields U+FFFD with size 1 for invalid UTF-8 bytes, which a JS string
  cannot even represent. *Why:* length limits, hash inputs, and truncation
  points diverge silently on non-ASCII input. *Verify:* `golden` with
  multi-byte, astral, combining, and invalid-UTF-8 inputs.
- **Rule:** A Go string that may hold arbitrary bytes (not valid UTF-8) maps
  to `Uint8Array`, not `string`. Decoding is explicit, at the same point Go
  validates or assumes UTF-8. `TextEncoder` replaces lone surrogates with
  U+FFFD; do not let that substitution happen implicitly on a hashing or
  signing path. *Why:* JS strings cannot round-trip invalid UTF-8; implicit
  replacement changes hashed/signed bytes. *Verify:* `golden` invalid-input
  vectors; `mutation`.
- **Rule:** Sorting/comparison that Go does on strings is bytewise
  (lexicographic over UTF-8). Use a byte comparator; `localeCompare` and
  `Intl.Collator` are forbidden in mirrored code, and default JS `<` on
  strings (UTF-16 code-unit order) is not equivalent for astral characters.
  *Why:* ordering is observable in listings, key selection, and canonical
  encodings. *Verify:* `golden` ordering vectors incl. astral vs BMP;
  `lint` for `localeCompare`.
- **Rule:** Case folding, trimming, and splitting follow Go's `strings`
  semantics for the specific function used (e.g. `TrimSpace` trims Unicode
  spaces per `unicode.IsSpace`; JS `trim` trims a slightly different set).
  Port the predicate when the input is attacker- or protocol-controlled.
  *Verify:* `golden` edge-whitespace vectors.

## 4. JSON

- **Rule:** Field order is Go struct field order. Build objects in that
  order and never rely on a serializer reordering; remember JS orders
  integer-like keys numerically first, so a Go `map` with numeric string
  keys needs the ported encoder, not `JSON.stringify`. Go `encoding/json`
  emits map keys sorted; replicate that. *Why:* signed bodies and golden
  responses are byte-compared. *Verify:* `golden` byte equality.
- **Rule:** `omitempty` omits `false`, `0`, `""`, nil pointer/interface, and
  empty array/slice/map/string — but not an empty struct. Replicate per
  field; a generic "drop falsy" helper is wrong. *Verify:* `golden` matrix
  over zero values per field type.
- **Rule:** Nil slice/map → `null`; empty non-nil slice/map → `[]`/`{}`.
  The TS representation must distinguish "absent/nil" from "empty" wherever
  Go does (use `null` vs `[]`, not `undefined` for both). `[]byte` →
  standard base64 with padding; nil `[]byte` → `null`, empty → `""`.
  *Why:* clients and stored payloads distinguish these. *Verify:* `golden`.
- **Rule:** Go's default encoder HTML-escapes `<`, `>`, `&` as
  `\u003c`/`\u003e`/`\u0026` and escapes U+2028/U+2029. If the Go call site
  uses `json.Marshal` or an encoder without `SetEscapeHTML(false)`, the TS
  encoder must produce the same escapes. *Verify:* `golden` with `<>&` and
  U+2028 in strings; `mutation` (toggle escaping → red).
- **Rule:** Number formatting follows Go: shortest round-trip decimal,
  exponent form outside [1e-6, 1e21), cleaned exponent (`e-9`, not `e-09`).
  `JSON.stringify` differs at the edges; NaN/±Inf are marshal errors in Go
  but `null` in JS — surface an error, never emit `null`. Integers beyond
  float64 precision go through the bigint path (§2). *Verify:* `golden`
  float formatting table incl. 1e-7, 1e21, −0, NaN.
- **Rule:** Signed or hashed JSON bodies are produced by a ported encoder
  whose output is byte-identical to Go's, not by `JSON.stringify` on an
  ad-hoc object. Decoding strictness matches the Go call site
  (`DisallowUnknownFields`, duplicate-key handling — Go keeps the last —
  number-into-interface as float64 vs `UseNumber`). *Why:* one byte of
  difference invalidates signatures; one leniency difference accepts
  payloads Go rejects. *Verify:* `golden` byte equality + `cross-verify`
  signatures; `differential` malformed-payload cases.
- **Rule:** Decoding into a struct is not `JSON.parse` + property reads.
  Go's decoder (a) matches object keys to fields **case-insensitively**
  as a fallback when no exact tag/name match exists, with exact matches
  winning over folded ones; (b) on **duplicate keys** keeps the last
  value for scalar fields but **merges** into the same struct/map/slice
  target across occurrences (a second occurrence of a struct-valued key
  overwrites only the fields it carries; it does not reset the rest);
  (c) leaves absent fields at their pre-populated values when decoding
  into a non-zero struct. A ported decoder (or a per-endpoint field
  mapper) must reproduce all three where the Go call site relies on
  them; `JSON.parse` silently implements none of them (last-wins whole
  value, case-sensitive). Where strictness is a security boundary
  (auth, signing inputs), record whether Go's leniency is preserved or
  deliberately diverged — never drift into either by accident.
  *Verify:* `golden`/`differential` decode table: case-variant keys,
  duplicate scalar keys, duplicate struct-valued keys with disjoint
  fields, exact-vs-folded key collision.

## 5. Errors

One convention, everywhere. Mixing conventions per file is forbidden.

- **Rule:** Errors are thrown typed `Error` subclasses carrying a stable
  `code` and a `cause` chain. Go sentinel errors (`errors.Is` targets)
  become exported sentinel instances or codes checked by identity/code —
  never by message substring. `errors.As` targets become `instanceof`
  checks on the subclass. Wrapping (`fmt.Errorf("...: %w")`) becomes a new
  error with `cause` set to the wrapped error, preserving the chain.
  *Why:* callers branch on sentinel identity; string matching breaks under
  exactly the message-preservation rule below. *Verify:* `differential`
  error-path cases per sentinel; unit tests for chain traversal.
- **Rule:** Go error wrapping is a **tree**, not a chain. One
  `fmt.Errorf` may carry several `%w` verbs
  (`fmt.Errorf("%w: checking blob %s: %w", ErrBlobVerificationUnavailable,
  hash, err)`) and `errors.Join` joins siblings; `errors.Is`/`errors.As`
  traverse every branch depth-first. A single JS `cause` loses all but
  one branch. Ported errors therefore carry `causes: unknown[]` (the
  standard `cause` may mirror `causes[0]` for tooling), and the only
  sanctioned checks are ported `errorsIs(err, sentinel)` /
  `errorsAs(err, Class)` helpers that walk the whole tree in Go's order
  (node, then branches left to right), honoring custom `Is`/`As`
  equivalents where Go defines them. Direct `err.cause === sentinel`,
  `instanceof` on the outermost error only, and message-substring checks
  are forbidden. Every sentinel that guards a destructive or
  irreversible branch must be in the sentinel registry and covered by a
  traversal test: e.g. losing `ErrBlobVerificationUnavailable` /
  `ErrSourcemapVerificationUnavailable` / `ErrExpoConfigUnreadable` in
  translation turns a transient storage failure into the
  delete-the-upload cleanup path in `deployment_service.go` — the exact
  failure those sentinels exist to prevent. *Verify:* unit tests for
  multi-`%w` and `errors.Join` traversal order; `differential` cases
  where each verification-unavailable sentinel must preserve the upload;
  `mutation` (drop one branch of a multi-cause wrap → red).
- **Rule:** Message text that reaches HTTP responses, logs, or CLI output is
  byte-identical to Go, including wrapping prefixes and punctuation.
  *Verify:* `differential` error-body comparison; `golden` message table.
- **Rule:** Well-known sentinels keep their identity across layers:
  no-rows, context canceled, context deadline exceeded, and domain
  sentinels defined in Go. Driver errors are translated to these at the
  same layer Go translates them (§10). *Verify:* `db-contract`,
  `differential` cancellation cases.
- **Rule:** Go `panic`/`recover` boundaries map to throw/catch at the same
  boundary (e.g. HTTP handler recovery middleware). Do not add catch-all
  handlers Go does not have, and do not swallow: a recovered panic produces
  the same response/log Go produces. *Why:* extra recovery turns crashes
  into wrong-but-200 responses. *Verify:* `differential` fault cases;
  `mutation` (remove recovery → red).
- **Rule:** `defer` cleanup runs LIFO on every exit path, including throws —
  use `try/finally` nesting that preserves order. Named-return error
  mutation in a deferred function (Go: `defer func() { err = ... }()`)
  must be replicated explicitly; a `finally` that cannot change the result
  is not equivalent. *Verify:* unit tests with failing cleanup + failing
  body; `differential` resource-release state checks.

## 6. Concurrency

- **Rule:** Goroutine → `async` function, but every `await` is a preemption
  point Go does not have at that spot. Check-then-act sequences that are
  atomic-enough in Go because they contain no blocking call must not gain an
  `await` between check and act; if the TS version must await (e.g.
  WebCrypto), re-validate after the await or hold the same lock Go holds.
  *Why:* this is the single largest source of port-only race conditions.
  *Verify:* `differential` concurrent-request sequences; adversarial review
  of await placement in state-transition code.
- **Rule:** Channels map to an explicit async queue type stating capacity
  (bounded/unbounded), close semantics (send-after-close, drain-on-close),
  and backpressure. `select` with multiple ready cases picks randomly in
  Go; if observable behavior depends on that, say so in a divergence —
  otherwise implement deterministic priority and record it. A `default`
  case (non-blocking) must stay non-blocking. *Verify:* unit tests for
  close/drain/backpressure; `differential` ordering cases.
- **Rule:** `errgroup` ≠ `Promise.all`. `Promise.all` rejects early but
  siblings keep running. Port errgroup as an explicit group type with
  Go's exact semantics, distinguishing its three forms:
  - **Zero-value `errgroup.Group`** (no context): `Go` runs tasks
    concurrently, nothing is cancelled on error, `Wait` blocks until
    **all** tasks finish and returns the **first** error recorded
    (first by completion, not by launch order). It is not a
    fail-fast construct; do not add cancellation Go does not have.
  - **`errgroup.WithContext`**: the derived context is cancelled on the
    first task error **or when `Wait` returns**, whichever comes first —
    so code using that context after `Wait` sees it cancelled even on
    success. Port as a shared `AbortController` aborted on first error
    and on wait-settlement; siblings must actually observe the signal
    (§7). `Wait` still waits for every task, then throws the first
    error.
  - **`SetLimit(n)`**: caps concurrently **running** tasks; `Go` blocks
    the caller while the limit is reached (backpressure on the launch
    loop, with the memory/ordering consequences that implies), a
    negative limit means no limit, and `TryGo` is the non-blocking form
    that reports whether the task was started. `SetLimit` must not be
    called while tasks are active. A semaphore that only throttles
    execution while the launch loop races ahead (queueing unbounded
    closures) is not equivalent where Go's blocking `Go` bounds
    in-flight work or input materialization.
  *Why:* un-cancelled siblings cause duplicate side effects (uploads,
  writes) Go would have prevented, while invented cancellation or
  unbounded queueing breaks the zero-value/limited forms in the other
  direction. *Verify:* unit tests per form — first-error-by-completion,
  wait-for-all despite error, context cancelled after successful
  `Wait`, limit blocking/`TryGo` refusal, sibling side-effect counters;
  `mutation` (swap in `Promise.all` → red).
- **Rule:** No floating promises. Every promise is awaited, returned, or
  explicitly handed to a supervised background mechanism with error
  handling. *Why:* unhandled rejections crash Node, vanish on edge
  runtimes, and lose writes silently. *Verify:* `lint`
  (no-floating-promises) as a merge gate.
- **Rule:** CPU-bound work must not block the event loop beyond runtime
  limits (Workers CPU time). Where Go parallelizes with goroutines for CPU,
  the TS design states its chunking/offload explicitly instead of assuming
  parallelism. *Verify:* `conformance` load smoke on the strictest runtime.

## 7. Context

- **Rule:** `context.Context` → explicit first parameter carrying an
  `AbortSignal` plus a request-context object (auth identity, request ID,
  deadline). No ambient/global request state, no `AsyncLocalStorage` in
  mirrored code. *Why:* edge runtimes isolate requests differently;
  explicit threading is the only portable equivalent and keeps the Go call
  shape reviewable. *Verify:* `lint` (no ALS import in mirrored code);
  `conformance`.
- **Rule:** Cancellation must actually reach I/O: pass the signal to
  `fetch`, DB drivers, and storage clients, and verify each driver honors
  it — a driver that ignores `AbortSignal` is a gap-inventory item, not a
  silent assumption. Distinguish caller cancellation from deadline expiry
  (`AbortError` vs `TimeoutError`, Go `context.Canceled` vs
  `DeadlineExceeded`) wherever Go branches on it; preserve `context.Cause`
  equivalents via `signal.reason`. *Verify:* `differential` cancel/timeout
  cases with side-effect checks (no write after cancel); `db-contract`
  statement-cancellation case.
- **Rule:** Values Go stores in context (auth, request ID) travel in the
  request-context object with the same keys/semantics; missing-value
  behavior matches Go (zero value vs panic). *Verify:* `differential`
  unauthenticated/missing-context cases.
- **Rule:** Cancellation ownership is per call site, never a blanket
  "client disconnect aborts everything" rule. Go deliberately detaches
  some work from request cancellation with `context.WithoutCancel`, and
  the port must preserve each detachment exactly where Go has it (and
  add none where Go does not):
  - publish: `ProcessUploadedUpdate` replaces the context with
    `WithoutCancel` before verifying/publishing — once started,
    publishing runs to completion even if the CLI disconnects
    (`internal/services/deployment_service.go:237`);
  - cleanup deletes after failure use `WithoutCancel` so the cleanup
    itself is not cancelled by the failure that triggered it
    (`internal/bucket/upload.go:147`,
    `internal/expoimport/history.go:534`);
  - shared/background reads detach and then apply their **own** timeout
    (`WithTimeout(WithoutCancel(ctx), …)` in
    `internal/services/patch_cache.go:64` and
    `internal/services/update_service.go:125`) — detached from the
    caller, not unbounded.
  The TS equivalent is explicit: the request-context carries the
  caller's signal, and a detached scope is a fresh signal (plus its own
  deadline where Go sets one) created at the same program point, with
  request values (auth, request ID) still carried over — `WithoutCancel`
  keeps values, drops only cancellation/deadline. Conversely, paths Go
  leaves attached to the request context must abort on disconnect
  (§11); making them detached "for robustness" changes observable
  state (writes after disconnect) just as surely as cancelling
  detached publish does. Every `WithoutCancel` site is inventoried in
  the gap inventory with its TS counterpart. *Verify:*
  `differential` disconnect-mid-publish (update still published),
  disconnect-mid-manifest/asset (work aborts, no late write),
  cleanup-after-cancel cases; `lint` inventory of detached scopes.

## 8. Time and UUIDs

- **Rule:** `time.RFC3339Nano` formatting trims trailing zeros in the
  fraction and omits it when zero; `Date.toISOString()` always emits
  milliseconds. Any timestamp Go formats with RFC3339Nano (or stores/compares
  as text) goes through a ported formatter. Parsing strictness matches Go:
  reject what Go rejects (e.g. missing offset where Go requires it), accept
  the fractional precision Go accepts. *Why:* timestamps appear in signed
  payloads, stored rows, and client-visible fields. *Verify:* `golden`
  format/parse table incl. zero fraction, micro/nano precision, offsets.
- **Rule:** JS `Date` is millisecond-precision; Go `time.Time` is nanosecond.
  Where sub-millisecond precision is observable (DB `timestamptz` round-trip,
  ordering, equality), carry the value as string or `{seconds, nanos}` —
  never silently truncate through `Date`. Monotonic-clock readings and
  location/zone names do not cross the wire; if Go logic depends on them,
  record a divergence. *Verify:* `db-contract` timestamp round-trip;
  `golden`.
- **Rule:** Clock, RNG, and ID generation sit behind interfaces injected at
  the entry point. Mirrored code never calls `Date.now()`, `Math.random()`,
  or `crypto.randomUUID()` directly. *Why:* the judge fixes time/UUID/RNG by
  fixture instead of normalizing them away (§13); direct calls make that
  impossible. `Math.random` is additionally forbidden for anything
  security- or assignment-relevant. *Verify:* `lint`; `differential` with
  fixed fixtures.
- **Rule:** UUID text form is lowercase hyphenated, as Go emits; parsing
  accepts exactly the forms Go's parser accepts at that call site.
  *Verify:* `golden` parse/format table.

## 9. RSA signing and crypto

- **Rule:** Manifest signing is RSASSA-PKCS#1 v1.5 with SHA-256 — deterministic:
  same key + same bytes ⇒ same signature. PSS is a different algorithm and
  must never be substituted; WebCrypto algorithm name is
  `RSASSA-PKCS1-v1_5`. *Why:* clients verify against the certificate in the
  app; PSS signatures fail verification, and determinism makes any
  signature mismatch a serialization/key-selection bug signal for the judge.
  *Verify:* `cross-verify` (Go signs → TS verifies, TS signs → Go verifies)
  per key format; `golden` signature bytes.
- **Rule:** WebCrypto imports private keys as `pkcs8` and public keys as
  `spki`. Go deployments may hold PKCS#1 PEM (`RSA PRIVATE KEY`) or PKIX
  (`PUBLIC KEY`); conversion (DER re-wrap) happens once at key load, in
  `platform/` or key-store code, with the original bytes preserved for
  fingerprinting. Key fingerprint/identity computation matches Go exactly —
  it is part of cache keys and rotation logic. *Verify:* `golden` vectors
  per PEM flavor; `cross-verify`.
- **Rule:** The signed bytes are the exact transmitted bytes (§4 encoder).
  Pre-signed bodies are bound to body bytes + key version; dynamic variants
  sign at request time. Signing failure is fail-closed: never fall back to
  an unsigned response where Go signs. *Verify:* `differential` signing
  failure injection; `mutation` (alter one signed byte → verification red).
- **Rule:** Secret comparison is constant-time for equal-length inputs
  (XOR-accumulate over bytes; `crypto.subtle.verify` for HMAC). `===` on
  tokens/signatures/MACs is forbidden. Length mismatch handling must not
  leak more than Go's `subtle.ConstantTimeCompare` does. AES-256-GCM sealed
  key storage keeps Go's AAD layout byte-exact — it is **not** a uniform
  (app, key ID, half) tuple: the main key (`keyID == "main"`,
  `config.MainSigningKeyID`) seals under `"<appId>|<public|private>"`
  with **no key ID segment** (the pre-multi-key format, kept so existing
  blobs still open), while every additional key seals under
  `"<appId>|<keyID>|<public|private>"`
  (`internal/keyStore/keyStore.go:41` `AppKeyAAD`,
  `internal/keyStore/signing_keys.go:86` `sealedKeyAAD`). "Fixing" the
  main key to include `|main` makes every existing main-key blob
  unopenable. *Verify:* `lint`/review for `===` on secrets; `golden`
  seal/unseal cross-vectors for main and additional keys, public and
  private halves; `cross-verify` (Go-sealed blob opens in TS and vice
  versa).
- **Rule:** PEM label handling matches Go, which is to say Go does not
  check it: `pem.Decode` returns the first block whatever its label, and
  `SignRSASHA256`/`ParseRSAPrivateKeyPEM`/`ParseRSAPublicKeyPEM` try
  PKCS#1 DER first, then PKCS#8/PKIX, rejecting non-RSA — the label
  (`RSA PRIVATE KEY` vs `PRIVATE KEY` vs anything else) never gates
  parsing (`internal/crypto/crypto.go:84,194,214`). The port must
  therefore dispatch on the DER structure actually present, not on the
  label: a PKCS#1 body under a `PRIVATE KEY` label (or vice versa) that
  Go accepts must sign identically in TS, and a correctly-labelled EC
  key must still be rejected. Requiring the canonical label is a
  stricter-than-Go divergence and needs a recorded reason; trusting the
  label to choose the WebCrypto import format without inspecting DER
  breaks on exactly the mislabelled keys Go tolerates. (This supersedes
  any spike wording that made the label the dispatch key.)
  *Verify:* `golden` vectors: PKCS#1/PKCS#8 × correct/swapped/garbage
  labels, EC-in-PKCS#8 rejection; `cross-verify` signatures.

## 10. SQL and Postgres

Postgres, schema, migrations, and SQL text do not change. Only the driver
and connection layer are ported.

- **Rule:** There are two SQL baselines, and they are not the same bytes.
  (a) **Source SQL** — the sqlc inputs (`queries/*.sql`), migration
  files, and `sqlc.yaml` — is frozen byte-identical to upstream; the
  gate compares the **complete recursive file set** of the migration,
  query, and generated-code directories against the pin, with no
  filename filter (goose accepts numeric prefixes of any length, the
  Postgres runner embeds `migrations/*` and runs `WithAllowMissing`,
  so an added `123_extra.sql` or nested file is executable surface,
  not clutter). (b) **Executed SQL** — the text actually sent to
  Postgres — is a separate baseline extracted from the sqlc-generated
  constants (`pgdb/*.sql.go`): `sqlc.arg(name)` in the source becomes
  `$n` in the executed text, so "executed SQL is byte-identical to the
  sqlc source" is false by construction and must never be the stated
  rule. Generated TS query functions come from the deterministic
  generator and must reproduce the executed-SQL baseline exactly
  (placeholder numbering included), never hand-edited. Inline SQL in
  Go code outside the generated layer (advisory-lock statements, seed
  inserts) is inventoried and hash-compared the same way; new inline
  SQL in TS code is forbidden — it goes through the query source or is
  a recorded divergence. *Why:* the database and the Go implementation
  observe the executed text; the source is the synchronization surface.
  Conflating them either false-alarms on every `sqlc.arg` or, worse,
  lets executed-text drift hide behind an unchanged source.
  *Verify:* `scripts/porting/check-db-contract.mjs` (whole-directory
  sets + executed-constant extraction + inline-SQL inventory, all vs
  pin); `db-contract`.
- **Rule:** Migration execution semantics are part of the contract, not
  runner trivia. **8 Postgres migrations carry
  `-- +goose NO TRANSACTION`** (concurrent index builds and friends;
  the gate lists them). A TS migration runner must honor that
  annotation per file: never wrap a NO TRANSACTION migration in a
  transaction, never wrap the whole run in one transaction, and
  preserve goose's per-migration transaction default for the rest,
  including its version-table bookkeeping and `WithAllowMissing`
  out-of-order application. A runner that cannot express this does not
  run migrations; migrations stay on the Go runner / CI until it can.
  *Verify:* `db-contract` apply-from-empty + re-run + out-of-order
  cases; gate NO TRANSACTION list diff.
- **Rule:** The River job-queue schema is **not** part of the app
  migrations. River's tables are created by `rivermigrate` at client
  start (`internal/jobs/client.go:61`), under their own advisory lock,
  versioned by the River library — they appear in no migration file
  and must not be folded into the app schema inventory or recreated by
  hand in TS. Likewise there is **no transactional enqueue** to
  preserve: `Enqueue` is a plain `riverClient.Insert` (not `InsertTx`,
  `internal/jobs/client.go:111`), callers record their own state first
  and enqueue after (e.g. patch pending row, then insert,
  `internal/services/bsdiff_service.go:234`), and publish-time
  scheduling is best-effort after the update is already marked checked
  (`scheduleSourcemapIndex`, `internal/services/deployment_service.go:373`).
  A TS queue replacement must match those observable semantics —
  at-least-once, unique-skip-as-`ErrAlreadyRunning`, enqueue failure
  does not roll back the publish — not an idealized atomicity Go never
  had. *Verify:* `db-contract` job cases (duplicate enqueue, enqueue
  failure after publish, worker-kill idempotency).
- **Rule:** Type mapping is explicit per column type and verified against a
  real database: `int8` → `bigint` (or string at JSON boundaries, §2),
  `numeric` → string (never float), `timestamptz` → precision-preserving
  form (§8; driver `Date` truncation to milliseconds is a known trap),
  `bytea` → `Uint8Array`, `jsonb` → parsed value with the caveat that
  Postgres normalizes jsonb (key order, duplicate keys, number format) —
  never assume byte round-trip through jsonb. NULL is distinct from zero
  value everywhere. *Verify:* `db-contract` round-trip matrix per type;
  `conformance` per runtime driver.
- **Rule:** A transaction runs on one pinned connection with Go's isolation
  level; `SELECT ... FOR UPDATE` (and `SKIP LOCKED`/`NOWAIT` where Go uses
  them) is preserved verbatim. Commit-ambiguity (connection lost during
  commit) handling matches Go: no blind retry of non-idempotent work.
  *Verify:* `db-contract` concurrent-transaction and lock-contention cases;
  fault injection (kill connection mid-commit).
- **Rule:** Session-scoped features — advisory locks, `LISTEN/NOTIFY`,
  prepared statements, `SET` (vs `SET LOCAL`), temp tables — break under
  transaction-mode poolers. Every use is inventoried; the connection path
  for each runtime must either preserve the semantics or the feature moves
  to a transaction-scoped equivalent with a recorded divergence. Never
  silently rewrite the SQL to make a pooler happy. *Verify:* `db-contract`
  through the actual pooler per runtime; gap inventory.
- **Rule:** Postgres errors map by SQLSTATE (and constraint name where Go
  checks it) to the same domain errors Go produces: e.g. `23505` unique
  violation, `23503` FK, `23514` check, `40001` serialization failure,
  `40P01` deadlock, `57014` cancellation/statement timeout. Retry policy for
  `40001`/`40P01` matches Go's. Driver-specific error shapes never leak
  past the repository layer. *Verify:* `db-contract` error matrix;
  `differential` conflict cases (e.g. concurrent publish → same 409).

## 11. HTTP surface

- **Rule:** Route patterns, methods, trailing-slash and path-cleaning
  behavior (including redirects Go's mux emits), and URL-decoding of path
  segments match Go exactly. A router that normalizes differently is
  configured or replaced, not accepted. *Verify:* `differential` routing
  matrix incl. encoded slashes, dot segments, trailing slash.
- **Rule:** Headers: names are case-insensitive; Go canonicalizes
  (`Expo-App-Id` form) and `Header.Get` returns the first value. JS
  `Headers` merges repeats with commas (except `Set-Cookie`). Where Go
  reads multi-value headers, or emits repeated headers, preserve the
  multiplicity explicitly; response header set and values match Go,
  including `cache-control: private, max-age=0` on manifest responses.
  *Verify:* `differential` header matrix (duplicates, casing, ordering of
  `Set-Cookie`).
- **Rule:** Query parsing matches Go `url.ParseQuery` at the call site:
  `+` as space, semicolon handling (Go errors), repeated keys (first vs
  all), invalid percent-escapes. `URLSearchParams` differs at the edges;
  port the parser where inputs are protocol-controlled. *Verify:* `golden`
  query table; `differential`.
- **Rule:** Body size limits, content-type handling, and malformed-body
  errors match Go (status code and message). Streaming responses flush at
  the same points Go flushes (multipart parts), respect backpressure, and
  abort upstream work on client disconnect **where Go leaves the work
  attached to the request context** — detached scopes (§7, e.g.
  publish) explicitly do not abort. *Verify:* `differential`
  oversized/malformed/streaming cases; `conformance` per runtime.

## 12. Forbidden APIs, budgets, and the ee clean room

- **Rule:** Mirrored code uses web-standard APIs only. Forbidden there:
  `node:*` imports, `Buffer`, `process.*`, `Bun.*`, `Deno.*`,
  runtime-specific globals, `AsyncLocalStorage`, `localeCompare`/`Intl`
  collation, `Math.random`, direct `Date.now`/`crypto.randomUUID` (§8),
  `charCodeAt`-as-bytes (§2), loose parsers (`parseInt` without radix
  discipline, `==`). Partial-compatibility layers (`nodejs_compat`,
  `npm:` specifiers, Bun's Node surface) are not a portability strategy:
  each dependency proves itself in `conformance` per runtime.
  *Verify:* `lint` import/API boundary; `conformance`.
- **Rule:** `TODO(port)` marks unfinished translation, format
  `TODO(port): <what is missing> (<ledger/gap reference>)`. Compiling via
  stubs is forbidden: a stub that typechecks but does not behave is worse
  than a compile error. `TODO(port)` count is a tracked budget that only
  decreases after the pilot; the grep gate reports it per batch.
  *Verify:* `lint` grep gate; batch report.
- **Rule:** `any` and `@ts-ignore`/`@ts-expect-error` are budgeted the same
  way: each occurrence carries a justification comment and a ledger/gap
  reference, the count never grows within a batch, and generated code
  (sqlc output) is counted separately. Prefer `unknown` + narrowing.
  *Verify:* `lint` count gate.
- **Rule:** ee clean room. `ee/**` at any depth (including dashboard
  `src/ee`) is not ported and its original source is never read by whoever
  writes the replacement — not in context, not via search, not via review.
  Inputs are only the MIT call sites' interface signatures and the
  community-mode behavior specification. Stub files state their
  clean-room origin in the header.
  *Verify:* `lint` ee-boundary check (source preparation, distribution
  artifact scan); `differential` fail-closed cases for admin surfaces.
- **Rule (authoritative authorization policy):** Unsupported ee-backed
  capabilities **fail closed** — deny, or an explicit not-supported
  response — never fail open. An authorization check whose ee
  implementation is absent must not become "allow", and this includes
  the two cases some planning text has described as intentional
  fail-open exceptions: **API-key restrictions and branch protection
  are not exempt.** Where the port cannot enforce a restriction, it
  must refuse the operation that the restriction would govern (or
  refuse to create/accept the restricted configuration) rather than
  silently not enforcing it. On a database **shared with a Go
  deployment**, restrictions configured there (API-key rules, branch
  protection, GeoIP rules) are live policy, not inert rows: if the TS
  deployment detects configured restrictions it cannot enforce, it
  must either reject the affected requests or, at minimum, record the
  unenforced restriction explicitly (startup/operator-visible log +
  divergence ledger entry naming the restriction) — silent
  non-enforcement on a shared database is a security defect, not a
  compatibility choice. Any document stating fail-open exceptions
  (currently `docs/porting/compatibility.md`, "Two fallbacks are
  intentionally fail-open…") contradicts this rule and is the document
  that must be corrected; until it is, this section governs and the
  contradiction is tracked as an open coordinator action, not resolved
  by implementing the fail-open behavior. A future decision to permit
  a named fail-open exception must amend this rule first, with the
  shared-database behavior stated. *Verify:* `differential`
  fail-closed cases for restricted API keys and protected branches,
  including fixtures where the restriction rows were written by the Go
  side; judge layer ③ (§13).

## 13. Judge comparison rules

The judge is the gate; compilation is not evidence of parity.

- **Rule:** Three layers, judged separately. ① Behavioral equivalence with
  the Go original (same fixture, same request sequence, compare HTTP
  status/headers/error bodies, DB state, object storage state, retry
  outcomes). ② Expo protocol conformance (what `expo-updates` clients
  require, independent of Go's behavior). ③ Security/operational invariants
  (fail-closed auth, no unsigned manifest where signing is configured, no
  cross-client manifest cache sharing, no incomplete update ever visible).
  Passing ① by reproducing a Go bug does not pass ② or ③; a deliberate
  deviation from Go for ②/③ is recorded as a divergence. *Verify:* judge
  reports per layer; `mutation` per layer.
- **Rule:** Normalization is allowed only for: multipart boundary strings
  (compare part by part after boundary normalization), header name casing
  and order (values and multiplicity still compared), and JSON semantic
  comparison for bodies that are neither signed nor hashed. Time, UUIDs,
  and RNG output are **fixed by fixture**, not stripped or normalized —
  a rollout UUID is a salt, and stripping it hides assignment bugs.
  *Verify:* judge self-test — original green, mutated variants red.
- **Rule:** Never normalize: signature bytes, signed/hashed body bytes,
  binary payloads, SQL text, error message text, status codes, bucket
  assignment per device. RSA PKCS#1 v1.5 is deterministic, so a signature
  mismatch is always a real defect signal. *Verify:* `mutation` cases
  (wrong salt, flipped comparison, one altered signed byte, dropped
  transaction) must each turn the judge red.
- **Rule:** Fixtures are replicated into independent databases/buckets for
  Go and TS; sequences run in order on both, including failure and retry
  steps. A case that cannot run on a runtime is excluded only with a
  recorded reason in the compatibility table; local emulator green is a
  development gate, real-hosting green is the release gate.
  *Verify:* `conformance` matrix; exclusion ledger review.

## Open questions

Unresolved semantics, to be decided in stage 2 (rulebook completion) or the
stage noted. Until decided, translated code must not guess: use
`TODO(port)` with a reference to the question number.

1. Error type home: exact base class, `code` naming scheme, and sentinel
   registry location — frozen with shared interfaces in stage 4. (§5)
2. 64-bit JSON on Go-compatible wires that emit numbers: confirm per-endpoint
   whether any client already tolerates string form, or byte-exact decimal
   is required everywhere. (§2, §4)
3. Numeric caps for the `TODO(port)` and `any`/`@ts-ignore` budgets, set
   from pilot measurements in stage 3. (§12)
4. Per-runtime Postgres driver selection and whether each honors
   `AbortSignal`, prepared-statement, and type-mapping requirements —
   stage 4 spike. (§7, §10)
5. Session-scoped SQL inventory results: which advisory-lock / LISTEN /
   prepared-statement uses exist, and which connection paths preserve
   them. (§10)
6. Router choice per runtime vs a ported mux: can one router reproduce Go
   path-cleaning/redirect semantics everywhere? (§11)
7. Channel/select ports: which call sites observably depend on Go's random
   ready-case selection? (§6)
8. `hash/maphash` or other randomized-seed hashing, map-iteration-order
   dependence, and reflection uses — gap inventory sweep. (§3, §6)
9. Sub-millisecond timestamp representation in the generated query layer
   (string vs `{seconds, nanos}`) per column. (§8, §10)
10. PEM flavors actually present in stored signing keys (PKCS#1 vs PKCS#8,
    PKIX vs PKCS#1 public) and fingerprint inputs. (§9)
11. Resolved 2026-12-31: `docs/porting/compatibility.md` and
    `docs/porting/license-inventory.md` were corrected to the §12
    fail-closed policy; no fail-open exceptions remain. (§12)
12. Bounded-memory SHA-256/MD5 on edge runtimes (WebCrypto `digest`
    needs the whole input) for legacy manifest asset hashing and
    publish-time promote verification — unresolved, see
    `docs/porting/spikes/streaming.md`. (§11)
