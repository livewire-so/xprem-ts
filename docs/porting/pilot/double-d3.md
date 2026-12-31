# D3 double translation: diff classification

Stage-3 pilot, D3 shard (5 files, both editions). Rulebook edition:
`scripts/porting/pilot/src/<mirror path>.ts` (Codex, gpt-6.3-astra high).
Idiomatic edition: `scripts/porting/pilot/idiomatic/<mirror path>.ts`
(Muse, opposite family). Judge: `scripts/porting/pilot/judge-d3.mjs`
(bun; fixtures `scripts/judge/fixtures/rollout.json` + `signing.json`).
Ledger: `docs/porting/pilot/ledger-d3.tsv`.

Classification per stage3-pilot-selection.md: rulebook correct / rulebook
missing / rulebook wrong / style-only. Findings below are from the diff of
the two editions plus first-judge failures; each non-style finding is a
candidate PORTING.md amendment or gap-inventory item (not applied here —
amendments are the coordinator's merge, and other shards own those files).

## Rulebook correct (both editions converged, judge-proven)

- Bucketing conversion order `Number(word) / Number(2n**64n - 1n)` (§2):
  2,000 devices × 2 salts, 0 assignment mismatches in both editions;
  uint64 boundary table exact, including rounds-to-1.0 at near-max.
- RSASSA-PKCS1-v1_5 + SHA-256, DER-structure dispatch ignoring PEM label
  (§9): all 7 signing bodies × 2 keys × PKCS#1/PKCS#8/relabelled PEM
  byte-identical to golden; wrong-key verify fails; invalid PEM throws
  (fail-closed, no unsigned fallback in either edition).
- AES-256-GCM layout nonce‖ciphertext‖tag, AAD binding (§9): round trip,
  AAD-mismatch and wrong-key rejection in both editions.
- Manifest JSON: struct field order, HTML escaping, `omitempty`, nil-vs-
  empty assets, RawMessage verbatim (§4) — byte-identical encoder output.
- Executed SQL byte-identity vs pgdb constants (§10 baseline (b)): 9/9
  statements in both editions; promote transaction boundary (repoint +
  delete in one WithTx, empty-tx commit on 0 rows) asserted with a mock
  engine. Real-Postgres behavior is NOT proven by this shard (no DB in
  the pilot environment); db-contract remains the integration shard's job.
- Header/directive selection: params mapping, error strings, signing-key
  fallback to main, branch byte-length bound, normal/rollback/noUpdate
  selection, rejected-crash reporting only on 5xx.

## Rulebook missing (gap found by the pilot)

1. **Arbitrary-byte signing input.** Go `SignRSASHA256(data string)` can
   carry non-UTF-8 bytes (fixture `binary-body` is base64, not UTF-8).
   §3 says byte-holding strings map to `Uint8Array`, but §9 never states
   the sign API's input type, so both editions first typed it `string`
   and failed the binary vector (8 checks). Amendment: signing/hashing
   entry points take `Uint8Array`; a `string` convenience overload must
   document UTF-8 encoding. (Idiomatic fixed in rework; rulebook edition
   fixed the same way — see ledger.)
2. **pgtype zero value = SQL NULL.** `ToPgUUID` maps a malformed app id
   to `pgtype.UUID{}` which binds NULL, not the zero UUID; and
   `uuid.Parse` accepts braced/URN/raw-hex forms. §10 freezes SQL text
   and type mapping in the generated layer but does not enumerate pgtype
   zero-value/parse semantics. Both editions first emitted the zero UUID
   and canonical-only parsing. Amendment: generated-layer type table
   must pin NULL-vs-zero and accepted UUID spellings per pgtype.
3. **Lone-surrogate rejection shape.** §3 forbids implicit U+FFFD
   substitution on hashing paths but does not say what the port does
   instead (throw? which error?). Rulebook bucketing threw TypeError
   (its `/[\uD800-\uDFFF]/u` test correctly admits astral pairs and
   rejects only unpaired surrogates); idiomatic edition first silently
   encoded (TextEncoder replaces lone surrogates) and was fixed in
   rework after a judge check was added. Amendment: specify
   reject-with-error, or byte-input APIs that make the case
   unrepresentable.
4. **Async coloring.** WebCrypto forces `bucket`/`createHash`/sign/seal
   async; PORTING.md does not state which Go-sync functions become async
   or how callers that were sync (cache-key, bucket checks in request
   paths) absorb it. Both editions chose async per-function; the
   composition cost is unmeasured until integration.
5. **Fetch header folding.** `Header.Values("expo-expect-signature")`
   (repeated lines) has no fetch equivalent; Headers folds with ", ".
   §11 should record that requestedSigningKey's join semantics survive
   folding but first-line recovery (Header.Get) does not, per header.
6. **Error identity.** Go sentinel wrapping (`%w`, errors.Is) has no
   standard TS shape; editions invented `.sentinel`/cause conventions
   independently. §5 needs one pinned representation before fan-out, or
   every file invents its own (as here).
7. **Erasable-syntax constraint.** Node type-stripping (and some edge
   loaders) reject TS parameter properties; idiomatic edition used them
   and failed under node while passing bun, rulebook edition did not.
   PORTING.md should pin erasable syntax only (no parameter properties,
   enums, namespaces) if strip-only runtimes are in the matrix.
8. **Dependency stub shape.** Untranslated deps (bucket/cache/config/
   services) were stubbed as injected interfaces in both editions, but
   with independently invented shapes; rulebook has no stub contract for
   pilot/partial translation, so cross-file composition is not yet
   possible without a reconciliation pass (integration shard input).

## Rulebook wrong

- None found that made correct behavior impossible. Two near-misses are
  recorded as missing above (sign input type, pgtype NULL) rather than
  wrong: the rules as written did not forbid the correct choice, they
  just did not force it, and both implementers initially chose wrong.

## Style-only

- Rulebook editions are 2.15× the idiomatic LOC (2,531 vs 1,176 over
  the 5 files; declaration order, explicit error types, verbose
  stubs): crypto 615 vs 319, handler 503 vs 223, repository 433 vs
  168, bucketing 40 vs 26, updates 940 vs 440. Idiomatic is 0.84× the
  Go LOC (1,176 vs 1,402). This is the measured cost of 1:1 shape at
  D3, not a defect.
- Naming: mechanical camelCase produced identical export names in both
  editions (judge contract forced it); acronym handling
  (`convertSHA256HashToUUID`, `signRSASHA256`) matched §1.
- Idiomatic edition used arrow-function consts, object spreads for
  omitempty, and `??`/optional chaining where rulebook used explicit
  branches; no observable difference in judge results.

## Judge limits (stated, not hidden)

- rollout_postgres: SQL bytes + mock-engine transaction boundary only;
  no real Postgres, pooler, or lock behavior proven.
- crypto certificate: PEM shape, CN presence, mismatch refusal, and
  (rulebook edition) OpenSSL verification by the implementer; no
  field-for-field DER comparison against Go output in the judge.
- updates: folder-asset shaping and blob verification exercised only
  through mocks in unit checks, not storage; errgroup cancellation
  semantics approximated (stop-new-work), first-error identity under
  concurrency not asserted.
- No tsc available in the environment: bun/node strip types without
  checking, so type errors would not be caught by this judge. Both
  editions pass 422/422 under bun 1.4.4 and node v24.22.1.
