// Workers-emulator driver for the edge streaming proof: boots
// streaming-worker.ts under wrangler dev --local (miniflare/workerd,
// pinned CLI), issues exactly one measurement request, and asserts
// every check inside the worker passed.
//
// Readiness is probed at TCP level, never HTTP: every HTTP request
// to this worker runs a full measurement, so a health-check loop
// would queue measurements behind each other.

import { connect } from "node:net";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import {
  Checker,
  fetchBounded,
  freePort,
  makeWorkDir,
  parseArgs,
  removeWorkDir,
  repoRoot,
  spawnManaged,
} from "./lib.mjs";

const WRANGLER_PIN = "wrangler@4.177.0";

async function waitForTcp(managed, port, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (managed.exited()) {
      throw new Error(
        `wrangler exited during boot (${JSON.stringify(managed.exited())}); log tail:\n${managed.logTail()}`,
      );
    }
    const open = await new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mib = args.mib ?? "4";
  const workDir = makeWorkDir("streaming-workers");
  const checker = new Checker("streaming[workers]");
  const port = await freePort();
  const configPath = join(workDir, "wrangler.toml");
  writeFileSync(
    configPath,
    [
      'name = "conformance-streaming"',
      `main = ${JSON.stringify(join(repoRoot, "scripts/conformance/streaming-worker.ts"))}`,
      'compatibility_date = "2025-06-01"',
      'compatibility_flags = ["nodejs_compat"]',
      "",
    ].join("\n"),
  );
  const wrangler = (process.env.CONFORMANCE_WRANGLER_CMD ?? "")
    .split(/\s+/)
    .filter(Boolean);
  const command = wrangler.length ? wrangler : ["npx", "--yes", WRANGLER_PIN];
  const managed = spawnManaged(
    command[0],
    [
      ...command.slice(1),
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--config",
      configPath,
    ],
    { cwd: workDir, label: "streaming-workers", workDir },
  );
  try {
    const up = await waitForTcp(managed, port);
    if (!checker.check("wrangler dev --local listening", up, managed.logTail())) {
      return checker.finish();
    }
    // One measurement request. Pure-TS hashing in workerd is
    // CPU-bound; allow minutes, not the suite's 15s bound.
    const response = await fetchBounded(`http://127.0.0.1:${port}/?mib=${mib}`, {
      signal: AbortSignal.timeout(300_000),
    });
    const result = await response.json();
    for (const { name, ok, detail } of result.checks ?? []) {
      checker.check(name, ok, detail);
    }
    checker.check("worker answered 200", response.status === 200,
      `got ${response.status}`);
    console.log(`streaming[workers] metrics: ${JSON.stringify(result.metrics)}`);
  } catch (error) {
    checker.check("streaming[workers] completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await managed.stop();
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
