# Spike: multipart responses, asset streaming, backpressure, flush

Stage 1 runtime-risk spike. Measured 2026-12-31 with
`scripts/porting/spike-streaming.mjs` on Node v24.22.1 (11/11 checks;
also passes on Bun 1.4.4). Platform limits are **[docs]** with URL and
check date; behavior on Workers/Vercel/Supabase was not executed here.

**Status: edge feasibility is UNRESOLVED.** Everything measured here is
in-process (synthetic `ReadableStream` → `Response` in the same Node/Bun
process). That proves the stream plumbing composes; it does not prove
bounded memory, backpressure, or cancellation across a real
HTTP → platform-proxy → object-storage path on any edge runtime, and
two upstream paths (legacy manifest asset hashing, publish-time
promote verification) have no bounded-memory equivalent yet (see
"Unresolved" below). Do not cite this spike as streaming solved.

## What upstream actually does [measured from source]

- Manifest/directive responses are **fully buffered**:
  `createMultipartResponse` writes one part into a `bytes.Buffer`,
  `writeResponse` sets headers, closes the multipart writer, and does a
  single `w.Write(buf.Bytes())`
  (`internal/services/expo_protocol_service.go:136,187`). No flush, no
  streaming, no explicit Content-Length (Go's `net/http` may add one
  for small single writes — behavior the port must check, not assume).
- Part headers come from a map containing **both** `Content-Type:
  application/json` and `content-type: application/json; charset=utf-8`**,
  plus `Content-Disposition` and optionally `expo-signature`. Go's
  `CreatePart` sorts keys bytewise, so the wire order is
  `Content-Disposition`, `Content-Type`, `content-type`,
  `expo-signature` — a duplicated content-type header line pair that
  clients evidently tolerate. The port must reproduce or deliberately
  diverge (recorded), not accidentally "fix".
- Asset bodies are **`[]byte` end to end**: blob and file paths
  `io.ReadAll` the object (`expo_protocol_service.go:444`,
  `internal/assets/assets.go:129`), `ExpoAssetResult.Body` is a byte
  slice, and compression (`internal/compression/compression.go:35`)
  takes the whole slice. The only escape from buffering today is the
  CDN redirect. Patch (bsdiff) bodies are likewise buffered and served
  uncompressed.
- Uploads accept multipart form files
  (`internal/handlers/upload_handler.go:406`); the large-object path is
  presigned direct-to-storage, so request-body streaming is secondary.

## Spike results [measured]

1. **Byte-exact multipart construction is hand-rollable.** A ~15-line
   builder reproduces Go's layout (first part `--boundary\r\n`, sorted
   headers, blank line, body, `\r\n--boundary--\r\n`) including the
   duplicated content-type lines; asserted byte-for-byte against the
   expected wire text.
2. **Boundary normalization works as the judge rule.** Two bodies built
   with different 60-char boundaries are byte-identical after replacing
   the boundary token; a minimal parser recovers part headers (all 4
   lines, order preserved) and body byte-exact. Precondition: the
   boundary must not occur in content — with a random 60-hex-char
   boundary (Go uses 30 random bytes hex-encoded) collision is
   negligible, but the builder should still assert it in tests.
3. **Backpressure is real with pull-based streams.** A
   `ReadableStream` with `highWaterMark: 1` against a slow consumer
   kept in-flight chunks ≤ 2 over 10 consumed chunks; consumer cancel
   propagated to the producer's `cancel()` callback.
4. **In-process stream plumbing composes — nothing more.** 8 MiB
   through `new Response(stream)` arrived SHA-256-intact with max
   in-flight 128 KiB *as counted by the synthetic producer*. This is
   not evidence about memory or buffering on any real path: no HTTP
   socket, no platform proxy, no object-storage fetch, no slow or
   stalled consumer, no peak-RSS/isolate-memory measurement, and the
   producer was free to be pulled at whatever rate the in-process
   consumer chose. Whether a runtime buffers the whole body behind
   the `Response` (some proxies do), and what a 32+ MiB asset does to
   a 128 MB isolate under concurrency, remains unmeasured.
5. **Node flush works.** `flushHeaders()` + first `write()` reached the
   client in ~29 ms while the producer finished at ~176 ms; the
   reassembled body kept a valid multipart tail. (Bun: 6 ms / 159 ms.)

## Design consequences

- **Manifest path: keep buffering.** The body is small, must be signed
  over exact bytes, and is cacheable; streaming it buys nothing and
  risks header/status mistakes after first byte. Build the same bytes
  as Go (including duplicated content-type, unless a recorded
  divergence is approved) and send in one response. This also keeps
  every runtime identical.
- **Asset path: buffering is the portability risk.** A launch bundle
  can be tens of MB; whole-body buffering multiplies by concurrency.
  Workers isolates cap at 128 MB memory and response body size is
  otherwise unenforced **[docs:
  https://developers.cloudflare.com/workers/platform/limits/ , checked
  2026-12-31]**. Supabase Edge Functions cap memory at 256 MB, CPU at
  2 s per worker, wall clock 150 s/400 s **[docs:
  https://supabase.com/docs/guides/functions/limits , checked
  2026-12-31]**. Vercel Functions cap non-streamed response bodies at
  4.5 MB; streamed responses are exempt, and duration (including
  streamed sending) defaults to 300 s **[docs:
  https://vercel.com/docs/functions/limitations , checked 2026-12-31]**
  — so on Vercel a buffered >4.5 MB asset response does not merely risk
  memory, it fails outright unless streamed or redirected.
- Therefore the asset result type needs a stream variant
  (`ReadableStream<Uint8Array>` + content type/headers/status) beside
  the buffered one, with these rules **[estimate, to verify per
  runtime]**:
  - Prefer CDN/object-storage redirect where configured (upstream
    behavior, zero bytes through the function).
  - Stream from object storage with pull-based backpressure; never
    `arrayBuffer()` an asset on edge runtimes.
  - Compression: brotli/gzip of a stream changes bytes and CPU profile
    vs upstream whole-slice compression; either stream-compress with
    `CompressionStream` (verify output equivalence expectations —
    clients only need valid encoding, but judge byte comparison must
    then compare decompressed bodies) or serve identity when streaming.
    Decide explicitly; do not let runtime defaults decide.
  - Errors after first byte cannot change status; resolve existence and
    authorization before starting the stream (upstream already checks
    patch existence before redirect for the same reason).
  - Client disconnect must cancel the storage read (spike check 3 is
    the local proof; verify through each platform's proxy).
  - Range requests: upstream does not implement them in the handler;
    if a runtime/storage layer adds them implicitly, that is a
    divergence to record.
- **Flush is not needed for correctness** in either path today (single
  small manifest; assets are bulk transfer). It matters only if a
  future response trickles (e.g. MCP streaming transport), which is a
  separate spike.

## Unresolved: whole-asset reads and hashing with no streaming equivalent yet

Two upstream paths read and hash entire assets, and WebCrypto offers
no incremental digest (`crypto.subtle.digest` takes the complete
input), so "just stream it" does not currently work for them:

- **Legacy manifest asset shaping** reads the whole asset
  (`io.ReadAll`, `internal/update/updates.go:344`) and computes both
  SHA-256 (base64) and MD5 (hex) over the bytes to build the manifest
  asset entry. On an edge runtime this is whole-asset buffering plus
  two whole-input digests per uncached asset — exactly the memory
  profile the asset-streaming design exists to avoid. (The result is
  cached, which bounds frequency, not peak memory.)
- **Publish-time promote verification** streams in Go: staged blobs
  and sourcemaps are hash-checked through a tee reader while copying
  (`checkObjectHash`/`hashCheckedReader`, `internal/bucket/upload.go:180`,
  incremental `sha256.New()`), so Go never holds the blob. The TS
  equivalent needs incremental SHA-256 over a storage read stream;
  with only WebCrypto that means buffering the whole blob or shipping
  a pure-TS/WASM incremental SHA-256 (CPU cost on a 2 s Supabase
  budget, correctness vectors, and supply-chain review all apply).
  MD5 has no WebCrypto form at all.

Candidate strategies, none decided: pure-TS/WASM incremental hash;
runtime-native streaming hash where available (Node/Bun only — forks
behavior); trust storage-side checksums/metadata where the provider
guarantees them (changes the trust model vs Go's verify-the-bytes);
precompute hashes at upload time and store them (schema/behavior
change, needs divergence record); keep these paths on Node/Bun and
out of edge deployments (deployment-composition decision). Until one
is chosen and measured, edge publish and legacy-manifest serving are
open risks, not solved plumbing.

## Required evidence before claiming edge streaming works

1. Real path per runtime: deployed function → object storage fetch →
   streamed response → HTTP client, asset ≥ 32 MiB, hash intact.
2. Slow/stalled consumer: client reads at a throttled rate (and one
   that stops entirely); producer/storage reads must pause
   (backpressure through the platform proxy, not just in-process),
   and peak memory stays bounded independent of asset size.
3. Peak memory measured (isolate/worker metrics or RSS), single and
   at target concurrency, vs the buffered baseline.
4. Client disconnect mid-stream demonstrably cancels the storage
   read on each platform (origin-side observation, not just local
   `cancel()` callback).
5. Bounded-memory hashing strategy for the two paths above, measured
   for CPU time at bundle scale on the strictest runtime.
6. Mid-stream storage failure behavior per platform (truncation
   visibility, no success-looking Content-Length).

## Verification cases for runtime conformance

1. Golden multipart bytes (fixed boundary) equal Go's for manifest,
   directive, and signed variants; random-boundary responses equal
   after normalization; duplicated content-type present or divergence
   recorded.
2. 32 MiB asset through each runtime: intact hash, peak memory bounded
   (no whole-body copy), client abort stops origin reads.
3. Vercel: >4.5 MB asset succeeds streamed and via redirect; buffered
   path is unreachable for large bodies.
4. Workers/Supabase: concurrent large-asset downloads do not hit
   isolate/worker memory limits at the target concurrency.
5. Compression matrix (br/gzip/identity × buffered/streamed):
   decompressed bytes identical; `Content-Encoding`/`Vary` correct.
6. Mid-stream storage failure: connection terminates visibly (no
   silent truncation with a success-looking Content-Length).

## Open questions

1. Keep the duplicated `Content-Type`/`content-type` part headers for
   byte parity, or fix and record a divergence? (Client tolerance is
   proven by production use; parser strictness in future Expo clients
   is not.)
2. Does Go's implicit Content-Length on the manifest response matter to
   clients or intermediaries, and must the port set it explicitly on
   every runtime?
3. Stream-compress vs identity for streamed assets, per runtime CPU
   budget (Supabase 2 s CPU is the binding constraint).
4. MCP transport streaming requirements — out of scope here, needs its
   own check before the MCP stage.
5. Bounded-memory SHA-256/MD5 strategy (above) — blocks any claim
   that publish/promote and legacy manifest shaping run on edge
   runtimes within memory limits.
