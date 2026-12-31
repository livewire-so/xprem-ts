// Load / latency sanity, local form (stage6.md gate 11).
//
// Open-loop rate generator against a seeded local stack: manifest
// (signed and unsigned), asset fetch, and publish throughput, TS
// first then the Go oracle on the same database/bucket as baseline.
// Rates are the gate's 20 and 50 RPS; each phase warms up, then
// measures a fixed window and reports achieved RPS, error rate, and
// p50/p95/p99 latency.
//
// Fidelity limits, stated plainly: one host, loopback, local disk
// bucket, local-cache manifest envelopes, tiny fixture assets, and
// the load generator sharing the CPU with the server. Numbers here
// are a regression sanity check and a Go-vs-TS ratio on identical
// local conditions -- they do not close the hosted load gate
// (stage6-hosting.md section 4 needs a production-shaped stack;
// test/load/loadtest.js is the k6 fleet model for that).
//
// Manifest phases run twice per rate: fixed device id (warm local
// cache envelope) and rotating device ids (cache-miss path through
// the database and signing). Signed phases request a signature on
// every call, like a code-signing fleet.
//
// Requires CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN,
// CONFORMANCE_GO_BIN (prebuilt oracle; never built here).
// Optional: LOAD_PHASE_SECONDS (default 15), LOAD_RATES (default
// "20,50").

import { randomUUID } from "node:crypto";
import {
  APP_ID,
  CHANNEL,
  Checker,
  EMBEDDED_UPDATE_UUID,
  RUNTIME,
  createSeeded,
  dropSeeded,
  fetchManifest,
  makeWorkDir,
  notRun,
  parseArgs,
  publishUpdate,
  removeWorkDir,
  startSeededServer,
} from "./lib.mjs";

function percentile(sorted, q) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.floor(q * sorted.length));
  return sorted[index];
}

// Open-loop: schedule `rate` requests per second for `seconds`,
// regardless of completion (bounded in-flight to protect the
// generator itself). Returns latency/error statistics for requests
// started inside the measurement window.
async function driveRate({ rate, seconds, makeRequest, maxInFlight = 400 }) {
  const latencies = [];
  let errors = 0;
  let dropped = 0;
  let started = 0;
  const inFlight = new Set();
  const intervalMs = 1000 / rate;
  const deadline = Date.now() + seconds * 1000;
  let nextAt = Date.now();
  while (Date.now() < deadline) {
    const now = Date.now();
    if (now < nextAt) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(nextAt - now, 20)));
      continue;
    }
    nextAt += intervalMs;
    if (nextAt < now - 1000) nextAt = now; // generator fell behind; do not burst-catch-up
    if (inFlight.size >= maxInFlight) {
      dropped++;
      continue;
    }
    started++;
    const startedAt = performance.now();
    const task = (async () => {
      try {
        const status = await makeRequest();
        if (status !== 200) errors++;
      } catch {
        errors++;
      } finally {
        latencies.push(performance.now() - startedAt);
      }
    })();
    inFlight.add(task);
    task.finally(() => inFlight.delete(task));
  }
  await Promise.allSettled([...inFlight]);
  latencies.sort((a, b) => a - b);
  return {
    rate,
    started,
    dropped,
    errors,
    errorRate: started ? errors / started : 0,
    achievedRps: started / seconds,
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    p99: percentile(latencies, 0.99),
    max: latencies[latencies.length - 1] ?? null,
  };
}

function manifestRequest(base, { signed, rotatingDevice }) {
  return async () => {
    const headers = {
      "expo-app-id": APP_ID,
      "expo-channel-name": CHANNEL,
      "expo-platform": "ios",
      "expo-protocol-version": "1",
      "expo-runtime-version": RUNTIME,
      "expo-embedded-update-id": EMBEDDED_UPDATE_UUID,
      "expo-current-update-id": EMBEDDED_UPDATE_UUID,
      "eas-client-id": rotatingDevice
        ? randomUUID()
        : "00000000-0000-4000-8000-0000000000aa",
    };
    if (signed) {
      headers["expo-expect-signature"] = 'sig, keyid="main", alg="rsa-v1_5-sha256"';
    }
    const response = await fetch(base + "/manifest", {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    await response.arrayBuffer();
    return response.status;
  };
}

function fmt(stats) {
  const ms = (v) => (v === null ? "n/a" : `${v.toFixed(1)}ms`);
  return (
    `achieved ${stats.achievedRps.toFixed(1)} rps, errors ${stats.errors}/${stats.started} ` +
    `(${(stats.errorRate * 100).toFixed(2)}%), dropped ${stats.dropped}, ` +
    `p50 ${ms(stats.p50)} p95 ${ms(stats.p95)} p99 ${ms(stats.p99)} max ${ms(stats.max)}`
  );
}

async function measureServer(checker, label, base, { rates, phaseSeconds, assetPath }) {
  const results = {};
  const phases = [
    ["manifest unsigned, fixed device", manifestRequest(base, { signed: false, rotatingDevice: false })],
    ["manifest signed, fixed device", manifestRequest(base, { signed: true, rotatingDevice: false })],
    ["manifest signed, rotating device (cache-miss)", manifestRequest(base, { signed: true, rotatingDevice: true })],
    ["asset fetch", async () => {
      const response = await fetch(base + assetPath, {
        headers: { "expo-app-id": APP_ID },
        signal: AbortSignal.timeout(30_000),
      });
      await response.arrayBuffer();
      return response.status;
    }],
  ];
  for (const [phaseLabel, makeRequest] of phases) {
    for (const rate of rates) {
      await driveRate({ rate, seconds: 3, makeRequest }); // warmup, unmeasured
      const stats = await driveRate({ rate, seconds: phaseSeconds, makeRequest });
      results[`${phaseLabel} @${rate}`] = stats;
      console.log(`  INFO ${label} ${phaseLabel} @ ${rate} rps: ${fmt(stats)}`);
      checker.check(`${label} ${phaseLabel} @ ${rate} rps: error rate < 0.1%`,
        stats.errorRate < 0.001, fmt(stats));
      checker.check(`${label} ${phaseLabel} @ ${rate} rps: generator kept up (dropped 0)`,
        stats.dropped === 0, `dropped ${stats.dropped}`);
    }
  }
  // Publish throughput: 4-way concurrent publishes for a fixed count.
  const publishCount = 20;
  const publishStarted = performance.now();
  let publishErrors = 0;
  let nextPublish = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (nextPublish < publishCount) {
      const index = nextPublish++;
      try {
        await publishUpdate(base, { label: `load-${label}-${index}` });
      } catch {
        publishErrors++;
      }
    }
  }));
  const publishSeconds = (performance.now() - publishStarted) / 1000;
  console.log(
    `  INFO ${label} publish: ${publishCount - publishErrors}/${publishCount} ok in ` +
    `${publishSeconds.toFixed(1)}s (${((publishCount - publishErrors) / publishSeconds).toFixed(2)} publishes/s at 4-way concurrency)`,
  );
  checker.check(`${label} publish throughput: no errors`, publishErrors === 0,
    `${publishErrors} errors`);
  results.publishPerSecond = (publishCount - publishErrors) / publishSeconds;
  return results;
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  const goBin = process.env.CONFORMANCE_GO_BIN;
  if (!adminURL || !seedBin || !goBin) {
    return notRun(
      "load-sanity",
      "CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN and CONFORMANCE_GO_BIN are required",
    );
  }
  const rates = (process.env.LOAD_RATES ?? "20,50").split(",").map(Number);
  const phaseSeconds = Number(process.env.LOAD_PHASE_SECONDS ?? "15");
  const workDir = makeWorkDir("load");
  const checker = new Checker("load-sanity local (TS vs Go baseline)");
  let seeded = null;
  let server = null;
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "load" });

    server = await startSeededServer({ kind: "node", goBin, seeded, workDir, label: "load-ts" });
    checker.check("TS server ready", server.readyStatus === 200, `got ${server.readyStatus}`);
    const seedPublish = await publishUpdate(server.base, { label: "load-seed" });
    const manifest = await fetchManifest(server.base);
    const assetUrl = new URL(manifest.json.launchAsset.url);
    const assetPath = assetUrl.pathname + assetUrl.search;
    void seedPublish;
    const tsResults = await measureServer(checker, "ts", server.base, { rates, phaseSeconds, assetPath });
    await server.stop();
    server = null;

    server = await startSeededServer({ kind: "go", goBin, seeded, workDir, label: "load-go" });
    checker.check("Go server ready", server.readyStatus === 200, `got ${server.readyStatus}`);
    const goResults = await measureServer(checker, "go", server.base, { rates, phaseSeconds, assetPath });
    await server.stop();
    server = null;

    console.log("  INFO p99 ratio TS/Go (local, same host; >1 means TS slower):");
    for (const key of Object.keys(tsResults)) {
      if (key === "publishPerSecond") continue;
      const ratio = tsResults[key].p99 / goResults[key].p99;
      console.log(`  INFO   ${key}: TS p99 ${tsResults[key].p99.toFixed(1)}ms, Go p99 ${goResults[key].p99.toFixed(1)}ms, ratio ${ratio.toFixed(2)}`);
    }
    console.log(
      `  INFO publish throughput ratio TS/Go: ${(tsResults.publishPerSecond / goResults.publishPerSecond).toFixed(2)}`,
    );
  } catch (error) {
    checker.check("load-sanity completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await server?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
