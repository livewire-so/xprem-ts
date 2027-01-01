# Porting rulebook (Go → TypeScript)

Status: stage-3 amended rulebook (2026-12-31), expanding the stage-1 minimal
rulebook the judge was built against. Companion documents:
`docs/porting/gap-inventory.md` (what these rules do not cover, with measured
usage sites) and `docs/porting/stage3-pilot-selection.md` (the shakedown
sample that will test this rulebook). A rule here is normative for translated
code. Anything not covered is not license to improvise: record it as a
decision item (last section) or a divergence in `MAPPING.tsv`. Every
decision item D-4–D-22 is decided in `docs/porting/stage4-freeze.md`
(2026-12-31); the decision table in the last section mirrors it.
Changing a frozen interface is a freeze amendment
(`stage4-freeze.md` section 15), never an implementer choice inside a
translation batch.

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

Stage-3 pilot amendments (2026-12-31) are marked *(pilot: …)* with the
shard evidence that forced them (`docs/porting/pilot/notes-d1.md`,
`double-d2.md`, `double-d3.md`, `probes.md`, integration tests in
`scripts/porting/pilot/integration.test.ts`). Where a pilot finding
could not be decided from evidence, it is a D-item, not a silent
default.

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

- **Rule:** Package initialization is explicit, never import side effects.
  Go runs `init()` functions (7 in MIT production code: `cmd/api/main.go`
  config/metrics setup, 2 bucket-migration registrations, 3 Go-migration
  registrations, `internal/update/asset_content_type.go`) and package-level
  variable initializers in dependency order before `main`. TS module
  evaluation order across circular imports is not equivalent, so every Go
  `init()` and every registration-style package variable becomes an explicit
  registration call from the entry point / composition root, in the same
  relative order. Blank imports (`_ "xprem/internal/bucketmigrations"`) become
  named registration imports for the same reason. The only module-level
  initializers allowed in mirrored code are constants and pure
  initialization: literals, and pure computation over constants/other
  pure module values, with no environment read, no I/O, no clock/RNG, no
  registration, and no dependence on import evaluation order. Anything
  else a Go package-level variable initializer does — above all
  env-default capture (§14) — becomes an explicit `init…()` call from
  the entry point / composition root, in Go's relative order (for env
  defaults: capture from the pre-dotenv environment, then load `.env`).
  *Why:* a registration that silently does not run (migration never
  registered, content-type table empty) fails far from the cause, and an
  env read at module evaluation captures whatever the import graph
  happened to load first. *Verify:* `lint` (no top-level side effects in
  mirrored modules beyond constant/pure initializers; no env access
  outside explicit init); startup `differential` (registered-migration
  and route inventories equal; `.env`-only `BASE_URL`).
- **Rule:** A new third-party dependency is a rulebook change, not a file
  change. It must state which Go dependency/semantics it replaces, run on
  every runtime in the matrix without a partial-compatibility layer, and be
  recorded in the gap inventory. Prefer porting the used subset (the tree
  uses e.g. 5 `regexp` patterns, one JWT algorithm) over importing a general
  library whose defaults differ. *Why:* library defaults (JWT clock skew,
  router normalization, JSON leniency) are where parity quietly dies.
  *Verify:* review gate; `conformance` per runtime.
- **Rule:** Test files translate to the same assertions, not the same
  framework. `foo_test.go` → `foo.test.ts`; table-driven Go tests stay
  table-driven with the same case names; `t.Skip` conditions (e.g. missing
  `TEST_DATABASE_URL`) stay explicit skips with the same reason, never
  silently dropped cases. Test-only helpers (`test/helpers.go`) are ported
  only as far as ported tests need them. *Verify:* case-count comparison per
  ported test file; judge self-test.
- **Rule:** Go value-copy semantics are part of the translation. Struct
  assignment, parameter passing, and return copy every field; a nested
  value struct is copied with it, while slice/map/pointer fields keep
  sharing their backing store. TS objects are references, so wherever Go
  copies a struct and then mutates the copy, the port clones to exactly
  the depth Go copies — value-struct fields recursively, reference
  fields shared — and wherever Go shares through a pointer/slice/map,
  the port must not deep-clone, or mutations Go makes visible disappear.
  Canonical case: `PresentApp` (`internal/services/app_service.go:209`)
  takes `config.AppConfig` by value and redacts `app.AccessToken` and
  the nested `app.Keys` fields on the copy; a shallow TS spread shares
  the nested `Keys` object, so the same redaction would erase the
  stored credentials for every later caller. Rebinding a map field on
  the copy (`app.AdditionalSigningKeys = nil`) is safe in both
  languages; mutating that map's entries would be shared in both.
  *Verify:* unit test per copy-then-mutate site (redaction leaves the
  source app, including nested `Keys`, intact; shared-map mutation
  stays visible); review of by-value struct parameters.

- **Rule:** Acronym renaming is a closed table, applied everywhere in
  the name, not only leading runs *(pilot: notes-d1 defect 3, D2
  README)*. Camelized acronyms (inside a name / leading or alone):
  `ID`→`Id`/`id`; `URL`→`Url`/`url`; `UUID`→`Uuid`/`uuid`;
  `IP`→`Ip`/`ip`; `DB`→`Db`/`db`; `HTTP`→`Http`/`http`;
  `JSON`→`Json`/`json`; `API`→`Api`/`api`; `SQL`→`Sql`/`sql`;
  `TLS`→`Tls`/`tls`; `MCP`→`Mcp`/`mcp` (`AuthenticateMCPToken`→
  `authenticateMcpToken`). Algorithm/format acronyms stay uppercase
  inside a name, as the pilot judge contracts fixed them: `RSA`,
  `PEM`, `SHA256`, `TTL` (`signRSASHA256`, `parseRSAPrivateKeyPEM`,
  `privateKeyPEM`, `immutableCacheTTLSeconds`); leading, they lowercase
  as one word like any leading run (`PEMBlock`→`pemBlock`). One
  recorded exception, extended beyond exported functions: a **final**
  `UUID` stays `UUID` in function, method, and field names alike
  (`convertSHA256HashToUUID`, `toPgUUID`, a `…UUID` method/field);
  non-final `UUID` follows the table. A leading acronym run
  lowercases as one word (`URLValue`→`urlValue`,
  `HideIPAddressInLogs`→`hideIpAddressInLogs`, `GetDBURL`→`getDbUrl`,
  `ObserveIngestLimitPerIP`→`observeIngestLimitPerIp`,
  `IsValidURL`→`isValidUrl`, `GitURL`→`gitUrl`,
  `NumericID`→`numericId`). Any acronym not in this table, and any
  name not derivable from it, is a recorded rename (and a table
  amendment), never a per-file invention.
  *Verify:* `lint` rename-table check against the inventory.
- **Rule:** Collision resolution has exactly four forms, recorded in
  `MAPPING.tsv` notes *(pilot: notes-d1 defect 4, D2 jobs)*:
  (a) exported/unexported pair colliding after renaming
  (`NamePattern`/`namePattern`): the exported symbol keeps the
  mechanical name, the unexported one gains the suffix `Internal`
  (`namePatternInternal`) — merging them into an overload that leaks
  internal parameters as public API is forbidden.
  (b) field/method collision in one type (jobs `workers` field vs
  `Workers()`): the method keeps the mechanical name, the field gains
  `Internal`. (c) shadowing a JS global or an `Error` member: the type
  gains its package prefix (`validation.Error`→`ValidationError`), and
  a raw field colliding with `Error.message`/`name`/`stack`/`cause`
  gains the suffix `Text` (`messageText`) while `message` keeps Go's
  formatted `Error()` text. (d) method vs type with the same mechanical
  name (type `Config`, method `Config()`→`config`): inside the class
  the member namespace is separate from the module type namespace, so
  neither is renamed; if the method is lifted out of the class
  (nil-receiver standalone function, §1, or an interface+factory form)
  where it would collide with the type's value-space name, the lifted
  function gains its receiver-type prefix (`cacheConfig`-style:
  `<receiverType><Method>` in camelCase) and the type keeps its name.
  *Verify:* `lint` collision inventory.
- **Rule:** Struct representation *(pilot: notes-d1 defect 2)*: a Go
  struct with methods, or one that is copied/mutated, becomes a class
  with zero-value field initializers and a partial-object constructor;
  embedded structs become `extends` (promoted-field conflicts resolved
  per §4, not by nesting). A pure data struct that is only constructed
  and read may be an interface + factory only if the whole package
  uses that form; mixing forms for one type across files is forbidden.
  Value-copy sites clone to exactly Go's depth (§1 copy rule); a
  shallow-copy accessor must say which fields stay shared. JSON
  emission is an explicit `marshal<Name>(value): string` per struct
  (field order, `omitempty`, nil-vs-empty, embedded flattening,
  `json:"-"`, RawMessage compaction, bigint decimal) and decoding a
  matching `decode<Name>` (§4); there is no generic serializer and no
  `toJSON`. Marshal/decode pairs are generated from struct tags,
  never hand-translated (D-21, `stage4-freeze.md` section 2) — the
  pilot measured types.go at 2.10x TS expansion from this
  boilerplate.
  *Verify:* `golden` per struct; review of copy sites.
- **Rule:** Package-level variables become module-level `let`/`const`
  only when they are plain data with a constant or pure initializer
  (§1 init rule); a package variable whose Go initializer reads the
  environment, registers something, or depends on initialization order
  is **not** a module initializer — it is explicit state set by an
  `init…()` call from the composition root (env-default capture
  included, §14). Registration-style and registry state (metrics vecs,
  default registerer) likewise becomes explicit state behind the
  stage-4 frozen interface with a test-reset hook that reproduces
  Go's reset semantics exactly (what reset does *not* clear is part
  of the contract) *(pilot: notes-d1 defect 6)*.
  *Verify:* reset-semantics unit tests; `lint` initializer purity.
- **Rule:** Nil-receiver methods *(pilot: double-d2 C-7)*: where Go
  guards `c == nil` (cache `Delete`, jobs `Stop`/`Enqueue`/`Get`/
  `Cancel`), the port keeps the guard reachable — a standalone
  function taking `T | null`, or a static — never a method that
  silently assumes non-null. Dropping the guard is a divergence.
  *Verify:* unit test per nil-receiver site.
- **Rule:** Declaration order vs class grouping *(pilot: D2 README)*:
  methods stay in Go declaration order inside the class; free
  functions that Go declares between methods (factories) move after
  the class only when TS syntax forces it, and the move is recorded.
  *Verify:* adversarial review.
- **Rule:** Go stdlib emulation has one home, frozen at stage 4
  *(pilot: notes-d1 defect 1)*: the ported encoders/formatters/parsers
  these rules require (`url.Parse`, `strconv`, `fmt` subset, JSON
  quoting/compaction, Go time, unicode predicates) live in
  `internal/gostd/`, whose file list, API surface, and import
  boundary are frozen (D-20, `stage4-freeze.md` section 1, including
  the sole `PortError` import exception). No bundle may invent its
  own stub shape; pilot stubs
  (`scripts/porting/pilot/src/stubs/`, 867 LOC) are throwaway evidence
  of the required surface, not the home. Context packaging ships stub
  *signatures*, not bodies. *Verify:* `lint` import-boundary check.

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

- **Rule:** Narrower widths wrap at their width, not at 64. `int32`/`uint32`/
  `int16`/`byte` arithmetic, conversions, and shifts use
  `BigInt.asIntN(32, …)`/`asUintN(8, …)` etc. when the value can overflow, or
  a checked `number` path that masks with `| 0`/`>>> 0` only where the Go
  width is exactly 32. Go `int`/`uint` are 64-bit on every target platform
  here; treat them as `int64`/`uint64`. Conversions of *variable* values
  truncate modulo 2^width (for `x := 300`, `int8(x) == 44`); a constant
  conversion that overflows does not compile at all (`int8(300)` is a
  compile error, not 44), so a ported constant table must be checked
  against Go's compile-time range rules, not just wrapped. The same
  applies to float→int (Go truncates toward zero and the
  result for out-of-range/NaN is implementation-defined — pin the observed
  amd64/arm64 behavior in a golden vector before relying on it).
  *Verify:* `golden` width/conversion table.
- **Rule:** `float32` is not `number`. Where Go computes in `float32`, wrap
  each operation with `Math.fround`. `math.Round` rounds half away from
  zero; JS `Math.round` rounds half toward +∞ (`Math.round(-1.5) == -1`,
  Go gives −2) — use a ported rounding helper wherever Go rounds.
  `strconv.ParseFloat`/`FormatFloat` accept/emit Go syntax (`1e+06`,
  hex floats, `Inf`/`NaN` spellings) that `Number()`/`String()` do not;
  config and protocol parsing goes through ported parsers (§14 for config).
  *Verify:* `golden` float table incl. negative halves, subnormals, `1e21`.
- **Rule:** `time.Duration` is an `int64` nanosecond count. Durations that
  can exceed ~292 years overflow in Go. The two textual forms are not
  interchangeable: in **JSON** a `Duration` is a plain number of
  nanoseconds (`encoding/json` has no duration grammar; e.g.
  `types.Update.CreatedAt` `json:"createdAt"` and
  `config.AppConfig.CreatedAt` `json:"createTime,omitempty"` emit the
  raw int64 count, which those fields abuse as a Unix-nanos timestamp —
  emit the count unchanged, never an RFC 3339 or `1h30m` string). Only
  **config/env and log text** use Go's `ParseDuration`/`String` grammar
  (`1h30m`, `300ms`, unit required, bare `0` allowed) via a ported
  parser/formatter, never `Number` seconds silently. Millisecond
  truncation at JS timer boundaries is explicit.
  *Verify:* `golden` duration JSON-number and parse/format tables;
  config `differential`.

- **Rule:** Bounded-int `number` exception, criteria *(pilot: notes-d1
  defect 5, double-d2 C-5/R-8)*: a Go `int`/`int64` field, parameter,
  return, or constant may be `number` only when **all** hold: (a) the
  value is bounded by a protocol/config/check constraint far below
  2^53 (TTL seconds, body-size limits, percentages, counts of rows in
  one response, protocol version after range check); (b) no arithmetic
  on it can overflow that bound or wrap in Go (no `int64` duration
  multiplication, no timestamp-nanos); (c) it never crosses JSON/DB as
  a 64-bit value. Otherwise `bigint`, including plain `int` counts
  whose bound is not provable from the code. Untyped Go constants take
  the type of their use site under the same test (`1 << 20` body limit
  is `number`; a nanosecond constant is `bigint`). The choice is
  recorded per symbol in the rename/type inventory; mixing both for
  one concept across a package boundary is forbidden. *Verify:*
  `lint` type inventory; `golden` at the stated bound.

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

- **Rule:** `fmt` formatting is a semantics surface. `%q` produces a Go-quoted
  string (escapes, `\xNN` for invalid bytes, `\u` forms) — 100 uses in MIT
  production code, many in error messages and cache keys; `%v`/`%+v`/`%#v`
  of structs/maps/slices, `%T`, width/precision, and `%w` (§5) each need the
  ported formatter for the shapes actually used. Template literals are only
  equivalent for plain `%s`/`%d` of already-formatted values. A `%!verb(BADTYPE)`
  outcome in Go means the format string itself is part of the contract.
  *Verify:* `golden` format table per verb/shape used; `differential` error
  bodies.
- **Rule:** `regexp` is RE2: no backreferences, no lookahead, leftmost-longest
  is *not* the default (leftmost-first, like JS, for `Compile`), `(?i)` and
  bracket character classes are Unicode-aware, and the Perl classes
  `\d`/`\w` are ASCII-only in RE2. In JS they are ASCII-only too —
  **except** `\w` under both the `i` and `u` flags together: Unicode
  simple case folding then admits the two non-ASCII code points that
  fold into ASCII word characters, U+212A KELVIN SIGN (folds to `k`)
  and U+017F LATIN SMALL LETTER LONG S (folds to `s`), so
  `/\w/iu` matches both while `/\w/u`, `/\w/i`, and `/\w/` match
  neither (verified locally 2026-12-31). `/\d/` gains nothing from
  either flag (no non-ASCII digit folds to an ASCII one), and `é`
  matches `\w` under no flag combination; only `\p{...}` classes are
  Unicode in either language.
  `\s` differs outright: RE2 `\s` is
  `[\t\n\f\r ]`, while JS `\s` additionally matches `\v` and Unicode
  spaces (NBSP, U+2028, U+3000, …), so a ported `\s` becomes the explicit
  RE2 set, never JS `\s`. The 5 production patterns
  (config/apps, expoimport history, upload manifest key, log redaction,
  signing-key AWS id) translate pattern-by-pattern with a golden table each;
  do not add the `u` flag by reflex, and never combine `i`+`u` on a
  pattern containing `\w` without the Kelvin/long-s rows below.
  Replacement strings differ too: Go
  `$1`/`${name}` vs JS `$&`/`$$` rules. *Verify:* `golden` per pattern incl.
  non-ASCII digits/letters and U+212A/U+017F against any `\w`;
  `lint` inventory of regex literals in ported code.
- **Rule:** URL escaping has three different Go functions and they are not
  interchangeable: `url.QueryEscape` (space→`+`), `url.PathEscape`
  (space→`%20`, segment mode), and `url.URL.String()` re-encoding of parsed
  components. `encodeURIComponent` matches none of them exactly (it leaves
  `!'()*` unescaped). Port the escaper for the call site; the same applies
  to `base64` variants (`StdEncoding` vs `RawURLEncoding` etc. — padding and
  alphabet are observable in tokens) and hex (lowercase). *Verify:* `golden`
  escape tables over the full ASCII range.
- **Rule:** `strings`/`bytes` function semantics are per-function, not
  per-language: `Split` with empty separator splits after each UTF-8
  sequence, `Fields` splits on Unicode space, `Title`-style casing and
  `ToLower`/`ToUpper` use Unicode simple fold (JS uses full mappings —
  `ß`→`SS` differs), `Compare`/`Index` are byte operations. Where the input
  is protocol- or attacker-controlled, port the predicate; where it is a
  known-ASCII identifier, record that assumption in a comment-free
  divergence note only if behavior could differ. *Verify:* `golden` string
  table incl. `ß`, `İ`, combining marks, invalid UTF-8 (as bytes).

- **Rule:** Lone surrogates are rejected, never substituted, on every
  hashing/signing/bucketing/encoding path *(pilot: double-d3 missing
  3)*: a JS string containing an unpaired surrogate throws `TypeError`
  before `TextEncoder` runs (astral pairs are valid and must pass —
  test with a surrogate-range scan under the `u` flag, which admits
  pairs). Where the input can be arbitrary bytes the API takes
  `Uint8Array` instead (§9), making the case unrepresentable. Silent
  U+FFFD substitution is permitted only where Go itself substitutes
  (JSON marshal of invalid UTF-8, §4) and is then the ported encoder's
  explicit behavior. *Verify:* `golden` lone-surrogate vectors per
  entry point.
- **Rule:** `%q` printability follows Go's `strconv.Quote` table
  (Unicode categories as Go's `unicode.IsPrint` defines them), ported
  in the stdlib module (D-20), not approximated per file with JS
  category regexes *(pilot: double-d2 C-8, D2 README)*. Non-ASCII
  printable runes stay literal; control/non-printable runes take
  hex/unicode escape forms. *Verify:* `golden` %q table incl.
  non-ASCII, combining, and control runes.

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
  (`DisallowUnknownFields`, duplicate-key handling per the decoding
  rule below — last value for scalars except JSON `null`, which is a
  no-op on non-pointer targets, merge for struct/map targets,
  not a blanket last-wins — number-into-interface as float64
  vs `UseNumber`). *Why:* one byte of
  difference invalidates signatures; one leniency difference accepts
  payloads Go rejects. *Verify:* `golden` byte equality + `cross-verify`
  signatures; `differential` malformed-payload cases.
- **Rule:** Decoding into a struct is not `JSON.parse` + property reads.
  Go's decoder (a) matches object keys to fields **case-insensitively**
  as a fallback when no exact tag/name match exists, with exact matches
  winning over folded ones; (b) on **duplicate keys** keeps the last
  value for scalar fields but **merges** into the same struct/map
  target across occurrences (a second occurrence of a struct-valued key
  overwrites only the fields it carries, and map entries from the first
  occurrence survive; a slice-valued key has its length reset and is
  refilled by the second occurrence — but see (e), the refill reuses
  the backing array);
  (c) leaves absent fields at their pre-populated values when decoding
  into a non-zero struct;
  (d) treats JSON **`null` as a no-op on non-pointer targets**: `null`
  into a string/number/bool (or struct) field leaves the current value
  untouched, so `{"a":1,"a":null}` decodes `a` as 1, not 0, and a
  `null` member does not clear a pre-populated field. `null` only
  writes where the target can hold nil — pointer, slice, map,
  interface, `[]byte` — and there it sets nil, clearing any earlier
  duplicate or pre-populated value. (A type implementing
  `UnmarshalJSON` is instead *called* with `null`; none exists in MIT
  production code at the pin, re-check at sync.) A decoder that maps
  `null` to a zero value or `undefined` silently diverges on exactly
  the duplicate-key and pre-populated cases above;
  (e) **reuses slice backing storage**: decoding a JSON array into a
  slice resets its length and refills element by element *in place*
  up to the existing capacity, so existing elements are decoded into,
  not replaced. For struct (or map) elements, fields/entries the new
  element does not carry **survive from the previous contents** — this
  applies both to a pre-populated slice passed to the decoder and to
  the second occurrence of a duplicate slice-valued key, whose
  elements merge into the first occurrence's elements field-wise.
  Scalar elements are overwritten (subject to the `null` no-op in
  (d)); elements beyond the new length are dropped by the length
  reset, and growth past capacity allocates fresh zero elements.
  A ported decoder (or a per-endpoint field
  mapper) must reproduce all five where the Go call site relies on
  them; `JSON.parse` silently implements none of them (last-wins whole
  value, case-sensitive, `null` overwrites, fresh arrays). Where
  strictness is a security boundary
  (auth, signing inputs), record whether Go's leniency is preserved or
  deliberately diverged — never drift into either by accident.
  *Verify:* `golden`/`differential` decode table: case-variant keys,
  duplicate scalar keys, duplicate struct-valued keys with disjoint
  fields, exact-vs-folded key collision, `null` after a value and
  into pre-populated scalar vs pointer/slice/map fields, duplicate
  slice-valued keys whose struct elements carry disjoint fields,
  decode into a pre-populated slice of structs.

- **Rule:** `json.RawMessage` (13 production uses) is preserved bytes, not a
  parsed value — but Go does not emit it verbatim. On marshal (top-level
  or embedded in a struct) `encoding/json` compacts it: insignificant
  whitespace is removed and, when HTML escaping is on (the default),
  `<`/`>`/`&` inside its strings are escaped as `\u003c` etc., while
  number literals (`1.0`, `1e2`) and duplicate keys survive compaction
  unchanged. A nil RawMessage marshals as `null`; an **empty non-nil**
  RawMessage and an invalid-JSON RawMessage are **marshal errors**, not
  `null` and not passthrough. The TS representation is a branded
  byte/string type that the ported encoder compacts and escapes exactly
  as Go does (fixtures `raw-message-compacted`, `raw-message-nil`,
  `raw-message-empty-error`, `raw-message-invalid-error` in
  `scripts/judge/fixtures/go-json.json`) and decoders do not re-serialize
  into a parsed value. *Verify:* `golden` RawMessage round-trip incl.
  whitespace, HTML-escapable strings, number literals, duplicate keys,
  nil, empty, and invalid.
- **Rule:** Embedded structs flatten, promoted fields conflict by depth, and
  `,string` tags quote numbers/bools. A ported type must reproduce the
  flattened field set and order of the Go struct (including fields promoted
  from embedded types in other packages) rather than nesting an object.
  Custom `MarshalJSON`/`UnmarshalJSON` (none in MIT production code at the
  pin — re-check at sync) would be ported as encoder hooks, never
  approximated by `toJSON`, whose invocation rules differ.
  `time.Time` marshals as RFC3339Nano (§8); `time.Duration` as a nanosecond
  number. *Verify:* `golden` per struct type with embedding/tags.
- **Rule:** Encoder framing is part of the bytes: `json.Marshal` emits no
  trailing newline, `json.Encoder.Encode` appends one, `MarshalIndent`
  uses Go's indent/escape rules. Decoding must reject or accept trailing
  data exactly as the call site does (`Decoder.Decode` once vs
  `Unmarshal` whole-input). *Verify:* `golden` framing cases;
  `differential` trailing-garbage payloads.

- **Rule:** Decoder surface mirrors the encoder *(pilot: notes-d1
  defect 8)*: `decode<Name>(bytes, existing?)` per struct, preserving
  §4 decoder semantics (case-insensitive fallback, duplicate merge,
  null no-op, slice backing reuse) including int64 precision — a
  raw-token scan where numbers can exceed float64. `JSON.parse` +
  property reads is forbidden for struct decoding; a last-wins helper
  that drops duplicate-key merge is a defect, not a stub. Helpers a
  decoder needs live in the stdlib module (D-20), not appended at the
  end of the translated file breaking declaration order. *Verify:*
  `golden` decode table (§4) per struct with duplicates/nulls.

## 5. Errors

One convention, everywhere. Mixing conventions per file is forbidden.

**Decided in stage 2 (semantics frozen; only the physical home may move at
the stage-4 interface freeze):** thrown typed errors only — no `Result<T,E>`
return convention anywhere, including new TS-only code. The base class is
`PortError extends Error` with readonly `code: string`, `causes: unknown[]`,
and `cause` mirroring `causes[0]`; it and the `errorsIs`/`errorsAs` helpers
live in one dependency-free module (`internal/types/errors.ts`, TS-only,
to be created with the first translated package,
recorded in `MAPPING.tsv`) so no package imports another package just for the
base type. A Go sentinel `ErrFoo` becomes an exported singleton instance of
a `PortError` subclass (or `PortError` itself) in the TS file mirroring the
Go file that defines it, with `code` equal to the Go sentinel name verbatim
(`"ErrBlobVerificationUnavailable"`) — codes are never renumbered, translated,
or namespaced per package, because two packages may define same-named
sentinels and identity, not the code string, is the check: `code` is a
diagnostic label for logs and error rendering, and matching an error by
its `code` string is forbidden — two same-named sentinels from different
packages share a code and must not match each other, and a wrapped or
re-created error carrying the same code is not the sentinel. There is no
central sentinel registry file; the registry is the set of exported
sentinels, inventoried by script for the traversal tests below. Throwing a
non-`Error` value is forbidden. `error.stack` text is not a contract and
must not be parsed; `error.name` equals the class name.

- **Rule:** Errors are thrown typed `Error` subclasses carrying a stable
  `code` and a `cause` chain. Go sentinel errors (`errors.Is` targets)
  become exported sentinel instances checked by **identity only** (via
  `errorsIs`, below) — never by `code` string and never by message
  substring. `errors.As` targets become `instanceof`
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

- **Rule:** Error *values* Go compares with `==` (not just `errors.Is`) keep
  identity: the same singleton instance is thrown/wrapped everywhere, never
  re-created per throw site. Conversely, errors Go creates fresh per call
  (`fmt.Errorf` without `%w`, `errors.New` at the site) must not be interned
  into a shared instance that callers could mutate or identity-match.
  *Verify:* unit identity tests per sentinel; review of throw sites.
- **Rule:** `panic` sites that guard programmer error (router registration
  panics, unknown cache/objectstore mode, invalid bucket prefix — 16
  production sites outside tests) throw at the same program point with the
  same message and are *not* recovered by request middleware: in Go they
  crash startup/registration, so in TS they fail bootstrap. Only the two
  Go `recover` sites (logging middleware, prewarm) recover, with Go's
  response/log outcome. *Verify:* bootstrap-failure `differential`;
  `mutation` (swallow a registration panic → red).

- **Rule:** Sentinel standard form, no variants *(pilot: double-d3
  missing 6)*: the §5 decided form is the only form — exported
  singleton `PortError` (subclass) instance, `code` = Go sentinel
  name, identity checked via `errorsIs`/`errorsAs` over `causes[]`.
  Pilot editions invented `.sentinel` properties and shard-local
  `PortError` classes; both are forbidden in fan-out. The shared
  `internal/types/errors.ts` is created with the first translated
  package and imported by every later one; a file that cannot import
  it yet is not translated yet. *Verify:* `lint` (one PortError
  definition in the tree; no `.sentinel` property).
- **Rule:** Ad-hoc `fmt.Errorf` without a sentinel *(pilot: double-d2
  C-8)* maps to a fresh `PortError` with `code: "Error"` and the exact
  message — no invented per-site code, no plain `Error`. Inventing a
  code creates a checkable identity Go does not have. *Verify:*
  `golden` message table; review of throw sites.
- **Rule:** Always-nil error returns *(pilot: double-d2 C-9)*: where
  Go's signature returns `error` because an interface implementation
  can fail (cache `Set`/`Clear`/`TryLock`/`Sadd`/`Scard`/`Incr`), the
  TS signature keeps the throw channel even when this implementation
  never throws — it stays throwing-shaped per the interface, never
  narrowed to a bare value that breaks substitutability against the
  Redis implementation. Narrowing is allowed only when the Go type is
  concrete and no interface in the tree includes the method. The same
  substitutability covers async coloring (§6): if the interface method
  is `async` (returns `Promise<…>`) because some implementation touches
  WebCrypto/I/O, **every** implementation is `async` with exactly that
  return type, including one that never awaits and never throws — a
  sync implementation must not narrow the return to a bare value, and
  callers must not special-case the sync-looking implementation.
  *Verify:* interface-conformance compile check per implementation
  pair, including return-type (Promise) identity.
- **Rule:** Typed struct errors *(pilot: notes-d1 defect 7)*: a Go
  error struct with exported fields callers read (`validation.Error`)
  becomes a `PortError` subclass carrying those fields (renamed per
  §1 collision rule), matched by `errorsAs`; constructors that return
  the error value in Go return it in TS — only call sites that return
  it as `error` throw it. *Verify:* unit tests reading fields through
  a wrap.
- **Rule:** Stdlib error message fidelity is budgeted stub-layer work
  *(pilot: notes-d1 defect 10)*: where Go surfaces a stdlib error text
  (JSON syntax, time parse, URL parse), the ported parser in the
  stdlib module (D-20) reproduces the format; a reduced message is a
  recorded divergence per call site, never silent. *Verify:*
  `differential` error bodies.

## 6. Concurrency

- **Rule:** Goroutine → `async` function, but every `await` is a preemption
  point Go does not have at that spot. Absence of a blocking call does
  **not** make a Go check-then-act sequence atomic: goroutines run in
  parallel and preempt at almost any point, so only Go's actual
  synchronization (mutex, atomic, channel hand-off, DB constraint/lock)
  provides atomicity, and the port must identify and reproduce that
  mechanism rather than assume the sequence was safe. An unsynchronized
  Go check-then-act is a data race in Go too — record it as such; do not
  claim parity for its outcomes, and do not silently "fix" it either
  without a recorded divergence. In TS a purely synchronous section is
  atomic with respect to other JS tasks on the same event loop, which
  is *stronger* than Go and may replace a mutex held only around
  synchronous state (below) — but the section must stay synchronous:
  never insert an `await` between check and act, and if the TS version
  must await (e.g. WebCrypto), re-validate after the await or hold the
  same lock Go holds. Neither language's in-process atomicity extends
  across processes/instances; where Go relies on the database, the port
  relies on the database.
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
  handling. An async function passed where a void callback is expected
  is the same defect (its rejection has no observer). *Why:* unhandled
  rejections crash Node, vanish on edge runtimes, and lose writes
  silently. *Verify:* `lint` as a merge gate
  *(stage-12)*: `scripts/porting/check-floating-promises.mjs` implements
  the `@typescript-eslint/no-floating-promises` /
  `no-misused-promises` semantics that are unambiguous — floating
  expression statements (logical/conditional leaves included) and
  async arguments to void-callback parameters — on the pinned
  TypeScript compiler API, instead of adding an ESLint stack as a new
  dependency (section 12). Assignments (stored for a later observer),
  terminal `.catch(...)` / `.then(onOk, onErr)` chains, and `void`
  (the explicit supervised-background acknowledgement, matching
  typescript-eslint's `ignoreVoid` default; the supervision itself is
  reviewed) do not fire. Test files are out of scope: `node:test`'s
  `test()` returns a runner-supervised promise.
- **Rule:** CPU-bound work must not block the event loop beyond runtime
  limits (Workers CPU time). Where Go parallelizes with goroutines for CPU,
  the TS design states its chunking/offload explicitly instead of assuming
  parallelism. *Verify:* `conformance` load smoke on the strictest runtime.

- **Rule:** `sync` primitives map by what they protect, not by name:
  - `Mutex`/`RWMutex` (11 fields, 10 files) held only around synchronous
    state → no lock at all, but the critical section must stay synchronous
    (no `await` introduced inside it, §6 first rule). Held across a blocking
    call in Go → an explicit async mutex with FIFO waiter order stated;
    `RWMutex` reader parallelism is only reproduced if observable.
  - `sync.Once` (12 files, mostly lazy client/cache singletons) → memoized
    promise/value, with failure semantics reproduced per site, because
    the obvious mapping is not equivalent. In Go, if `Do`'s function
    panics, the Once is still done: the panic propagates to that one
    caller, callers blocked in `Do` return normally, and every later
    `Do` returns immediately without re-running the function **and
    without replaying the panic** — later callers observe whatever
    (possibly half-initialized or zero) state the failed function left.
    A memoized rejected TS promise instead replays the rejection to
    every concurrent and future caller, forever. The Go-faithful port
    memoizes the outcome: first caller gets the throw, later callers
    proceed with the state as left (and must not be handed a silently
    re-run initializer). Propagating the cached failure to later
    callers, or retrying on failure, may be safer but is a divergence
    to record per site, never the silent default. Several sites reset
    the Once for tests (`once = sync.Once{}`), which becomes an explicit
    reset hook, test-only.
  - `WaitGroup` (1 production site) → counted promise join that waits for
    all, including failures, in Go's completion semantics.
  - `atomic` (3 sites: handler pointer swap, counter, bool) → plain field
    access is atomic enough in single-threaded JS, but the *visibility*
    contract (readers see old or new handler, never torn) must be kept by
    swapping one reference, not mutating fields in place.
  - `singleflight` (3 sites: secret cache, patch cache, manifest compose)
    → in-flight promise map keyed identically, with Go's semantics: waiters
    share the result *and* the error, the key is forgotten on completion,
    and a waiter's cancellation does not cancel the shared call.
  *Verify:* unit tests per primitive site; concurrent `differential`
  sequences (duplicate manifest compose, duplicate secret refresh).
- **Rule:** Fire-and-forget goroutines (prewarm ×6, secret refresh, branch
  cleanup, bucket-migration lease renewal) become supervised background
  tasks: started through one helper that attaches error handling identical
  to Go's (prewarm recovers and logs; lease renewal stops on channel close),
  never a bare floating promise (§6). On edge runtimes they additionally
  need the platform's wait-until mechanism or they may be killed at response
  end — that wiring lives in `platform/`, and a prewarm that silently never
  runs on one runtime is a conformance failure, not an optimization.
  *Verify:* `conformance` background-completion case per runtime.
- **Rule:** Timers: `time.After`/`NewTimer`/`NewTicker`/`Sleep` (ticker in
  bucket-migration lease renewal, sleep in migration retry and instance
  registration) map to clock-interface timers (§8), not raw `setTimeout`,
  so the judge can fix time. Go ticker drops ticks for slow receivers;
  `setInterval` queues differently — state the policy per site. A timer
  that outlives its request must be cleared on every exit path (Go timer
  leak patterns do not need reproducing; observable timing does).
  *Verify:* fake-clock unit tests; lease-renewal `differential`.
- **Rule:** `runtime.NumCPU()` (errgroup limits in bucket/objectstore/
  deployment paths) has no edge equivalent. Concurrency limits derived from
  it become a platform-provided value with a recorded per-runtime default;
  the limit is a performance knob only where Go's observable behavior
  (ordering, partial-failure shape) does not depend on it — where it does,
  the dependence is a gap-inventory item. *Verify:* `conformance` with
  limit=1 and limit=large producing identical state.

- **Rule:** Async coloring is explicit and propagates *(pilot:
  double-d3 missing 4)*: a Go-sync function becomes `async` iff its
  body (transitively) touches WebCrypto (`subtle.digest/sign/verify/
  encrypt/decrypt/importKey/generateKey`), I/O, or an injected async
  seam; every caller up to a request/job boundary becomes `async` in
  the same change — no sync wrapper that blocks, caches a promise
  without stating it, or splits one Go function into sync/async twins.
  Cache-key and bucket checks in request paths are async for this
  reason; their callers re-validate state after the `await` (§6 first
  rule). The inventory of sync-to-async conversions per package is
  part of the stage-4 interface freeze (D-22) — frozen before fan-out,
  not recorded ad hoc at translation time; fan-out may only add
  entries through a freeze amendment, and a function that stays sync
  must not call an async one. *Verify:* `lint` floating-promise + async
  inventory diff against the frozen inventory; integration composition
  tests.
- **Rule:** Dependency stub contract *(pilot: double-d3 missing 8)*:
  an untranslated dependency is an injected interface whose shape is
  taken from the Go interface/call sites and frozen at stage 4 with
  the other interfaces; two shards inventing different shapes for one
  dependency is a merge blocker, reconciled by the integrator, not by
  adapters in translated files. Pilot stub shapes are evidence, not
  contracts. *Verify:* stage-4 interface freeze checklist.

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

- **Rule:** `context.Background()`/`context.TODO()` at a call site (e.g.
  CDN presign) means *no* deadline and *no* cancellation — port it as an
  explicit never-aborting signal, and record it; do not "helpfully" attach
  the request signal, and do not leave `TODO` sites unexamined at sync time
  (each is a latent upstream decision). Derived deadlines compose by
  minimum: a child `WithTimeout` never extends a parent deadline, and
  `AbortSignal.timeout` composition must preserve which deadline fired
  where Go branches on `DeadlineExceeded` vs `Canceled`. *Verify:*
  `differential` deadline-composition cases; `lint` inventory of
  never-aborting signals.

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

- **Rule:** Wall-clock vs monotonic: Go `time.Now()` carries a monotonic
  reading used by `Since`/`Until`/comparisons within the process; JS has
  `performance.now()` for monotonic and `Date` for wall. Elapsed-time logic
  (cache expiry, lease TTL, logging duration) uses the injected clock's
  monotonic source; persisted/compared-across-process values use wall time.
  Mixing them (storing a monotonic reading, comparing wall times across a
  clock step) is a defect. Time-zone/location: Go formats in the location
  attached to the value (mostly UTC, some local); the ported formatter
  takes the offset explicitly — the runtime's local zone must never leak
  into output. *Verify:* `golden` format table with offsets; fake-clock
  expiry tests.
- **Rule:** UUID generation is version-4 random from the injected RNG
  interface (§8), lowercase hyphenated. UUID *parsing* accepts exactly the
  forms `google/uuid` accepts at that site (braced, URN, raw hex variants
  differ by function: `Parse` vs `ParseBytes` vs `Validate`). Where a UUID
  is derived from a hash (update IDs from SHA-256 prefixes), it is a
  deterministic construction, not a random UUID — port the byte layout
  including version/variant bit setting exactly as Go does or does not.
  *Verify:* `golden` parse/derive tables.

- **Rule:** Injected clock contract *(pilot: double-d2 C-6)*: one clock
  interface, frozen at stage 4, with two readings and one paired
  snapshot — `nowMonotonicNs(): bigint` (nanoseconds, monotonic, for
  expiry/elapsed/lease logic), `nowWallNs(): bigint` (Unix-epoch
  wall-clock nanoseconds), and `now(): { wallNs: bigint;
  monotonicNs: bigint }`. The wall return type is decided: a single
  `bigint` nanosecond count, not `Date` (millisecond truncation, §8)
  and not a `{seconds, nanos}` pair (two fields every caller must
  normalize and compare pairwise); one scalar compares, subtracts,
  and feeds the §8 formatter and `time.Duration` arithmetic directly,
  and conversion to `Date`/`{seconds, nanos}`/milliseconds happens
  explicitly at timer/driver/wire boundaries. Fractional-millisecond
  and plain-millisecond clocks are forbidden in mirrored code.
  Consistency: code that needs wall and monotonic for the same event
  (a log line's timestamp plus its elapsed time, a lease's wall expiry
  derived from a monotonic deadline) must take one `now()` snapshot,
  whose two readings come from a single underlying sample (e.g.
  `performance.timeOrigin` + one `performance.now()` read, or the
  platform equivalent); two separate `nowWallNs()`/`nowMonotonicNs()`
  calls are never assumed mutually consistent, in either order. Two
  shards must never invent incompatible clock units again. *Verify:*
  fake-clock unit tests at nanosecond boundaries and paired-snapshot
  consistency; `lint` clock-interface import.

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
  `platform/` or key-store code. There is no signing-key fingerprint
  function in MIT code at the pin — key identity is (`appId`, `keyId`)
  and the secret cache is keyed by secret name — so no fingerprint
  computation needs porting and none may be invented as a cache key.
  The one hash-of-key derivation that does exist is the self-signed
  certificate serial: first 8 bytes of SHA-256 over the public-key PEM
  string (`internal/services/app_service.go:345`); it needs a golden
  vector when the crypto package is ported, and none exists yet.
  *Verify:* `golden` vectors per PEM flavor; `cross-verify`.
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

- **Rule:** Beyond RSA: JWT minting is HS256 only
  (`internal/crypto/jwt.go:6`, dashboard session + OAuth access tokens),
  but Go *verification* is not pinned: `DecodeAndExtractJWTToken` is a
  bare `jwt.ParseWithClaims` with a keyfunc returning the shared secret
  — no `WithValidMethods`, no `WithExpirationRequired`, no
  `WithAudience`, no leeway option. What Go therefore accepts, beyond
  what it mints: any HMAC algorithm (`HS256`/`HS384`/`HS512` — `none`
  and asymmetric algorithms fail on key type), a token with **no `exp`
  at all** (`exp`/`nbf` are validated only when present; `iat` is not
  validated at all on this path — the pinned jwt v5.3.1 validator
  checks `iat` only when its `verifyIat` option is enabled, and the
  `ParseWithClaims` call here does not enable it, so a future-dated
  `iat` is accepted), and any
  `aud` at the library layer. Call sites add back only some of this:
  OAuth `AuthenticateMCPToken` manually requires exactly the resource
  audience and a present `exp` (`internal/oauth/token.go:290-296`);
  dashboard session/refresh validation and the upload-token check
  require neither `exp` presence nor audience. The port pins `alg` to
  HS256 and requires `exp` at every verification site, compares HMAC
  in constant time, and keeps leeway at Go's zero (a library default
  of 60s leeway is a security divergence). That pinning is an
  **intentional security divergence from Go, not parity**: it rejects
  HS384/HS512 and exp-less tokens Go accepts, is recorded in
  `MAPPING.tsv` and the compatibility table's intentional differences,
  and is judged under layer ③ (§13), with the layer-① differential
  cases for those tokens labeled as expected divergences rather than
  failures. It breaks no token Go mints (HS256 with `exp` everywhere);
  a mixed deployment only diverges for tokens minted outside Go's
  minting path with the shared secret. Numeric-date claims are
  seconds; fractional `exp` handling matches Go. `iat` stays
  unvalidated in the port for parity: a TS JWT library that validates
  `iat` by default must have that check disabled, or the extra
  rejection recorded as a further divergence — it must not slip in
  unrecorded. *Verify:* `golden`
  token table (expired, missing exp, wrong aud, alg=none, HS384,
  fractional exp, future `iat` accepted) with Go-accepts/TS-rejects
  rows marked as the
  recorded divergence; `differential` auth cases.
- **Rule:** Password hashing is bcrypt at `DefaultCost`
  (`internal/crypto/password.go`): `$2a$` hashes and Go's errors are
  observable (existing hashes must verify). Generation **rejects**
  passwords over 72 bytes — `bcrypt.GenerateFromPassword` returns an
  error, wrapped by `HashPassword` as `failed to hash password: …` —
  it does not truncate-and-hash, and neither may the port (a truncated
  hash would silently make distinct long passwords equivalent and
  would not be the hash Go produces, because Go produces none).
  Verification of a >72-byte candidate against an existing hash is
  pinned by a cross-verify vector against Go's actual
  `CompareHashAndPassword` behavior before implementation, not assumed
  to truncate. WebCrypto has no bcrypt; the implementation
  is decided (D-11, `stage4-freeze.md` section 10): a pure-TS
  implementation at `internal/crypto/bcrypt.ts`, `$2a$`
  format-compatible, async with periodic yields. It must verify
  Go-produced hashes and produce hashes Go verifies; edge CPU cost
  at `DefaultCost` is a stage-6 measurement gate, and excess becomes
  a recorded per-runtime restriction, never an algorithm
  substitution (gap inventory G-14). Substituting scrypt/argon2/PBKDF2 for new
  hashes is a divergence requiring explicit approval, because a mixed
  Go/TS deployment must verify each other's hashes. *Verify:*
  `cross-verify` hash vectors incl. 72/73-byte and non-ASCII passwords.
- **Rule:** AES-256-GCM sealed keys: nonce is random per seal from the
  injected RNG, tag is appended (Go `Seal` layout), AAD per the rule above.
  WebCrypto `encrypt` returns ciphertext‖tag in the same layout; the nonce
  length (12) and its storage location in the blob must match Go byte-for-
  byte so existing blobs open. MD5/SHA-512 asset hashing (`CreateHash`)
  and SHA-256 are byte-exact; WebCrypto has no MD5 and `digest` is
  whole-input — bounded-memory hashing uses the pure-TS incremental
  gostd hashers (D-9, `stage4-freeze.md` section 8), golden-vector
  tested, never hand-waved.
  *Verify:* `cross-verify` seal/unseal + hash vectors.
- **Rule:** X.509 certificate generation (`crypto.go` self-signed template:
  serial, subject, validity, key usages) produces DER that clients parse;
  WebCrypto cannot mint certificates. The DER encoder is ported for exactly
  this template shape (D-12, `stage4-freeze.md` section 11:
  `internal/crypto/x509.ts`, no general ASN.1/X.509 library; gap
  G-15); field-for-field equivalence (not byte
  identity — serial/signature randomness) is judged by parsing both certs
  and comparing fields plus signature verification. RSA key generation
  (2048-bit) timing/CPU on edge runtimes is measured in the pilot, not
  assumed. *Verify:* cert field-comparison vectors; pilot timing.

- **Rule:** Signing/hashing entry points take `Uint8Array` *(pilot:
  double-d3 missing 1 — both editions first typed `string` and failed
  the binary-body vector)*: Go `SignRSASHA256(data string)` carries
  arbitrary bytes, so the TS signature is
  `signRSASHA256(data: Uint8Array, privateKeyPEM: string)`. A `string`
  convenience overload, if kept, UTF-8-encodes explicitly and rejects
  lone surrogates (§3); it is never the primary signature. The same
  applies to `createHash` and seal/unseal plaintext. *Verify:*
  `golden` binary-body signing vector; `lint` signature check.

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
  out-of-order application. The 3 Go migrations register through
  `init()` in two forms, and the distinction is load-bearing: two use
  `goose.AddMigrationContext` (transactional), but the asset-mapping
  backfill (`20260913120000_backfill_update_asset_mapping.go:22`)
  registers with **`goose.AddMigrationNoTxContext`** — the Go-code
  equivalent of NO TRANSACTION, because each copied mapping must
  commit independently so an interrupted boot resumes from the rows
  still missing one. A ported registration inventory that records only
  "3 Go migrations" and wraps them uniformly breaks that resume
  property; the runner must carry the per-migration transactional /
  no-transaction flag for Go migrations exactly as for SQL ones. A
  runner that cannot express this does not run migrations; migrations
  stay on the Go runner / CI until it can.
  *Verify:* `db-contract` apply-from-empty + re-run + out-of-order
  cases; NO TRANSACTION inventory diff. Coverage today is partial and
  must not be overstated: `scripts/porting/check-db-contract.mjs`
  inventories only the 8 SQL `-- +goose NO TRANSACTION` annotations.
  It does **not** yet inventory the Go registrations. Required
  extension before any TS runner runs migrations (and before this
  rule counts as gate-verified): the checker must also inventory
  every `goose.AddMigrationContext` / `goose.AddMigrationNoTxContext`
  registration (file, version, transactional vs no-transaction flag)
  against the pin, so the full no-transaction set — 8 SQL + 1 Go
  registration at the pin — is diffed, not just the SQL half.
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

- **Rule:** Driver type mapping is per *column*, frozen in the generated
  query layer, not per-driver default: `uuid` columns ↔ string (lowercase),
  `text[]`/array columns ↔ JS arrays with NULL-element distinction,
  `inet`/`netip` values ↔ their Go text form (zone handling included),
  `interval` ↔ its Go duration/text form, `jsonb` per above, and pgtype
  NULL wrappers (`pgtype.Text` etc.) ↔ `null`, never `""`/`0`. A driver
  that returns `Date` for `timestamptz`, `number` for `int8`, or string
  for arrays is configured with type parsers or rejected at the stage-4
  spike. *Verify:* `db-contract` round-trip matrix over every column type
  present in the 29 tables.
- **Rule:** Error mapping keys on SQLSTATE **and** constraint name where Go
  branches on it (unique-violation handling distinguishes which constraint),
  and preserves `23503`/`23001` restrict/FK distinctions already branched
  on in `internal/database/database.go`. Connection-level failures
  (pool exhausted, statement timeout `57014`, admin shutdown `57P01`) map
  to the same retry/no-retry decision Go makes. *Verify:* `db-contract`
  error matrix; `differential` concurrent-publish 409.
- **Rule:** Resolved by the stage-1 inventory (do not re-litigate per file):
  the only session-scoped mechanism in MIT production code is the session
  advisory lock on startup/migration paths (dedicated connection); there is
  no `LISTEN`/`NOTIFY`, `SET`, temp table, or SQL-level `PREPARE` in MIT
  code, and `FOR UPDATE` appears in 4 sqlc queries, transaction-scoped.
  The request path is therefore transaction-pooler compatible by inventory;
  the driver/pooler choice and the `TryAdvisoryLock` replacement on
  pooled paths are decided (D-4/D-5, `stage4-freeze.md` sections
  4–5: one executor interface, transaction-scoped advisory locks
  only); real-pooler proof is a stage-6 gate. River's hidden
  session use inside the dependency is gap G-07. *Verify:*
  `scripts/porting/check-db-contract.mjs --strict-session`.

- **Rule:** pgtype zero values bind SQL NULL, and UUID spellings are
  per-parser *(pilot: double-d3 missing 2 — both editions first
  emitted the zero UUID)*: a malformed app id maps through
  `ToPgUUID` to a `pgtype.UUID` with `Valid=false`, i.e. the bound
  parameter is NULL, never the zero UUID. The generated layer's type
  table pins, per pgtype, NULL-vs-zero and the accepted spellings of
  the Go parser at that site (`uuid.Parse` accepts braced/URN/raw-hex
  forms; `pgtype.UUID.Scan` skips separator bytes without validating
  them). A canonical-only parser is a divergence. *Verify:*
  `db-contract` malformed-id cases (NULL bind matches nothing);
  `golden` UUID spelling table.
- **Rule:** Executed-SQL constants are formatter-proof *(pilot: D2
  README §10)*: trailing whitespace inside an executed-SQL constant is
  part of the baseline; where a formatter would strip it, the constant
  uses hex escapes for the trailing spaces so the runtime value stays
  byte-equal, and the byte-equality check runs on the runtime value,
  not the source text. Pilot-embedded SQL constants are throwaway; in
  fan-out, executed SQL is owned by the deterministic generator (§10
  baseline (b)) and never hand-copied into repository files.
  *Verify:* runtime byte comparison vs pgdb constants; `lint` no
  hand-copied SQL in repositories.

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

- **Rule:** The router is gorilla/mux semantics, specifically:
  `SkipClean(true)` — **corrected by the stage-3 pilot** *(pilot:
  double-d2 R-1/R-6, rulebook wrong)*: SkipClean only disables path
  cleaning and its redirect; matching proceeds on the **unclean** path,
  so `.`/`..` segments can fill a `{VAR}` variable (empty segments
  cannot — `{VAR}` is `[^/]+`; corrected again by the stage-5
  routing-matrix differential against mux v1.8.1), a route
  registered with a trailing slash can match, and an unknown
  `/api/...` path can answer 405 via the OPTIONS catch-all. The
  earlier wording here ("double slash / dot segment → 404") and the
  matching Go comment in `internal/router/router.go` are both wrong as
  behavior descriptions; implementing them literally was the largest
  idiomatic-edition divergence in the pilot. Unclean paths 404 only
  when no route matches them.
  registration-order matching, `{VAR}` segment variables (no regex-pattern
  variables at the pin), `PathPrefix` subrouters, and the mux MatchErr
  state machine for method mismatch (stage-5 correction: a recorded
  method mismatch is cleared if any later route matcher — including an
  inherited subrouter prefix matcher — matches, so in the production
  table most wrong-method requests answer 404, not 405; only a
  surviving mismatch answers 405 with an empty body), and the
  public-path prefix strip in
  `internal/router/public_path.go`. This is a ported gorilla/mux
  subset in `internal/router/` (D-6, `stage4-freeze.md` section 6),
  not a configured library; the semantics above are not negotiable
  either way. Middleware order (logging → request-meta → geo →
  per-surface CORS/body-limit/auth) is observable in headers and error
  shapes and is preserved exactly. *Verify:* `differential` routing matrix
  (encoded slash `%2F`, dot segments, trailing slash, wrong method,
  prefix-strip edges); stage-1 gate item 1 verifies the 405/404 shapes
  against a live Go server.
- **Rule:** Cookies, CORS, and compression match Go's libraries, including
  their quirks: cookie attribute serialization/order and `SameSite`
  defaults as Go emits them; CORS preflight answered by the dashboard
  middleware with its exact allow-lists (and the `/api` OPTIONS catch-all);
  compression negotiation is substring matching on `Accept-Encoding`
  (`internal/compression`, brotli preferred over gzip) — q-values are
  ignored in Go, so `gzip;q=0` still compresses; reproduce or record a
  divergence, do not silently fix. Brotli/gzip byte output need not match
  Go's encoder, but `Content-Encoding`, `Vary`, and decompressed bytes
  must. *Verify:* `differential` header matrix; decompress-and-compare.
- **Rule:** Outbound HTTP (Expo GraphQL/history clients) matches Go
  `http.Client` at each site: redirect following (default up to 10, method
  rewriting rules), timeout (one client has 5m, one has none — preserve
  per site), and error text shapes that reach logs. `fetch` defaults
  differ (redirect mode, error types); configure explicitly. Structured
  field headers (`expo-manifest-filters` via httpsfv dictionary parsing)
  parse with RFC 8941 semantics, including Go library's error tolerance.
  *Verify:* `differential` against a fixture upstream; `golden` SFV table.
- **Rule:** MCP is streamable-HTTP, stateless, one server per request with
  per-principal tool lists (`internal/mcp/service.go`); tool input schemas
  are reflection-inferred in Go and must be reproduced as explicit schemas
  with identical names/types/required fields — schema drift is client-
  visible. SSE-shaped responses within streamable HTTP follow the SDK's
  framing; there is no WebSocket surface in MIT code at the pin.
  *Verify:* `differential` MCP initialize/tools-list/call sequences;
  schema snapshot comparison.

- **Rule:** Exact 404/405 bytes *(pilot: double-d2 R-3/R-4)*: mux
  method mismatch answers **405 with an empty body**; no-match answers
  Go `net/http`'s `404 page not found` plus newline, with
  `Content-Type: text/plain; charset=utf-8` and
  `X-Content-Type-Options: nosniff`. HEAD body suppression is
  server-layer behavior: the entry point / platform layer owns it, the
  router does not. *Verify:* `differential` routing matrix incl. HEAD.
- **Rule:** Middleware application timing *(pilot: double-d2 R-2)*:
  gorilla/mux applies a router's `Use` chain at **match time** to all
  its routes, including routes registered before later `Use` calls —
  so the `/api` OPTIONS catch-all is wrapped by body-limit and auth
  too, and only CORS short-circuiting keeps preflight unauthenticated.
  Snapshotting the chain at registration is a divergence even when the
  preflight outcome coincides today. *Verify:* `differential`
  preflight + non-preflight OPTIONS cases.
- **Rule:** Path decoding order and the raw target *(pilot: double-d2
  R-5)*: Go matches on the decoded `URL.Path` (`%2F` becomes a segment
  separator before matching, absent `UseEncodedPath`); malformed
  escapes are answered 400 by the Go server before routing, not thrown
  by the router. Fetch `Request.url` additionally normalizes dot
  segments before dispatch, so the router takes the **raw request
  target** as an explicit input from the entry point; matching on a
  Fetch-normalized URL silently changes route selection. *Verify:*
  `differential` encoded-slash/dot-segment/malformed-escape matrix.
- **Rule:** `{VAR:regex}` guard *(pilot: double-d2 R-10)*: no
  regex-pattern variables exist at the pin; a sync-time lint fails if
  upstream adds one, instead of the port silently treating `VAR:regex`
  as a variable name. *Verify:* `lint` route-pattern inventory.
- **Rule:** Header folding, per header *(pilot: double-d3 missing 5)*:
  Fetch `Headers` folds repeated lines with `", "`. Where Go joins
  lines itself (`Header.Values("expo-expect-signature")` in
  `requestedSigningKey`) the join semantics survive folding; where Go
  reads the first line (`Header.Get`) first-line recovery does not.
  Each multi-value header read is inventoried with which of the two it
  is. *Verify:* `differential` duplicate-header matrix.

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
  than a compile error. Caps decided from pilot measurements (decision
  item D-3; pilot observed D1/D3 0, D2 3–7 per file, all seams for
  undecided D-items): **0** `TODO(port)` in any file whose
  `MAPPING.tsv` status is `ported` — a file with any `TODO(port)`
  cannot move to `ported`; at most **7 per file** in files still
  marked `pending` (the pilot maximum; needing more means the file is
  translated before its interfaces are frozen), each referencing an
  open D-item or gap entry — a `TODO(port)` with no decision item
  behind it is a defect, not a budget use. Burn-down: when a D-item is
  decided, every `TODO(port)` referencing it is removed by the batch
  that implements the decision (or the immediately following batch),
  and the repo-wide count strictly decreases batch over batch after
  the stage-4 freeze. Pilot throwaway code is exempt and must not
  merge as-is. *Verify:* `lint` grep gate per batch (per-file cap,
  ported-file zero, D-item reference); batch report.
- **Rule:** `any`/`@ts-ignore` caps (same D-3 decision; pilot
  translations measured `any` **0** in every file, so 0 is the cap,
  not an aspiration): `@ts-ignore` **0** everywhere (use
  `@ts-expect-error` with a reason, so stale suppressions fail
  compilation); `@ts-expect-error` ≤ 1 per file and 0 in P0
  protocol/signing/bucketing files; explicit `any` **0** in mirrored
  code except at JSON/driver boundaries where `unknown` + narrowing is
  impossible, each with a justification comment and ledger/gap
  reference, counted per batch and never growing within a batch, and
  removed when the boundary type is frozen at stage 4. Generated code
  (sqlc output) is counted separately. Implicit `any` is a compile
  error (`strict` + `noImplicitAny`). *Verify:* `lint` count gate.
- **Rule:** Forbidden APIs by location (the lint gate encodes exactly this
  table; "mirrored" = tree-mirrored code outside `platform/` and
  `cmd/api/`):
  | Location | Forbidden | Allowed instead |
  |---|---|---|
  | mirrored | `node:*`, `Buffer`, `process.*`, `Bun.*`, `Deno.*`, `AsyncLocalStorage`, `localeCompare`/`Intl.Collator`, `Math.random`, direct `Date.now`/`crypto.randomUUID`, `eval`/`new Function`, dynamic `import()` of non-literal specifiers | web-standard APIs; injected clock/RNG/ID (§8); `platform/` interfaces |
  | `platform/node/` | `Bun.*`, `Deno.*`, Workers globals | `node:*` |
  | `platform/bun/` | Node-only APIs without a Bun conformance proof; `Bun.*` optimizations that change observable behavior; importing `platform/node/` (or any other runtime's directory) | web-standard first, `Bun.*` behind the same interface; shared Node-API code via `platform/node-compat/` |
  | `platform/node-compat/` | `Bun.*`, `Deno.*`, Workers globals, importing any runtime directory | the `node:*` surface Node and Bun both implement (filesystem, TCP/TLS, migration runner), behind per-runtime re-export wrappers in `platform/node/`, `platform/bun/`, `platform/vercel/` |
  | `platform/workers/` | `node:*` without `nodejs_compat` proof per API, filesystem, raw TCP except via Hyperdrive/connect APIs, long CPU loops | bindings (R2/Hyperdrive), `waitUntil` |
  | `platform/vercel/` | edge-runtime-only assumptions in the Node-function path | Node APIs within function limits |
  | `platform/supabase-edge/` (Deno) | `node:*`/`npm:` specifiers without conformance proof, filesystem persistence | Deno web-standard surface |
  | everywhere | new dependency without gap-inventory entry (§1), `JSON.stringify` for signed/hashed bodies (§4), `===` on secrets (§9), floating promises (§6) | ported encoder, constant-time compare, supervised tasks |
  *Verify:* `lint` import/API boundary per directory; `conformance`.
- **Rule:** The grep-checkable subset of this rulebook is a CI gate, not
  a review hope *(stage-11, extended stage-12)*:
  `scripts/porting/check-rulebook-lint.mjs` enforces sections 1, 2, 3,
  5, 8, and 12 (barrels, import boundary and `.ts` extensions, no
  `charCodeAt` in any port code including tests — UTF-16 units are
  never a byte or rune source; `codePointAt` is the rune form and
  `TextEncoder`/`utf8Bytes` the byte form, with documented Latin-1
  byte views inverted through a table, never unit arithmetic —
  plain-`Error` construction or throw and non-`Error` throws,
  `.sentinel`, `code` string matching, direct `.cause` identity
  matching, generic `Result<T, E>`, one `PortError`, direct clock
  reads (`Date.now`, argument-less `new Date()`), `parseInt` without
  radix, forbidden APIs by location, platform runtime isolation —
  no runtime directory or entry point imports another runtime's
  directory; shared code lives in `platform/postgres/` or
  `platform/node-compat/` — `TODO(port)`/`any`/`@ts-ignore`/
  `@ts-expect-error` caps, erasable syntax, `String.raw` non-ASCII)
  on mirrored/test/entry/platform scopes; apps and pilot throwaway
  code stay out of scope. Rules that need type information live in
  their own checker (floating/misused promises, section 6). What
  stays review-only, deliberately: `JSON.stringify` on signed/hashed
  bodies and message-substring branching both have legitimate
  protocol/driver-text uses a grep cannot separate from the
  forbidden ones, and `===` on secrets needs data-flow, not text.
  Violations that predate a rule are frozen as exact per-file counts
  in `scripts/porting/rulebook-lint-baseline.tsv`: growth fails, and
  a shrink fails until the baseline is updated in the same change,
  so a fixed count cannot silently return. The stage-11 baseline
  (plain-`Error` throws, `charCodeAt`, bun→node imports) was fixed
  in stage 12 and the baseline ratcheted to zero entries; new rules
  land at zero or with a reviewed baseline entry, never silent
  growth. Likewise
  `scripts/porting/check-mapping.mjs` gates `MAPPING.tsv` reverse
  completeness: every tracked file has a row, every non-excluded
  `ts_path` exists (consolidated test suites are recorded via
  `TS_PATH_OVERRIDES` in the generator, excluded-but-untranslated
  files have an empty `ts_path`), and every non-`ported` row carries
  a `divergence` entry. *Verify:* `lint` (both checkers run in the
  porting-boundary workflow).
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
  must reject the affected requests (or refuse to start serving the
  affected surface). Logging the restriction, recording it in the
  divergence ledger, or noting an operator decision may *accompany*
  a refusal; none of them substitutes for one — a log line does not
  deny anything, so "recorded but unenforced" is fail-open with
  paperwork and is forbidden. The same applies to a GeoIP rule whose
  location input is unavailable: if the rule cannot be evaluated, the
  governed request is denied, not evaluated as if no restriction
  existed. Any document stating a fail-open or record-and-allow
  exception contradicts this rule and is the document that must be
  corrected; this section governs in the meantime. A future decision
  to permit a named fail-open exception must amend this rule first,
  with the shared-database behavior stated. *Verify:* `differential`
  fail-closed cases for restricted API keys and protected branches,
  including fixtures where the restriction rows were written by the Go
  side; judge layer ③ (§13).

- **Rule:** Erasable TypeScript syntax only in mirrored and pilot code
  *(pilot: double-d3 missing 7)*: no parameter properties, enums, or
  namespaces — Node type-stripping and strip-only edge loaders reject
  them while Bun accepts them, so the failure is runtime-dependent.
  Imports carry explicit `.ts` extensions for the same reason.
  *Verify:* `conformance` (same file under Node strip + Bun); `lint`.
- **Rule:** `String.raw` with non-ASCII is forbidden in ported code
  and tests *(pilot: D2 rework — Bun 1.4.4 escapes non-ASCII in
  `String.raw` literally, Node does not)*. *Verify:* `conformance`
  string-literal cases; `lint` grep.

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

## 14. Logging, metrics, configuration, process lifecycle

- **Rule:** Log lines are a contract where operators/automation read them:
  Go `log` default flags (date/time prefix, local time), `Printf` verb
  formatting (§3), and message text byte-identical for lines that reach
  HTTP-adjacent diagnostics; the peer-address redaction wrapper
  (`internal/middleware/log_output.go`, `HIDE_IP_ADDRESS_IN_LOGS`) applies
  to every line including startup. Which lines are contractual vs free to
  reword is decided per package at translation and recorded; default is
  preserve. *Why:* 274 `log.*` calls in 57 MIT production files; log-based
  alerting breaks silently on rewording. *Verify:* `differential` log
  capture on error paths; redaction `golden`.
- **Rule:** `/metrics` exposition matches Prometheus text format semantics:
  same metric names, label names/values, types (counter/gauge/histogram
  buckets), and registration-once behavior (`internal/metrics`, 6 vec
  collectors). Process/runtime metrics Go exports by default differ from
  any JS exporter — the set actually exposed is inventoried and either
  reproduced or recorded as an intentional difference in the compatibility
  table, never silently dropped/added. *Verify:* exposition snapshot
  comparison (names/labels/types; values by scenario).
- **Rule:** Configuration is env-compatible: same keys, same defaults
  (110 keys inventoried), same parse strictness and failure mode. Go reads
  some keys via `config.GetEnv` (defaults table) and some via direct
  `os.Getenv` (22 sites, 9 files — no default); preserve which is which.
  Boolean parsing is Go's per-site comparison (`== "true"` in most places,
  not `ParseBool`'s wider set) unless the site parses otherwise; numeric/
  duration parsing errors follow Go (`log.Fatalf` at startup for invalid
  config, §14 next rule). `.env` file loading (godotenv) exists only where
  Go does it and never overrides real env. *Verify:* `differential`
  startup matrix over config keys (unset/empty/invalid/valid).
- **Rule:** Process lifecycle: Go has **no signal handling** at the pin —
  `main` blocks on `select {}` after swapping in the router, `log.Fatalf`
  exits 1 without running deferred cleanup, and SIGTERM kills without
  graceful drain. Graceful shutdown is adopted as a recorded
  intentional difference (D-8, `stage4-freeze.md` section 7),
  Node/Bun entry points only: on SIGTERM/SIGINT stop accepting, flip
  `/ready` to 503, drain in-flight handlers up to a fixed 25-second
  deadline, abort what remains, exit 0; a second signal exits
  immediately; no new env keys. Edge entry points invent no signal
  handling. Startup ordering is
  contractual: port binds and `/hc` answers 200 while bucket migrations
  run, `/ready` 503s with `Retry-After: 15` until the real router swaps
  in (`cmd/api/main.go`). Edge entry points reproduce the probe semantics
  or record the difference. *Verify:* `differential` boot/probe sequence;
  kill-during-publish fault case.

- **Rule:** Env-default capture timing *(pilot: D2 README §14)*: Go's
  defaults table is a package-level variable, evaluated at package
  initialization — `resolveDefaultBaseUrl()` reads the environment
  **before** `godotenv.Load()` runs in `main`. The port preserves the
  capture point through explicit init, never a module initializer
  (§1): the composition root calls the config `init…()` first, which
  computes the defaults Go computes at init from the pre-dotenv
  environment; only then does bootstrap load `.env` without overriding
  real env, and `GetEnv` reads after that. Computing a default lazily
  after dotenv load, or capturing it at module evaluation, changes
  `BASE_URL` behavior for `.env`-only deployments.
  *Verify:* `differential` startup matrix with `.env`-only `BASE_URL`.

## 15. I/O, streams, filesystem, embedded assets

- **Rule:** `io.Reader`/`io.Writer` map to async byte streams with explicit
  backpressure and error propagation: a read error mid-stream, a short
  write, and client disconnect must surface at the same point Go surfaces
  them. `io.ReadAll` sites (11 production) each state their size bound —
  unbounded buffering of attacker-controlled bodies is forbidden even where
  Go does it, and bounding it is a recorded divergence with Go's effective
  limit (body-limit middleware) as the bound. Hashing-while-streaming
  (upload verification, asset hashing) must not require whole-input
  buffering on edge runtimes (D-9, `stage4-freeze.md` section 8).
  *Verify:* `differential`
  slow-consumer/disconnect cases; `conformance` memory smoke.
- **Rule:** Filesystem semantics are per-feature, not assumed: local object
  store (atomic temp-file + rename, directory modes, `ReadDir` ordering —
  Go sorts by filename), key files, dashboard static assets, bucket v2
  migration directory walks (5 `os` sites). `filepath` is OS-specific
  (separator, `Clean`, `Join` discarding rules) while object-store keys are
  POSIX `path` semantics — never use one for the other; path traversal
  checks port Go's exact predicate. On runtimes without a persistent FS
  these features route through object storage or are unavailable per the
  compatibility table — never silently emulated in memory where durability
  is observable. *Verify:* `differential` local-store cases incl.
  traversal attempts, rename atomicity, listing order.
- **Rule:** `//go:embed` assets (Postgres/ClickHouse migration trees) become
  bundled assets with the same file set, names, and content hashes; the
  migration runner reads exactly that set (§10 whole-directory gate).
  Dashboard static assets follow the same rule. A bundler that tree-shakes,
  renames, or inlines-with-transformation breaks the contract and is
  configured or replaced. *Verify:* asset-set hash comparison in CI per
  runtime build.

## Decision items and resolved questions

Stage-2 disposition of every stage-1 open question, plus new items the gap
inventory raised. Items D-4–D-22 are decided in
`docs/porting/stage4-freeze.md` (2026-12-31); this table mirrors that
document and is updated in the same change as any freeze amendment
(`stage4-freeze.md` section 15). A `TODO(port)` referencing a decided
item marks implementation not yet landed, which keeps the file out of
`ported` status (§12); it never licenses guessing a different
interface.

| ID | Item | Disposition / owner |
|---|---|---|
| D-1 | Error convention, base class, `code` naming, sentinel home | **Decided** (§5): thrown `PortError`, code = Go sentinel name, sentinel singletons in mirroring files, helpers in `internal/types/errors.ts`. Only the physical home may move at stage-4 freeze. |
| D-2 | 64-bit JSON on Go-compatible wires | **Decided**: byte-exact Go decimal via the ported encoder everywhere Go emits a number; string form only on TS-internal/new surfaces (§2, §4). Revisit only with client evidence. |
| D-3 | Numeric `TODO(port)` / `any` caps | **Decided from pilot measurements** (§12: `TODO(port)` 0 in `ported` files, ≤7/file in `pending` files each referencing an open D-item, burn-down on decision; explicit `any` 0, `@ts-ignore` 0). |
| D-4 | Per-runtime Postgres driver; `AbortSignal`/prepared-statement/type-mapping proof | **Decided** (docs/porting/stage4-freeze.md §4): node-postgres (`pg`) on Node/Bun, Workers via Hyperdrive (query cache disabled), Vercel via transaction pooler; deno-postgres (`jsr:@db/postgres@^0.19.5`) on Supabase Edge; frozen executor interface (positional rows, isolation, DbError shape), per-column type mapping, adapter-owned `pg_cancel_backend` cancellation on a connection outside the pool cap (pid+query_start verified, 57014 distinguished), named prepared statements only where the path supports them. Real-pooler verification is a stage-6 gate, separate from the decision (gap G-06). |
| D-5 | `TryAdvisoryLock` replacement on transaction-pooler paths (xact lock vs lease row vs unlocked) | **Decided** (docs/porting/stage4-freeze.md §5): transaction-scoped advisory locks only (try form in the job transaction; blocking `AcquireAdvisoryLock` keeps its 5-minute wait via `SET LOCAL lock_timeout` + `pg_advisory_xact_lock`); session locks forbidden in TS code on every path. Migration exclusion rests on the single release job plus the lock backstop; the lock is released/re-acquired around NO TRANSACTION segments (measured concurrent-index deadlock). Lease-row and unlocked alternatives rejected with grounds (gap G-05). Stage-6 composition amendment: Node/Bun boot runs schema + River migrations (Go parity; server runtime is its own release step), Vercel/edge assume the release job applied them; bucket migrations run at composition init on every runtime under their cache lock. |
| D-6 | Router: ported gorilla/mux subset vs configured library, per runtime | **Decided** (docs/porting/stage4-freeze.md §6): ported gorilla/mux subset in `internal/router/` implementing the §11 semantics exactly (SkipClean, registration order, match-time middleware, raw-target matching, 404/405 bytes). Routing-matrix differential is the gate. |
| D-7 | Channel/select random ready-case dependence | **Resolved by inventory**: 3 channel sites, 4 `select` sites in MIT production code; none observably depends on random selection (gap G-03). Deterministic priority, recorded. |
| D-8 | Graceful shutdown / signal handling (Go has none) | **Decided** (docs/porting/stage4-freeze.md §7): adopted as a recorded intentional difference, Node/Bun entry points only — stop accepting, `/ready` 503, 25s fixed drain deadline, second signal forces exit, detached scopes bounded by the same deadline, no new env keys. Edge entry points invent no signal handling (gap G-22). |
| D-9 | Bounded-memory SHA-256/MD5 on edge (WebCrypto `digest` is whole-input) | **Decided** (docs/porting/stage4-freeze.md §8): pure-TS incremental SHA-256/MD5/SHA-512 hashers in `internal/gostd/` (D-20), synchronous and constant-memory; WebCrypto whole-input digest forbidden on unbounded paths (upload/asset hashing, cache keys, bucketing). Edge CPU/memory proof is a stage-6 conformance gate (gap G-13). |
| D-10 | River replacement (TS queue with same tables/semantics vs poll-only reimplementation vs external runner) | **Decided** (docs/porting/stage4-freeze.md §9): poll-only TS queue on the same River tables and semantics — `SKIP LOCKED` fetch at ≤1s poll, no LISTEN, no leader election, periodic single-fire by unique-key insert (mixed operation: one periodic owner), rescuer claim transition at `max(1h, worker Timeout)`, at-least-once, non-atomic enqueue, unique-skip as `ErrAlreadyRunning`; schema migration stays a release-job step; edge enqueues only (gap G-07). Stage-6 composition amendment: Node/Bun in-process poll loop; edge enqueue-only with one pollOnce per platform cron (Workers scheduled handler, Vercel x-vercel-cron header with optional CRON_SECRET bearer, Supabase Edge scheduledHandler export; HTTP cron to the Supabase fetch URL not dispatched). |
| D-11 | bcrypt implementation (dependency vs platform) and edge CPU cost | **Decided** (docs/porting/stage4-freeze.md §10): pure-TS bcrypt at `internal/crypto/bcrypt.ts`, `$2a$` format-compatible, `DefaultCost`, >72-byte generation rejected per §9. Cross-verify both directions; edge CPU measured at stage 6, excess becomes a recorded per-runtime restriction, never an algorithm substitution (gap G-14). |
| D-12 | X.509 certificate minting implementation | **Decided** (docs/porting/stage4-freeze.md §11): ported template-shaped DER encoder at `internal/crypto/x509.ts` for the one self-signed template; RSA keygen/signing via WebCrypto. Judged by parsed-field equivalence plus cross-parse/signature verification, not byte identity (gap G-15). |
| D-13 | Sub-millisecond `timestamptz` representation in generated layer (string vs `{seconds, nanos}`) | **Decided** (docs/porting/stage4-freeze.md §12): `bigint` nanoseconds since epoch for every `timestamptz` column, parsed from raw driver text (microsecond precision preserved, §8/§10); same scalar as the injected clock. Pair/string/`Date` forms rejected with grounds. |
| D-14 | PEM flavors in *stored* signing keys | **Unknowable from the repo**; §9 requires DER-dispatch handling all flavors Go accepts, so no decision is needed. No fingerprint golden vectors exist — the judge's `signing.json` carries test keys and signature bodies only, and MIT code has no signing-key fingerprint to pin (§9); the certificate-serial derivation gets its vector with the crypto port. |
| D-15 | Session-scoped SQL inventory | **Resolved** (§10): advisory lock on startup paths only; no LISTEN/NOTIFY/SET/temp/PREPARE in MIT code. |
| D-16 | `hash/maphash`, map-iteration dependence, reflection | **Resolved by inventory** (gap G-01/G-02/G-16): no maphash, no production reflection outside the MCP SDK's schema inference, 10 true map ranges triaged in the gap inventory. One is order-observable — stateless `config.ListApps` order reaches the `/api/apps` JSON array unsorted — and is decided there: the port emits bytewise-sorted-by-id order (inside Go's documented unspecified order, recorded as a divergence from any single Go run), and the judge compares that array as a set on the Go side. |
| D-17 | ee fail-open exceptions | **Policy decided, verification open**: no exceptions; §12 fail-closed governs and the compatibility/license docs state refusal, not record-and-allow (corrected 2026-12-31 after adversarial review found the escape still present). Closure additionally requires the §12 differential fixtures — a restricted API key and a protected branch whose rows were written by the Go side — which the judge seed does not yet contain; until those cases exist and pass, fail-closed is decided but unproven. |
| D-18 | Redis cache semantics vs local cache (TryLock/Incr/Sadd atomicity, Lua script) and which runtimes may use which | **Decided** (docs/porting/stage4-freeze.md §13): semantics per §6/gap G-08 incl. TryLock/Clear asymmetries and verbatim Lua; availability — Node/Bun redis+Sentinel, Vercel redis only, Workers/Supabase Edge local only (premise corrected: TCP connect APIs exist there; the bar is per-request sockets, Sentinel's long-lived subscription, and TLS-CA expressibility), and `CACHE_MODE=redis` on an unsupported runtime refuses (Node/Bun exit at init; edge never-ready with `/hc` 200 + `/ready` 503; no silent local fallback). In-memory scope frozen to regenerable state; shared-state correctness lives in Postgres/Redis. Stage-6 composition amendment (activation, availability unchanged): Node/Bun/Vercel socket adapters wired with boot ping; Workers/Supabase adapters stay unwired and CACHE_MODE=redis there refuses at composition init. |
| D-19 | Difficulty regrading: D1 contains only 8 MIT production Go files (rest is tests/already-TS), so pilot/fan-out estimates by grade are skewed | **Decided and applied 2026-12-31** (stage-3 integration): deterministic regrade (`scripts/porting/regrade-difficulty.mjs`) written into the `MAPPING.tsv` difficulty column only — 71 of 203 MIT production rows changed, D1 8→60 / D2 137→72 / D3 58→71 files, existing D3 kept as floor. Criteria, transitions, and the test-support exclusion rationale are in `docs/porting/difficulty-regrade.md`. |
| D-20 | Go stdlib emulation home and API surface (url/strconv/fmt/JSON/time/unicode predicates, marshal/decode helpers) | **Decided** (docs/porting/stage4-freeze.md §1): single package `internal/gostd/`, files mirror Go package names (`strings.ts`, `strconv.ts`, `fmt.ts`, `encoding_json.ts`, `time.ts`, `net_url.ts`, `unicode.ts`, `encoding_base64.ts`, …), pure and dependency-free except the sole `PortError` import from `internal/types/errors.ts` (amendment in freeze section 1), API surface from the pilot stub requirements (867 LOC). Import-boundary lint from the first fan-out batch; additions only by freeze amendment. |
| D-21 | Struct marshal/decode generation from tags vs hand translation | **Decided** (docs/porting/stage4-freeze.md §2): deterministic generation from Go struct tags by `scripts/porting/generate-marshal.mjs`, output `*.marshal.ts` beside the declaring file, calling the gostd decode runtime for §4 semantics. Hand translation and hand-editing generated output forbidden; generator golden tests + `--check` zero-diff are the gate. Stage-6 composition amendment: registry covers all 33 generated outputs (string = whole-file + package completeness, object = file/`--only` subset) and `--check` also fails on any unregistered `*.marshal.ts` on disk. |
| D-22 | Async-coloring inventory: which sync callers absorb WebCrypto async at which boundary (cache-key, bucket checks) | **Decided and frozen** (docs/porting/stage4-freeze.md §3): WebCrypto boundary inventoried (RSA sign/verify, key import/generate, AES-GCM seal/unseal, HMAC JWT/rate-limit) with its absorbing request/job boundaries; cache keys and bucketing stay synchronous via gostd hashing (precompute-or-sync rule). Fan-out adds entries only by freeze amendment; async-inventory lint diff per batch. |
