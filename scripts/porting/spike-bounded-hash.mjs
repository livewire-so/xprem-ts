// Spike: bounded-memory incremental SHA-256 + MD5 for edge runtimes.
//
// Why this exists: two upstream paths hash whole assets.
//   - Legacy manifest asset shaping (internal/update/updates.go
//     shapeManifestAsset) io.ReadAll's the asset and computes SHA-256
//     (base64url) and MD5 (hex) over the bytes.
//   - Publish promote verification (internal/bucket/upload.go
//     checkObjectHash) streams through a tee reader into sha256.New().
// WebCrypto has no incremental digest and no MD5 at all, so on edge
// runtimes (Workers, Deno, Vercel edge) the only way to hash without
// holding the whole asset is an incremental implementation. This spike
// is that implementation in dependency-free JS, plus measurements:
// correctness vs node:crypto, peak-memory delta streaming 64 MiB vs the
// buffered baseline, throughput per chunk size, backpressure bound,
// and cancellation propagation. It proves the algorithm and the local
// memory bound; it does not prove any platform's HTTP-to-storage path.
//
// Run: node scripts/porting/spike-bounded-hash.mjs [--size-mib N]

import { createHash, randomBytes } from "node:crypto";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

// --- Incremental SHA-256 (FIPS 180-4), pure JS ------------------------------
// State: 8 words + one 64-byte block buffer. update() accepts any chunk
// size; only complete 64-byte blocks are compressed, the tail (<64 B)
// is retained. Peak extra memory is O(chunk), never O(asset).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export class Sha256 {
  #h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  #w = new Uint32Array(64);
  #tail = new Uint8Array(64);
  #tailLen = 0;
  #total = 0; // bytes; exact up to 2^53, far beyond any asset

  update(chunk) {
    this.#total += chunk.length;
    let off = 0;
    if (this.#tailLen > 0) {
      const take = Math.min(64 - this.#tailLen, chunk.length);
      this.#tail.set(chunk.subarray(0, take), this.#tailLen);
      this.#tailLen += take;
      off = take;
      if (this.#tailLen === 64) {
        this.#compress(this.#tail, 0);
        this.#tailLen = 0;
      }
    }
    while (off + 64 <= chunk.length) {
      this.#compress(chunk, off);
      off += 64;
    }
    if (off < chunk.length) {
      this.#tail.set(chunk.subarray(off), 0);
      this.#tailLen = chunk.length - off;
    }
    return this;
  }

  #compress(block, off) {
    const w = this.#w;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] =
        (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = this.#h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    const H = this.#h;
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }

  digest() {
    // Finalize on a copy of the state so digest() is idempotent-safe to
    // call once; the instance must not be updated afterwards.
    const bitLenHi = Math.floor(this.#total / 0x20000000);
    const bitLenLo = (this.#total << 3) >>> 0;
    const padLen = this.#tailLen < 56 ? 56 - this.#tailLen : 120 - this.#tailLen;
    const fin = new Uint8Array(this.#tailLen + padLen + 8);
    fin.set(this.#tail.subarray(0, this.#tailLen), 0);
    fin[this.#tailLen] = 0x80;
    const dv = new DataView(fin.buffer);
    dv.setUint32(fin.length - 8, bitLenHi);
    dv.setUint32(fin.length - 4, bitLenLo);
    const savedH = Uint32Array.from(this.#h);
    for (let off = 0; off < fin.length; off += 64) this.#compress(fin, off);
    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) odv.setUint32(i * 4, this.#h[i]);
    this.#h.set(savedH);
    return out;
  }
}

// --- Incremental MD5 (RFC 1321), pure JS ------------------------------------
// Same shape as Sha256. MD5 exists here only because the legacy manifest
// asset key is an MD5 hex digest upstream; it is not a security choice.
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
}
const rotl = (x, n) => (x << n) | (x >>> (32 - n));

export class Md5 {
  #h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  #tail = new Uint8Array(64);
  #tailLen = 0;
  #total = 0;

  update(chunk) {
    this.#total += chunk.length;
    let off = 0;
    if (this.#tailLen > 0) {
      const take = Math.min(64 - this.#tailLen, chunk.length);
      this.#tail.set(chunk.subarray(0, take), this.#tailLen);
      this.#tailLen += take;
      off = take;
      if (this.#tailLen === 64) {
        this.#compress(this.#tail, 0);
        this.#tailLen = 0;
      }
    }
    while (off + 64 <= chunk.length) {
      this.#compress(chunk, off);
      off += 64;
    }
    if (off < chunk.length) {
      this.#tail.set(chunk.subarray(off), 0);
      this.#tailLen = chunk.length - off;
    }
    return this;
  }

  #compress(block, off) {
    const m = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      m[i] =
        block[j] | (block[j + 1] << 8) | (block[j + 2] << 16) | (block[j + 3] << 24);
    }
    let [a, b, c, d] = this.#h;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const tmp = d;
      d = c;
      c = b;
      b = (b + rotl((a + f + MD5_K[i] + m[g]) | 0, MD5_S[i])) | 0;
      a = tmp;
    }
    const H = this.#h;
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
  }

  digest() {
    const bitLenLo = (this.#total << 3) >>> 0;
    const bitLenHi = Math.floor(this.#total / 0x20000000);
    const padLen = this.#tailLen < 56 ? 56 - this.#tailLen : 120 - this.#tailLen;
    const fin = new Uint8Array(this.#tailLen + padLen + 8);
    fin.set(this.#tail.subarray(0, this.#tailLen), 0);
    fin[this.#tailLen] = 0x80;
    const dv = new DataView(fin.buffer);
    dv.setUint32(fin.length - 8, bitLenLo, true);
    dv.setUint32(fin.length - 4, bitLenHi, true);
    const savedH = Uint32Array.from(this.#h);
    for (let off = 0; off < fin.length; off += 64) this.#compress(fin, off);
    const out = new Uint8Array(16);
    const odv = new DataView(out.buffer);
    for (let i = 0; i < 4; i++) odv.setUint32(i * 4, this.#h[i], true);
    this.#h.set(savedH);
    return out;
  }
}

const hex = (bytes) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Hash a web ReadableStream<Uint8Array> with both digests in one pass.
// Pull-based reader: the next chunk is requested only after the current
// one is hashed, so in-flight bytes <= one chunk + stream queue. The
// AbortSignal cancels the reader, which propagates to the source (in
// production: the storage fetch body).
export async function hashStream(stream, { signal, yieldEveryBytes = 4 * 1024 * 1024 } = {}) {
  const sha = new Sha256();
  const md5 = new Md5();
  const reader = stream.getReader();
  const onAbort = () => reader.cancel(signal.reason).catch(() => {});
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  let bytes = 0;
  let sinceYield = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) throw signal.reason;
      sha.update(value);
      md5.update(value);
      bytes += value.length;
      sinceYield += value.length;
      // Pure-JS hashing is CPU-bound: with an always-ready source the
      // read loop is microtask-only and starves timers/abort delivery
      // (measured: a 50 ms abort never fired over 256 MiB). Yield to
      // the event loop periodically so cancellation is observable.
      // This does not reduce CPU time; it bounds abort latency.
      if (yieldEveryBytes > 0 && sinceYield >= yieldEveryBytes) {
        sinceYield = 0;
        await new Promise((r) => setTimeout(r, 0));
        if (signal?.aborted) throw signal.reason;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return { sha256: sha.digest(), md5: md5.digest(), bytes };
}

// --- Checks -------------------------------------------------------------------
const sizeMib = Number(
  process.argv.find((a) => a.startsWith("--size-mib="))?.split("=")[1] ?? 64,
);

// 1. Correctness vs node:crypto, incl. padding boundaries and odd splits.
{
  const lengths = [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 65537];
  let ok = true;
  for (const len of lengths) {
    const data = randomBytes(len);
    for (const split of [1, 7, 64, 4096]) {
      const sha = new Sha256();
      const md5 = new Md5();
      for (let off = 0; off < len; off += split) {
        const part = data.subarray(off, Math.min(len, off + split));
        sha.update(part);
        md5.update(part);
      }
      if (hex(sha.digest()) !== createHash("sha256").update(data).digest("hex")) ok = false;
      if (hex(md5.digest()) !== createHash("md5").update(data).digest("hex")) ok = false;
    }
  }
  check("incremental sha256+md5 == node:crypto (14 lengths x 4 splits)", ok);
}

// Deterministic pseudo-random chunk source: a 1 MiB block repeated with a
// per-chunk XOR so chunks are not identical, generated on pull.
function chunkSource(totalBytes, chunkBytes, stats) {
  const block = randomBytes(1024 * 1024);
  let produced = 0;
  let seq = 0;
  return new ReadableStream(
    {
      pull(controller) {
        if (stats.cancelled) return;
        if (produced >= totalBytes) {
          controller.close();
          return;
        }
        const n = Math.min(chunkBytes, totalBytes - produced);
        const chunk = new Uint8Array(n);
        for (let off = 0; off < n; off += block.length) {
          chunk.set(block.subarray(0, Math.min(block.length, n - off)), off);
        }
        chunk[0] ^= seq & 0xff;
        seq++;
        produced += n;
        stats.produced = produced;
        stats.inFlight = Math.max(stats.inFlight, controller.desiredSize === null ? 0 : 1);
        controller.enqueue(chunk);
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 1 },
  );
}

function rssMiB() {
  return process.memoryUsage().rss / 1048576;
}

// 2. Streaming memory bound + throughput at the design chunk size.
const CHUNK = 64 * 1024;
{
  const total = sizeMib * 1024 * 1024;
  const stats = { produced: 0, inFlight: 0, cancelled: false };
  globalThis.gc?.();
  const rssBefore = rssMiB();
  let rssPeak = rssBefore;
  const sampler = setInterval(() => {
    rssPeak = Math.max(rssPeak, rssMiB());
  }, 5);
  const t0 = performance.now();
  const { bytes } = await hashStream(chunkSource(total, CHUNK, stats));
  const elapsedMs = performance.now() - t0;
  clearInterval(sampler);
  rssPeak = Math.max(rssPeak, rssMiB());
  const mibPerSec = sizeMib / (elapsedMs / 1000);
  console.log(
    `     streamed ${sizeMib} MiB dual-hash: ${elapsedMs.toFixed(0)} ms, ` +
      `${mibPerSec.toFixed(1)} MiB/s, RSS delta peak ${(rssPeak - rssBefore).toFixed(1)} MiB`,
  );
  check("streamed byte count exact", bytes === total);
  check(
    "peak RSS delta bounded (< 16 MiB for 64 MiB asset)",
    rssPeak - rssBefore < 16,
    `delta ${(rssPeak - rssBefore).toFixed(1)} MiB`,
  );
}

// 3. Buffered baseline for contrast (what WebCrypto-only would force).
{
  const total = sizeMib * 1024 * 1024;
  globalThis.gc?.();
  const rssBefore = rssMiB();
  const buf = new Uint8Array(total);
  buf.set(randomBytes(1024 * 1024), 0);
  await crypto.subtle.digest("SHA-256", buf);
  const delta = rssMiB() - rssBefore;
  console.log(`     buffered baseline RSS delta: ${delta.toFixed(1)} MiB (holds ${sizeMib} MiB asset)`);
  check("buffered baseline holds the asset (delta > size/2)", delta > sizeMib / 2);
}

// 4. Chunk-size sweep: throughput should be flat; memory scales with chunk.
for (const chunk of [16 * 1024, 256 * 1024, 1024 * 1024]) {
  const total = 32 * 1024 * 1024;
  const stats = { produced: 0, inFlight: 0, cancelled: false };
  const t0 = performance.now();
  await hashStream(chunkSource(total, chunk, stats));
  const ms = performance.now() - t0;
  console.log(
    `     chunk ${chunk / 1024} KiB: ${(32 / (ms / 1000)).toFixed(1)} MiB/s dual-hash`,
  );
}

// 5. Cancellation: abort mid-stream stops the producer promptly.
{
  const total = 256 * 1024 * 1024;
  const stats = { produced: 0, inFlight: 0, cancelled: false };
  const ac = new AbortController();
  const promise = hashStream(chunkSource(total, CHUNK, stats), { signal: ac.signal });
  setTimeout(() => ac.abort(new Error("client disconnect")), 50);
  let threw = false;
  try {
    await promise;
  } catch {
    threw = true;
  }
  check("abort rejects hashStream", threw);
  check(
    "producer cancelled, produced << total",
    stats.cancelled && stats.produced < total / 4,
    `produced ${(stats.produced / 1048576).toFixed(1)} MiB of 256 MiB`,
  );
}

// 6. Backpressure: slow consumer, in-flight stays at the queue bound.
// hashStream reads pull-based; simulate a slow hash step by wrapping the
// source and counting enqueued-but-unread chunks via desiredSize.
{
  let maxQueued = 0;
  let produced = 0;
  const totalChunks = 40;
  const stream = new ReadableStream(
    {
      pull(controller) {
        if (produced >= totalChunks) return controller.close();
        produced++;
        maxQueued = Math.max(maxQueued, totalChunks - produced >= 0 ? 1 - controller.desiredSize : 0);
        controller.enqueue(new Uint8Array(CHUNK).fill(produced));
      },
    },
    { highWaterMark: 1 },
  );
  const reader = stream.getReader();
  let read = 0;
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
    read++;
    await new Promise((r) => setTimeout(r, 2)); // slow consumer
  }
  check("slow consumer: all chunks read, queue never exceeded HWM+1", read === totalChunks && maxQueued <= 2, `maxQueued=${maxQueued}`);
}

// 7. SHA-256-only throughput (publish promote verification path).
{
  const total = 32 * 1024 * 1024;
  const stats = { produced: 0, inFlight: 0, cancelled: false };
  const sha = new Sha256();
  const reader = chunkSource(total, CHUNK, stats).getReader();
  const t0 = performance.now();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sha.update(value);
  }
  const ms = performance.now() - t0;
  console.log(`     sha256-only: ${(32 / (ms / 1000)).toFixed(1)} MiB/s`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
