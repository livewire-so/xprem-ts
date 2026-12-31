# Stage 5 fan-out: batch log and decisions

Status: in progress 2026-12-31, base main `9a595c6` (stage-4 merge).
Population: 202 pending MIT production Go files (D1 60 / D2 72 /
D3 70) + gostd completion surface. Checkpoint: 100 files or 4.5M
translation tokens (token-ledger.md). Caps: translation 9.0M,
stages 4-6 all-in 18M.

## Decisions taken by the coordinator before fan-out

### G-17 bzip2 codec: pure-TS port, byte-identical output

`internal/bsdiff/bzip2.go` compresses with dsnet/compress at level 9;
`bspatch.go` decompresses with the Go stdlib reader. Gap G-17
requires patch bytes to match Go `Diff`, which includes the three
bzip2 streams, so the codec output must be byte-identical to
dsnet/compress level 9 for the same input, not merely valid bzip2.

Decision: port the codec in pure TypeScript at
`internal/bsdiff/bzip2.ts` (compress level 9 + decompress), following
the dsnet/compress writer algorithm and the stdlib reader semantics,
golden-tested byte-for-byte against Go vectors (empty, small,
incompressible, repetitive, multi-block inputs). Generation stays in
the job runner (plan §4.3); edge serves patches.

Rejected: npm bzip2 dependency (no web-standard bzip2; native/WASM
assets break the runtime matrix, same grounds as D-9/D-11);
valid-but-different bzip2 output (breaks G-17 patch-byte identity);
skipping qsufsort is already decided in G-17 (DiffReference only).

### ClickHouse package disposition

`internal/database/clickhouse/{clickhouse,migrations}.go` serve the
excluded Observe surface only (compatibility table: no
Observe/ClickHouse writes). They are not translated in stage 5;
their MAPPING rows move to `excluded` with that reason at the
database batch, SQL migrations stay as-is. If a MIT caller appears
at sync time, this reopens as a freeze amendment.

### Integration ownership

Shard branches carry only shard files. The coordinator adds one
integration commit per PR (tsconfig includes, MAPPING.tsv rows,
ledger-stage5.tsv rows, this log) after rebasing the shard onto
current main, reviews the exact head, and merges via kr-arm-c
gh CLI after CI. Judge acceptance per file is recorded in the
ledger rows (first_judge, rework_rounds).

## Batch log

(waves appended as they merge)
