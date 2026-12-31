# Design: bounded-memory hashing for legacy manifest + publish promote

Stage-1 gate 4, design half. Measured 2026-12-31 with
`scripts/porting/spike-bounded-hash.mjs` on Node v24.22.1 (also passes
on Bun 1.4.4). This document fixes the strategy and the local memory
bound. **It does not close gate 4**: the real HTTP-to-storage proof per
edge runtime (slow/stalled consumer through the platform proxy,
disconnect cancelling the origin read, isolate peak memory at
concurrency) has not been run anywhere and remains listed at the end.
Do not cite this as edge streaming solved.

## The two paths

1. **Legacy manifest asset shaping** (`internal/update/updates.go`
   `shapeManifestAsset`): upstream `io.ReadAll`s the whole asset, then
   computes SHA-256 (base64url, the manifest `hash`) and MD5 (hex, the
   manifest `key`). Result is cached per update+asset, which bounds
   frequency, not peak memory. The port must produce the same two
   digests without holding the asset.
2. **Publish promote verification** (`internal/bucket/upload.go`
   `checkObjectHash`): upstream already streams — a tee reader into
   incremental `sha256.New()` while discarding — and compares
   base64url SHA-256 against the expected blob hash. The port needs
   the same single-pass incremental SHA-256 over a storage read
   stream, and must not promote on mismatch (existing semantics:
   `ErrBlobHashMismatch`, staged object retained).

WebCrypto cannot do either: `crypto.subtle.digest` takes the complete
input, and MD5 does not exist in WebCrypto at all.

## Decision

**Incremental pure-TS SHA-256 + MD5, single pass, pull-based reader,
64 KiB chunks, on edge runtimes; native incremental hash
(`node:crypto` `createHash`) on Node/Bun.** One `hashStream` interface
(stream + `AbortSignal` in, `{sha256, md5, bytes}` out) with the
implementation chosen per runtime, so call sites and digests are
identical everywhere. The spike script is the reference implementation
and its correctness vectors; the production module is a transliteration
of it with the same checks wired into the judge.

Rejected alternatives:

- **WASM incremental hash.** Faster, but adds a binary supply-chain
  surface and per-runtime instantiation differences for a path whose
  measured pure-TS throughput (below) already fits the CPU budgets at
  bundle scale. Revisit only if a runtime measurement shows CPU, not
  memory, binding.
- **Trust storage-side checksums/metadata.** Changes the trust model:
  Go verifies the bytes it read; a provider checksum verifies what the
  provider stored, under provider-specific semantics (multipart ETags
  are not content MD5s). Not equivalent; not adopted.
- **Precompute at upload and store.** A schema/behavior change that
  still needs a hash of the bytes at upload time — it moves the
  problem to the upload path and breaks the unchanged-schema rule.
  Caching the shaped manifest asset (upstream behavior) stays; storing
  new hash columns does not.
- **Keep these paths off edge (Node/Bun only).** A deployment-
  composition restriction that contradicts the universal-runtime goal;
  unnecessary given the measurements below.

## Bounds and rules

- **Peak memory:** O(chunk), independent of asset size — a
  structural bound, not an RSS measurement. `hashStream` holds one
  in-flight chunk (64 KiB design size; a provider chunk larger than
  that is hashed in 128 KiB slices but the chunk itself is already
  resident, so the bound is really O(provider chunk)), two 64-byte
  block tails, and ~200 B of hash state. The stream queue is
  `highWaterMark: 1` and the reader pulls the next chunk only after
  hashing the current one; the spike asserts produced-minus-consumed
  ≤ 2 chunks throughout, sampled after every enqueue and slice.
  RSS is corroboration only: 5 ms sampling cannot observe peaks
  inside a synchronous block, in either direction. Measured that
  way, streaming a 64 MiB asset dual-hash moved peak RSS by
  **0.0–2.4 MiB** across runs; the buffered baseline (whole asset +
  WebCrypto digest, sampled while held) moved it by **~65 MiB**.
  Concurrency multiplies the bound linearly: N concurrent hash
  operations ≤ N × ~128 KiB plus runtime overhead at the design
  chunk size — cap concurrent legacy-shaping/promote operations
  with a semaphore sized per runtime (Workers 128 MB isolate,
  Supabase 256 MB worker) rather than relying on request
  concurrency limits.
- **Chunk size:** 64 KiB. Measured dual-hash throughput is flat across
  16 KiB / 64 KiB / 256 KiB / 1 MiB chunks (roughly 10–18 MiB/s,
  run-to-run variance on shared CPU), so chunk size is chosen for
  memory and abort latency,
  not speed. Storage fetch chunking is provider-controlled; the
  hasher accepts any chunk size (tail-buffered), and a re-chunking
  transform is only needed if a provider delivers multi-MiB chunks.
- **CPU:** pure-JS dual-hash ≈ **14–18 MiB/s**, SHA-256-only
  ≈ **28 MiB/s** (same spike, shared-CPU variance). Consequences per
  runtime: Supabase Edge Functions cap CPU at 2 s/worker, so a single
  legacy shaping is bounded to roughly 28 MiB of asset before CPU, not
  memory, binds — larger launch bundles must hit the manifest-asset
  cache or be shaped on a non-edge path; this is a sizing rule to
  verify on the real runtime, not a proof. Workers CPU limits are
  plan-dependent and must be checked against the same arithmetic.
  Node/Bun use native hashing and are not CPU-bound here.
- **Backpressure:** pull-based reader only; never `arrayBuffer()`,
  never a push loop that enqueues faster than the hasher drains. The
  spike verifies this through `hashStream` itself
  (produced-minus-consumed ≤ 2 chunks), not a stand-in consumer.
- **Cancellation:** the caller's `AbortSignal` cancels the reader,
  which propagates to the storage fetch body, and `hashStream`
  **always rejects on abort — never resolves with a partial
  digest**. `reader.cancel()` resolves a pending read as
  `{done:true}`, indistinguishable from clean EOF, so the signal is
  re-checked after every read (including the done read), before the
  loop, between slices, and before returning. Pre-aborted and
  stalled-source aborts are spike checks (an earlier version
  resolved successfully with 0 / 17 bytes; fixed 2026-12-31).
  Measured details: (a) abort after 50 ms stopped a 256 MiB source
  at ~1–4 MiB produced; (b) **without periodic event-loop yields,
  cancellation never fires** — pure-JS hashing over an always-ready
  source is a microtask-only loop that starves timers and abort
  delivery (measured: a 50 ms abort did not fire over the full
  256 MiB); (c) one synchronous 12 MiB chunk delayed a 5 ms abort by
  ~650 ms, so chunks are hashed in 128 KiB slices with a yield
  every 256 KiB, bounding abort latency to roughly that much
  hashing (~17 ms at dual-hash throughput) plus one timer turn,
  independent of provider chunk size (spike asserts <300 ms;
  measured ~15 ms); (d) a byte-only yield budget starves on empty
  or tiny chunks (100,000 empty chunks completed before a 1 ms
  abort fired), so yields also fire every 1,024 reads, and
  `sliceBytes`/`yieldEveryBytes` must be positive integers
  (`NaN` previously resolved with a zero-byte digest, `0` never
  advanced). The yield bounds abort latency; it does not
  reduce CPU time. On a real network source the read itself yields,
  but the design must not depend on that.
- **Failure semantics unchanged:** digest mismatch, truncated read, or
  abort mid-hash is an error, never a partial manifest entry or a
  promoted blob. Byte count is returned and checked against the
  expected size where upstream knows it.

## Measurement method (for the remaining proof)

Peak memory on a real runtime cannot be established by RSS-style
sampling alone (it misses synchronous peaks); pair platform memory
metrics with the structural produced-vs-consumed bound, adapted per
platform: Workers isolate memory metrics /
`performance.memory` where exposed, Supabase worker metrics, Vercel
function memory reporting — sampled during a ≥32 MiB asset hash and
stream, single and at target concurrency, against the buffered
baseline. The acceptance bound is the formula above (≤ 2 chunks +
state per operation), not "did not OOM": a runtime that silently
buffers the whole body behind `Response` fails the bound even if the
request succeeds.

## What remains unproven (gate 4 stays open)

1. Real path per edge runtime: deployed function → object-storage
   fetch → hash/stream → HTTP client, asset ≥ 32 MiB, digest intact.
2. Slow/stalled consumer through each platform proxy: producer and
   storage reads actually pause; peak memory stays at the bound.
3. Client disconnect demonstrably cancels the storage read
   (origin-side observation), including the event-loop-yield behavior
   under each runtime's scheduler.
4. CPU time at bundle scale on the strictest runtime (Supabase 2 s),
   validating the ~28 MiB sizing rule above.
5. Mid-stream storage failure visibility per platform (no
   success-looking truncation).
6. Concurrent large-asset operations vs isolate/worker memory caps
   with the semaphore sizing in force.

Until 1–6 are measured on deployed runtimes, edge publish/promote and
legacy-manifest shaping are designed and locally bounded, not proven.
