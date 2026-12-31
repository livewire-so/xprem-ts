# Stage-3 pilot, D1 shard: findings

Run 2026-12-31. Sample: the 10 D1 files in
`docs/porting/stage3-pilot-selection.md` (1,186 Go LOC). Code:
`scripts/porting/pilot/` (throwaway). Ledger: `ledger-d1.tsv` beside this
file. Method: minimal stubs written first (Muse), then five Codex bundles
(gpt-6.1-terra, medium reasoning; A = version+helpers+cursor,
B = validation, C = types, D = metrics, E = the two test files), one
attempt per bundle plus one fix round where the judge failed. Judge:
23 hand-derived golden tests (`test/judge_d1.test.ts`) plus the two
translated Go test files (11 tests), run with `node --test` on Node
v24.22.1 type stripping. No Go toolchain was available in the pilot
environment, so goldens are Go-semantics derivations from the sources and
their existing tests, not captured Go output; typechecking did not run
(no TypeScript toolchain in the repo root, pilot has no package.json) -
execution coverage is every translated file imported and exercised.

## Results

- All 5 bundles produced running code on the first attempt; no fallback
  to direct translation was needed.
- First-submission judge: 31/34 tests pass (20/23 golden, 11/11
  translated). The 3 failures: stub `url.Parse` missing port validation,
  `validation.Error` raw `Message` field lost, `UpdateAssetMapping.Scan`
  null-slice and element-reuse semantics. After one fix round each
  (B, C, stub): 34/34.
- Two initial goldens were themselves wrong and were corrected before
  rework, with the code proven right: `file:///` GitURL rejection fires
  the empty-host check before the scheme check, and an empty
  `configFiles` slice marshals omitted and scans back as nil, not empty.
  Hand-derived goldens have a measurable error rate; capture from a real
  Go runtime where possible.
- Codex tokens: 150,601 for translation bundles + 23,111 for fix rounds
  = 173,712 total. The CLI reports only a combined total (no in/out
  split) and no quota percentage; quota recorded as unknown. Bundle wall
  time: 367s summed, ~105s parallel. Per-file ledger tokens/time are
  LOC-proportional allocations of bundle totals (estimates), which
  understates fixed overhead for small files.
- `any` count 0 across translated code and tests. `TODO(port)` count 2,
  both in types.ts (`%T` rendering for arbitrary values, `io.ReadCloser`
  mapping).
- TS expansion: 1,096 production Go LOC -> 1,626 TS LOC (1.49x),
  dominated by types.go 496 -> 1,043 (2.10x) from per-struct marshal
  boilerplate. metrics.go shrank (278 -> 220) because the stub absorbs
  the Prometheus registry.

## Regrade probes

- `types.go` is not D1. It is the JSON struct/`omitempty`/RawMessage
  definition site: 40 marshal functions, embedded flattening, a decoder
  (`Scan`) with Go's null/element-reuse semantics. Marshal goldens all
  passed first submission; the decoder semantics failed. Recommend D2,
  and consider generating marshal/decode functions from struct tags
  instead of hand-translating them - the boilerplate is mechanical and
  was the largest single cost in the shard.
- `metrics.go` is not D1 either: Prometheus registry/global state,
  series limiter, cache/config dependencies, test-reset semantics
  (auth vecs deliberately not reset, replaced vecs stay registered).
  Translation was faithful first submission given the stub, which is
  evidence the difficulty sits in the registry semantics, not the file.
  Recommend D2 with the registry as a stage-4 interface-freeze item.
- With both probes removed, remaining D1 production is 6 files / 322 LOC
  and unit cost is overhead-dominated: each bundle re-read rulebook
  sections plus all stub files (~860 LOC) before translating, so a
  3-LOC file rides a ~30k-token bundle. The plan hypothesis (D1 cost is
  overhead, cheaper model does not raise rework) is supported for this
  sample: terra/medium needed rework only where semantics were genuinely
  subtle (error-field collision, decoder reuse), not on leaf files.
  Context packaging should ship stub signatures, not stub bodies, and
  bundle by package.

## Rulebook defects found

1. **No home or API for Go stdlib emulation.** PORTING.md requires
   ported encoders/formatters/parsers (sections 3, 4, 8) but names a
   module only for errors (`internal/types/errors.ts`). The pilot had to
   invent `src/stubs/go_stdlib.ts` (614 LOC: url.Parse, base64, strconv,
   unicode predicates, fmt subset, JSON quoting/compaction, GoTime) plus
   a `marshal<Name>` convention. Without a stage-4 freeze of these APIs,
   every bundle invents its own and they will not compose.
2. **Struct representation unspecified.** Class vs interface+factory,
   constructor shape, zero values, and how section 1 value-copy semantics
   map onto class references are all silent. Pilot choice: class +
   zero-value initializers + partial-object constructor, embedded =
   `extends`, marshal by slicing the embedded marshal output (fragile if
   an embedded struct ever marshals to `{}`). `FileMetadata.platformMetadata`
   returning a shallow copy (slice shared) matched Go by construction,
   but nothing in the rulebook forced it.
3. **Trailing-acronym renaming ambiguous.** Section 1 covers leading
   acronym runs only. Observed: `IsValidURL` -> `isValidUrl`,
   `UpdateUUID` -> `updateUuid` but `MetadataJSON` -> `metadataJSON`
   (inconsistent within one bundle), `GitURL` -> `gitUrl`,
   `NumericID` -> `numericId`, `ID` -> `id`, `Url` -> `url`.
4. **Collision resolution has no scheme.** `NamePattern`/`namePattern`
   collide after renaming; the translator merged them into an overload
   whose third parameter leaks the internal length cap as public API.
   Section 1 says "recorded rename" but gives no rename pattern.
   `validation.Error` shadows the global `Error` (renamed
   `ValidationError`), its `Message` field collides with
   `Error.message` (raw text moved to `messageText` in the fix round),
   and `FileMetadata.PlatformMetadata` method vs `PlatformMetadata`
   type coexist only by case.
5. **`int` -> `bigint` applied literally is awkward and inconsistent.**
   Untyped constants became `128n`, `rolloutPercentage` returns `bigint`,
   count fields (`attempts`, `total`, `version`) are `bigint`, and
   byte-length checks need `BigInt(goByteLength(x))`. Section 2 says
   treat `int` as 64-bit but also allows `number` when intermediates
   stay safe; which plain-`int` fields/returns/constants qualify needs
   a decision, or fan-out will mix both.
6. **Package-level variables and test-reset state.** Section 1 covers
   `init()`/registration, but plain package vars (metrics vecs, version)
   became module-level initializers in the pilot, with `let` where
   `ResetMetricsForTest` reassigns. Registry swapping for tests
   (Go tests replace the default registerer) has no rulebook mapping;
   the stub invented `setDefaultRegistryForTest`.
7. **Typed struct errors.** Section 5 covers sentinels and wrapping, not
   error structs with exported fields that callers read
   (`validation.Error.Field/Message`, `errors.As` target). The mapping
   (PortError subclass, field renames, `Errorf` returning vs throwing)
   was pilot-invented.
8. **JSON decoder API missing.** Section 4 specifies decoder semantics
   in detail but no decoder surface. The cursor bundle invented a
   raw-token scanner to preserve int64/duplicates; `Scan` invented
   helpers appended at file end, breaking declaration order. A generic
   struct decoder or a `decode<Name>` convention (mirroring marshal)
   needs freezing; the stub's `JSON.parse` path silently drops
   duplicate-key merge.
9. **Unmapped stdlib types.** `io.ReadCloser` (TODO(port)),
   `driver.Value` (became `Uint8Array`), `http.Handler` (became
   `(Request) => Response`), `sync.Mutex` in the series limiter
   (dropped; safe only because `admit` stays synchronous - the rulebook
   should state critical sections map to synchronous functions with no
   `await` inside).
10. **Error message fidelity for stdlib errors.** Reduced stub messages
    (JSON syntax, time parse, URL parse) diverge from Go's exact text;
    the sample mostly discards them, but section 5 byte-identity cannot
    be met without porting those message formats, which is stub-layer
    work the rulebook does not budget.

## Stub reductions still open

- `url.Parse`: host validation partial (port digits now checked; no
  zone/IPv6 grammar beyond that, no first-segment-colon error).
- JSON decode: duplicate-key merge and slice backing reuse only where
  the translated file implements them; `goJsonUnmarshal` is last-wins.
- Prometheus: no process/runtime collectors, histograms, const labels,
  or exposition negotiation; label-value escaping is approximate.
- `fmt` subset: `%s %d %q %v %T %%` only, BADTYPE rendering simplified.
- Time parse: offset zones normalized to UTC (Go keeps the location);
  marshal rejects years outside [0, 9999] like Go.
