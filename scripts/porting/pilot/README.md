# Stage-3 pilot, D1 shard (throwaway)

Pilot translations of the D1 sample in
`docs/porting/stage3-pilot-selection.md`. This code is a measurement
instrument, not a merge candidate: it does not merge as-is and the
`TODO(port)`/`any` budgets of PORTING.md section 12 do not gate it.
Ledger: `docs/porting/pilot/ledger-d1.tsv`. Findings:
`docs/porting/pilot/notes-d1.md`.

Layout:

- `src/<mirrored path>.ts` - one file per sampled Go file, declaration
  order and comments preserved, names renamed by the PORTING.md section 1
  mechanical rule.
- `src/internal/types/errors.ts` - the section 5 error module (stub).
- `src/stubs/` - minimal dependency stubs (Go stdlib semantics subset,
  Prometheus registry, cache/config). Stub cost is measured separately
  from translation cost in the ledger.
- `test/*.test.ts` - judge tests (`node --test`), golden assertions
  derived from the Go originals and their existing tests. The two sampled
  Go test files are translated into `test/` as well.

Conventions applied where PORTING.md is silent (each is a finding in the
notes, applied uniformly so bundles compose):

- Go structs become classes with zero-value field initializers and a
  partial-object constructor; embedded structs become `extends`.
  JSON emission is an explicit `marshal<Name>(value): string` per struct
  with json tags, in Go field order, honoring `omitempty`, nil-vs-empty
  slices, embedded flattening, `json:"-"`, RawMessage compaction, and
  bigint decimal emission. There is no generic serializer.
- Go `int`/`int64`/`time.Duration` become `bigint` (section 2 treats
  `int` as 64-bit); pointers become `T | null`; slices `T[] | null`;
  `json.RawMessage` becomes `Uint8Array | null`; `time.Time` becomes the
  stub `GoTime`.
- `(T, error)` returns become `T` plus throw; `error`-only returns
  become `void` plus throw (section 5). Error message text is
  byte-identical to Go.
- Only erasable TypeScript syntax (no enums, no parameter properties),
  so Node's type stripping runs the pilot without a build step. Imports
  carry explicit `.ts` extensions for the same reason.

# Stage-3 pilot shard D2 (throwaway)

1:1 transliterations of the 8 D2 sample files from
`docs/porting/stage3-pilot-selection.md`, by `PORTING.md`, plus
idiomatic double translations of `router.go` and `localCache.go`.
Pilot code is throwaway by default and does not merge as-is; untranslated
dependencies and undecided decision items are injected seams marked
`TODO(port)`.

Layout: `src/<mirror path>.ts`, `idiomatic/<mirror path>.ts`,
`test/*.test.ts` (node:test). Erasable TypeScript syntax only, no
dependencies, no `node:*` in `src/`/`idiomatic/`.

Run: `node --test scripts/porting/pilot/test/*.test.ts scripts/porting/pilot/integration.test.ts`
or `bun test scripts/porting/pilot/test/ scripts/porting/pilot/integration.test.ts`
(Integration: cross-package composition + real-Postgres repository
tests; see `docs/porting/stage3.md`. The Postgres test skips with a
stated reason when no local Postgres binaries exist.)
(2026-12-31: Node 24 and Bun 1.4.4 both 115 pass, 2 skipped known
idiomatic divergences, 0 fail.)

Measurement: `docs/porting/pilot/ledger-d2.tsv`.
Double-translation classification: `docs/porting/pilot/double-d2.md`.

Judge limitations, stated plainly:

- No real Postgres: repository SQL is asserted byte-equal (runtime
  value) against the sqlc-generated executed-SQL constants and
  parameter order is asserted against a fake executor. Driver type
  mapping, pooler behavior, and DB error shapes are unverified (D-4).
- No live Go differential: golden values were derived from the Go
  source and stdlib/library semantics, not captured from a running
  Go server. 404/405/http.Error byte shapes and mux matching are
  source-derived.
- S3 presign is verified against an independent in-test HMAC
  calculation, not against the AWS SDK or a real bucket; credential
  chain behavior (G-18) is a seam.
- River is a seam (D-10 undecided): queue config, start/stop ordering,
  and enqueue/get/cancel semantics are judged against a fake engine,
  not a real queue.
- First-judge results are as submitted by the implementer; internal
  fix iterations inside each Codex batch are not observable, so
  rework counts cover only coordinator-side rounds. Token/wall costs
  are measured per 2-file batch and allocated pro-rata by Go LOC in
  the ledger. Codex quota percentage was not exposed: unknown.

Rulebook defects found by this shard (amendment candidates; detail in
`double-d2.md` for the double-translated files):

- §11 SkipClean sentence is wrong/oversimplified: unclean paths still
  match, dot segments can fill `{VAR}` (R-1/R-6).
- §11 missing: exact 404/405 bytes, middleware application timing,
  path-decoding order, Fetch URL normalization trap, `{VAR:regex}`
  sync guard (R-2..R-5, R-10).
- §5 missing: ad-hoc `fmt.Errorf` without sentinel, always-nil error
  returns vs interface substitutability, shard-local fallback when
  the shared error module is not yet importable (C-8, C-9).
- §8 missing: injected clock unit/precision contract (C-6).
- §2 missing: bounded-int exception criteria — TTL seconds and body
  limits became `bigint` seams (C-5, R-8).
- §1 missing/ambiguous: nil-receiver method mapping (C-7, jobs);
  field/method name collisions beyond exported/unexported pairs
  (jobs `workers` field vs `Workers()`); internal acronym renaming
  (`HideIPAddressInLogs`, `GetDBURL`, `ObserveIngestLimitPerIP` were
  renamed inconsistently); declaration order vs class method grouping
  (factories land after methods).
- §10 missing: trailing whitespace inside executed-SQL constants vs
  formatters (one constant needs `\x20` escapes to stay byte-equal);
  pilot-embedded SQL vs generator-owned SQL boundary.
- §14 missing: env-default initialization timing relative to dotenv
  loading (default `BASE_URL` is captured before `.env` load).
- §3 missing: `%q` printability table for non-ASCII/control runes.
- Runtime conformance: Bun 1.4.4 `String.raw` escapes non-ASCII
  literally — avoid `String.raw` with non-ASCII in ported code/tests.
