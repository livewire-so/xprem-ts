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
