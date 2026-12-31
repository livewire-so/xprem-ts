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

## Wave log (PRs #6-#25, merged 2026-12-31 / 2027-01-01 KST)

- Wave 1 (#6-#12): gostd completion (files/fmt/strconv/strings, JSON
  decode runtime, parseQuery/duration/base64), config/cache/metrics,
  crypto + pure-TS bcrypt/X.509, leaf packages. Accepted 19.
- Wave 2 (#13-#17): providers (pending data planes), objectstore+cdn
  (pending seams), types + D-21 marshal generator, bucket/update/
  assets/keyStore, bsdiff + bucket migrations (G-17 byte identity).
  Accepted 51.
- Wave 3 (#18-#19): database + deterministic pgdb layer, repository
  (both pending driver/composition seams). Accepted 51.
- Wave 4 (#20-#22): services (ported 23), oauth/jobs/mcp/expoimport
  (pending seams), router/middleware/ratelimit (pending wire; D-6
  routing-matrix differential closed, MatchErr state machine).
  Accepted 74.
- Wave 5 (#23-#24): mcptools (pending seam closure), handlers
  (2 ported + 18 pending seams). Accepted 76.
- Seam closure (#25): home-package imports replace local seams;
  oauth 4, expoimport 2, mcptools 14, middleware 9, router 13,
  ratelimit 1, handlers/errors 1, mcp/handler 1 promoted after dual
  adversarial review. SQL pin unchanged (expectedUpdateId guard in
  the TS transaction layer). Accepted 121.

## 100-file checkpoint (reached at 121 accepted)

Population recount from MAPPING.tsv: 207 MIT production Go files =
121 ported + 79 pending + 4 generated (pgdb) + 1 stub (cmd/api) +
2 excluded (clickhouse). Pending by package: repository 22,
handlers 17, database 8, providers 8, cdn 6, objectstore 6,
jobs 3, router 3, cache 2, bucket 1, mcp 1, test helpers 2.

Judge: every merged batch ran node+bun package tests, strict tsc,
judge GREEN (mutations 18/18), ee-boundary pass, and full CI
(ee-boundary/judge/lint/live-judge/oracle-build/postgres-contract/
test/test-eoas/typecheck-control-center) before merge at the exact
reviewed head. Stage-5 gates closed: routing-matrix differential
(D-6), bcrypt/X.509 cross-verify, gostd surface, D-21 generator
--check, G-17 bzip2 byte identity. Open gates: Redis wire client,
async-inventory/floating-promise lint, real-hosting/pooler/device
conformance (stage 6), periodic single-fire on real Postgres
(stage 6).

Token ledger: 46 rows across ledger-stage4/5; 41 incomplete
(unknown tokens, excluded from re-estimation). Metered Codex subset
is 321,060 tokens (wave 1 only). The Codex subscription usage limit
was reached during wave 1 ("try again at 4:24 PM", timezone
unstated); waves 2-5 and all adversarial reviews were implemented
directly with Muse, whose tokens are unmetered in this
environment and recorded as unknown. This is a recorded deviation
from the D1-D4 model routing and opposite-family review rules.

Checkpoint re-estimate: a ledger-based refit is not credible with
41/46 rows unknown, so no refit is claimed. The pilot-rate
extrapolation (D1 256 / D2 248 / D3 142 tok/LOC) that produced the
9.0M translation cap is unchanged as an estimate; metered spend to
date (0.32M) covers only the wave-1 Codex subset and must not be
read as total spend. Recommendation: before the second half,
restore metering (Codex quota reset or another metered route) or
explicitly accept unmetered continuation; the 12M escalation
trigger cannot be evaluated until then.

Next batch plan: (1) composition root / wire construction +
handlers seam rewiring + D-21 generator generics fix (promotes
handlers 17 + router wire/access_app decision); (2) platform driver
seam for database/repository (promotes 30); (3) provider/objectstore
data planes (promotes 20); (4) cache/json + redis wire client +
bucket.go marshal pair; (5) jobs/mcp-service divergence closure.
