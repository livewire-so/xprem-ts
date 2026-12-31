// Edge streaming proof (D-9 / G-13): large-asset hashing is
// bounded-memory on the production code path.
//
// What is measured, on the real implementations (not spikes):
//   1. hashCheckedReader (internal/bucket/upload.ts) -- the reader
//      every blob upload and hash verification flows through --
//      streams a large asset chunk by chunk: produced-minus-consumed
//      bytes stay within a few chunks against a slow consumer, the
//      incremental Sha256 digest is correct, a wrong expected hash
//      errors at EOF, and consumer cancel propagates to the producer.
//   2. checkObjectHash over a fake Store: the verification read must
//      drain, not buffer. (This harness caught it buffering the whole
//      blob through readAllBytes; see the fix in upload.ts.)
//   3. Incremental Sha256+Md5 (internal/gostd, D-9) over the same
//      stream: constant state, correct digests, throughput reported
//      for the edge CPU budget.
//
// Memory evidence is twofold: in-flight byte accounting (exact, every
// runtime) and RSS delta where the runtime exposes it (Node/Bun;
// Workers does not, and the harness says so instead of inventing a
// number). The Workers-emulator run is streaming-worker.ts under
// wrangler dev --local (CI job conformance-streaming-workers).
//
// Run: node scripts/conformance/streaming.ts [--mib 64]
//      bun  scripts/conformance/streaming.ts [--mib 64]

import { checkObjectHash, hashCheckedReader } from "../../internal/bucket/upload.ts";
import { base64RawUrlEncode } from "../../internal/gostd/encoding_base64.ts";
import { Md5 } from "../../internal/gostd/crypto_md5.ts";
import { Sha256 } from "../../internal/gostd/crypto_sha256.ts";
import type { Store } from "../../internal/objectstore/store.ts";
import { BucketFile } from "../../internal/types/types.ts";

export interface StreamingResult {
  mib: number;
  chunkBytes: number;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  metrics: {
    maxInFlightBytes: number;
    rssDeltaBytes: number | null;
    hashCheckedMs: number;
    dualHashMiBPerSec: number;
  };
}

const CHUNK = 64 * 1024;

function chunkAt(index: number): Uint8Array {
  const chunk = new Uint8Array(CHUNK).fill(index & 0xff);
  // Position markers so a reordered or duplicated chunk changes the
  // digest even though the fill byte repeats every 256 chunks.
  const view = new DataView(chunk.buffer);
  view.setUint32(0, index, true);
  view.setUint32(CHUNK - 4, index ^ 0xffffffff, true);
  return chunk;
}

function expectedDigests(totalChunks: number): { sha256: string; md5: string } {
  const sha = new Sha256();
  const md5 = new Md5();
  for (let i = 0; i < totalChunks; i++) {
    const chunk = chunkAt(i);
    sha.update(chunk);
    md5.update(chunk);
  }
  return { sha256: sha.hexDigest(), md5: md5.hexDigest() };
}

interface ProducerStats {
  producedBytes: number;
  cancelled: boolean;
}

function producerStream(
  totalChunks: number,
  stats: ProducerStats,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= totalChunks) {
          controller.close();
          return;
        }
        const chunk = chunkAt(index++);
        stats.producedBytes += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 1 },
  );
}

function rssBytes(): number | null {
  const proc = (globalThis as { process?: { memoryUsage?: () => { rss: number } } })
    .process;
  try {
    const rss = proc?.memoryUsage ? proc.memoryUsage().rss : null;
    // workerd's nodejs_compat process.memoryUsage reports zeros;
    // that is "not measurable", not a zero delta.
    return rss !== null && rss > 0 ? rss : null;
  } catch {
    return null;
  }
}

export async function measureStreaming(mib: number): Promise<StreamingResult> {
  const totalChunks = Math.max(1, Math.round((mib * 1024 * 1024) / CHUNK));
  const totalBytes = totalChunks * CHUNK;
  const checks: StreamingResult["checks"] = [];
  const check = (name: string, ok: boolean, detail = "") => {
    checks.push({ name, ok, detail });
  };
  const expected = expectedDigests(totalChunks);
  // base64url of the expected digest bytes, via the gostd encoder.
  const digestBytes = new Uint8Array(
    expected.sha256.match(/../g)!.map((hex) => parseInt(hex, 16)),
  );
  const expectedB64Url = base64RawUrlEncode(digestBytes);

  // 1. hashCheckedReader with a slow consumer.
  const stats: ProducerStats = { producedBytes: 0, cancelled: false };
  let consumedBytes = 0;
  let maxInFlightBytes = 0;
  const rssBefore = rssBytes();
  const started = performance.now();
  {
    const checked = hashCheckedReader(
      producerStream(totalChunks, stats),
      expectedB64Url,
    );
    const reader = checked.getReader();
    let reads = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      consumedBytes += value.length;
      maxInFlightBytes = Math.max(
        maxInFlightBytes,
        stats.producedBytes - consumedBytes,
      );
      reads++;
      if (reads % 16 === 0) {
        // Slow consumer: a buffering implementation would run the
        // producer to completion during these pauses.
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    reader.releaseLock();
  }
  const hashCheckedMs = performance.now() - started;
  const rssAfter = rssBytes();
  const rssDeltaBytes =
    rssBefore !== null && rssAfter !== null ? rssAfter - rssBefore : null;

  check(
    "hashCheckedReader streams the whole asset intact",
    consumedBytes === totalBytes,
    `${consumedBytes}/${totalBytes} bytes`,
  );
  check(
    "in-flight bytes stay bounded against a slow consumer (<= 4 chunks)",
    maxInFlightBytes <= 4 * CHUNK,
    `max in-flight ${maxInFlightBytes} bytes for a ${mib} MiB asset`,
  );
  if (rssDeltaBytes !== null) {
    check(
      "RSS delta is a small fraction of asset size (< 1/4)",
      rssDeltaBytes < totalBytes / 4,
      `rss delta ${(rssDeltaBytes / 1048576).toFixed(1)} MiB for ${mib} MiB asset`,
    );
  }

  // 2. Wrong hash errors at EOF; cancel propagates.
  {
    let errored = false;
    const wrong = hashCheckedReader(
      producerStream(8, { producedBytes: 0, cancelled: false }),
      base64RawUrlEncode(new Uint8Array(32)),
    );
    try {
      const reader = wrong.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      errored = true;
    }
    check("hash mismatch errors at EOF", errored);
  }
  {
    const cancelStats: ProducerStats = { producedBytes: 0, cancelled: false };
    const checked = hashCheckedReader(
      producerStream(totalChunks, cancelStats),
      expectedB64Url,
    );
    const reader = checked.getReader();
    await reader.read();
    await reader.cancel();
    check("consumer cancel propagates to the producer", cancelStats.cancelled);
  }

  // 3. checkObjectHash drains instead of buffering.
  {
    const storeStats: ProducerStats = { producedBytes: 0, cancelled: false };
    const store = {
      get: async () =>
        new BucketFile({ reader: producerStream(totalChunks, storeStats) }),
    } as unknown as Store;
    const rssPre = rssBytes();
    await checkObjectHash(
      new AbortController().signal,
      store,
      "conformance/blob",
      expectedB64Url,
    );
    const rssPost = rssBytes();
    check(
      "checkObjectHash verifies the whole asset",
      storeStats.producedBytes === totalBytes,
      `${storeStats.producedBytes}/${totalBytes} bytes`,
    );
    if (rssPre !== null && rssPost !== null) {
      check(
        "checkObjectHash RSS delta bounded (< 1/4 of asset)",
        rssPost - rssPre < totalBytes / 4,
        `rss delta ${((rssPost - rssPre) / 1048576).toFixed(1)} MiB for ${mib} MiB asset`,
      );
    }
  }

  // 4. Incremental dual hashing throughput (edge CPU evidence).
  const dualStarted = performance.now();
  {
    const sha = new Sha256();
    const md5 = new Md5();
    const stats4: ProducerStats = { producedBytes: 0, cancelled: false };
    const reader = producerStream(totalChunks, stats4).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sha.update(value);
      md5.update(value);
    }
    check(
      "incremental Sha256 digest correct",
      sha.hexDigest() === expected.sha256,
      sha.hexDigest().slice(0, 16) + "…",
    );
    check(
      "incremental Md5 digest correct",
      md5.hexDigest() === expected.md5,
      md5.hexDigest().slice(0, 16) + "…",
    );
  }
  const dualMs = performance.now() - dualStarted;

  return {
    mib,
    chunkBytes: CHUNK,
    checks,
    metrics: {
      maxInFlightBytes,
      rssDeltaBytes,
      hashCheckedMs: Math.round(hashCheckedMs),
      dualHashMiBPerSec: Math.round((mib / (dualMs / 1000)) * 10) / 10,
    },
  };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const mibIndex = argv.indexOf("--mib");
  const mib = mibIndex >= 0 ? Number(argv[mibIndex + 1]) : 64;
  const result = await measureStreaming(mib);
  let failed = 0;
  for (const { name, ok, detail } of result.checks) {
    console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) failed++;
  }
  console.log(
    `streaming metrics: ${JSON.stringify(result.metrics)} ` +
      `(asset ${result.mib} MiB, chunk ${result.chunkBytes} B)`,
  );
  if (failed) {
    console.log(`streaming: FAILED ${failed}/${result.checks.length} checks`);
    return 1;
  }
  console.log(`streaming: passed (${result.checks.length} checks)`);
  return 0;
}

const invoked = (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1];
if (invoked && import.meta.url.endsWith(invoked.split("/").pop() ?? "")) {
  process.exit(await main());
}
