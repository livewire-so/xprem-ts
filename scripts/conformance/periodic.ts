// Periodic job single-fire against real Postgres (D-10).
//
// Two separate TS processes run the jobs client against one database,
// both with the same periodic job registered. The river_job unique
// index must admit exactly one insert per period bucket, and the
// worker must execute exactly once per bucket -- across two buckets,
// so a harness that only proved "the first tick dedupes" cannot pass
// by accident.
//
// Determinism: both children share a FakeClock pinned inside a fixed
// hourly bucket, and the parent advances it by exactly one interval
// between ticks. Wall-clock races at bucket boundaries are therefore
// impossible; the only concurrency left is the real one -- two
// processes inserting into the same unique index at the same time.
//
// The probe table is created by this harness in its own owned
// database (created and dropped by the run, like the judge's). No
// product schema is touched: the river schema comes from the port's
// own migrateRiverSchema release step.
//
// Requires CONFORMANCE_PG_ADMIN_URL (maintenance-database URL).
// Run: node scripts/conformance/periodic.ts

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import pg from "pg";
import { initConfigDefaults } from "../../config/config.ts";
import {
  Client,
  addWorker,
  migrateRiverSchema,
  newPeriodicJob,
  periodicInterval,
} from "../../internal/jobs/client.ts";
import { FakeClock } from "../../internal/types/clock.ts";
import { PgPoolExecutor } from "../../platform/postgres/pg-executor.ts";

const KIND = "conformance_periodic_probe";
const INTERVAL_NS = 3_600_000_000_000n; // 1h
// 2026-01-01T00:01:00Z: inside the hourly bucket starting at
// 1767225600, so runOnStart fires that bucket and one advance lands
// in the next.
const START_WALL_NS = 1_767_225_660_000_000_000n;

const failures: string[] = [];
let checkCount = 0;
function check(name: string, ok: boolean, detail = ""): boolean {
  checkCount++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures.push(name);
  return ok;
}

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[arg.slice(2)] = next;
      i++;
    } else {
      args[arg.slice(2)] = "true";
    }
  }
  return args;
}

// --- Child process: one jobs client --------------------------------

async function runChild(args: Record<string, string>): Promise<number> {
  initConfigDefaults(() => "");
  const clientId = args["client-id"] ?? "child";
  const executor = new PgPoolExecutor({
    connectionString: args["db-url"],
    max: 5,
  });
  const clock = new FakeClock({
    wallNs: BigInt(args["wall-ns"] ?? START_WALL_NS.toString()),
    monotonicNs: 0n,
  });
  const client = new Client(executor, {
    clock,
    clientId,
    pollIntervalMs: 100,
    // The poll loop's timer never fires on its own: ticks are driven
    // by the parent so both children tick concurrently on command.
    // The loop still runs its first cycle at start(), which is the
    // concurrent first fire under test.
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    logger: (format, ...rest) =>
      console.log(`[${clientId}] ${format.replace(/%[vds]/g, () => String(rest.shift()))}`),
  });
  addWorker(client.workers(), {
    kind: KIND,
    decodeArgs: () => ({}),
    work: async () => {
      await executor.query(
        "INSERT INTO conformance_periodic_probe (client_id) VALUES ($1)",
        [clientId],
      );
    },
  });
  client.addPeriodic(
    newPeriodicJob(
      periodicInterval(INTERVAL_NS),
      () => ({
        args: { kind: () => KIND, encodeArgs: () => "{}" },
      }),
      { id: "conformance-hourly", runOnStart: true },
    ),
  );

  const controller = new AbortController();
  console.log("READY");
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const command = line.trim();
    if (command === "go") {
      await client.start(controller.signal);
      console.log("STARTED");
    } else if (command === "tick") {
      clock.advance(INTERVAL_NS);
      await client.pollOnce(controller.signal);
      console.log("TICKED");
    } else if (command === "stop") {
      break;
    }
  }
  await client.stop();
  await executor.close();
  console.log("STOPPED");
  return 0;
}

// --- Parent ---------------------------------------------------------

interface Child {
  proc: ChildProcess;
  lines: string[];
  waiters: Array<{ marker: string; resolve: () => void }>;
  // Captured at spawn: an 'exit' listener attached after the child
  // already died never fires, which would stall teardown for the
  // full timeout and then drop the database while the child's
  // connections may still be closing.
  exited: Promise<void>;
}

function spawnChild(dbURL: string, clientId: string): Child {
  const proc = spawn(
    "node",
    [
      "scripts/conformance/periodic.ts",
      "--child",
      "--db-url",
      dbURL,
      "--client-id",
      clientId,
      "--wall-ns",
      START_WALL_NS.toString(),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const child: Child = {
    proc,
    lines: [],
    waiters: [],
    exited: new Promise((resolve) => proc.once("exit", () => resolve())),
  };
  const rl = createInterface({ input: proc.stdout! });
  rl.on("line", (line) => {
    child.lines.push(line);
    console.log(`  [${clientId}] ${line}`);
    child.waiters = child.waiters.filter(({ marker, resolve }) => {
      if (line === marker) {
        resolve();
        return false;
      }
      return true;
    });
  });
  proc.stderr!.on("data", (chunk) =>
    process.stderr.write(`  [${clientId}:stderr] ${chunk}`),
  );
  return child;
}

function waitFor(child: Child, marker: string, timeoutMs = 30_000): Promise<void> {
  if (child.lines.includes(marker)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`child never printed ${marker}; lines: ${child.lines.join(" | ")}`)),
      timeoutMs,
    );
    child.waiters.push({
      marker,
      resolve: () => {
        clearTimeout(timer);
        resolve();
      },
    });
  });
}

async function waitUntil(
  label: string,
  probe: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  console.log(`  timed out waiting for ${label}`);
  return false;
}

async function runParent(): Promise<number> {
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  if (!adminURL) {
    console.log("periodic: NOT RUN — CONFORMANCE_PG_ADMIN_URL is required");
    console.log("periodic: this is not a pass.");
    return 2;
  }
  const dbName = `conformance_periodic_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: adminURL, max: 1 });
  // pg-pool re-emits an idle client's error as the pool's 'error'
  // event, and an unhandled 'error' event kills the process. During
  // teardown the DROP ... WITH (FORCE) below can terminate a pooled
  // connection whose socket has not finished closing (pool.end()
  // resolves before sockets close), so that FATAL is an expected
  // cleanup signal here, not a check failure: log it and continue.
  // The executor's own pool carries the same guard internally.
  const logPoolError = (label: string) => (error: Error) =>
    console.log(`  cleanup: ${label} pool idle-client error: ${error.message}`);
  admin.on("error", logPoolError("admin"));
  const children: Child[] = [];
  let executor: PgPoolExecutor | null = null;
  let pool: pg.Pool | null = null;
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(adminURL);
    url.pathname = "/" + dbName;
    const dbURL = url.toString();
    pool = new pg.Pool({ connectionString: dbURL, max: 2 });
    pool.on("error", logPoolError("probe"));
    await pool.query(
      "CREATE TABLE conformance_periodic_probe (id bigserial PRIMARY KEY, client_id text NOT NULL)",
    );
    executor = new PgPoolExecutor({ connectionString: dbURL, max: 5 });
    await migrateRiverSchema(new AbortController().signal, executor);
    check("river schema migrated by the port's release step", true);

    const counts = async () => {
      const jobs = await pool!.query(
        "SELECT count(*)::int AS n, count(DISTINCT unique_key)::int AS keys, " +
          "count(*) FILTER (WHERE state = 'completed')::int AS completed " +
          "FROM river_job WHERE kind = $1",
        [KIND],
      );
      const probes = await pool!.query(
        "SELECT count(*)::int AS n FROM conformance_periodic_probe",
      );
      return {
        jobs: jobs.rows[0].n as number,
        keys: jobs.rows[0].keys as number,
        completed: jobs.rows[0].completed as number,
        probes: probes.rows[0].n as number,
      };
    };

    children.push(spawnChild(dbURL, "periodic-a"), spawnChild(dbURL, "periodic-b"));
    await Promise.all(children.map((child) => waitFor(child, "READY")));
    // Release both clients at once: the first poll cycle of each
    // ticks the periodic job for the same bucket concurrently.
    for (const child of children) child.proc.stdin!.write("go\n");
    await Promise.all(children.map((child) => waitFor(child, "STARTED")));
    const firstFired = await waitUntil("first bucket execution", async () => {
      const c = await counts();
      return c.probes >= 1 && c.completed >= 1;
    });
    check("first bucket: worker executed", firstFired);
    // Settle: a duplicate insert/execution racing behind would land
    // within a poll cycle or two.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    let c = await counts();
    check("first bucket: exactly one river_job row for two schedulers",
      c.jobs === 1, `rows=${c.jobs} keys=${c.keys}`);
    check("first bucket: exactly one worker execution", c.probes === 1,
      `executions=${c.probes}`);

    for (const child of children) child.proc.stdin!.write("tick\n");
    await Promise.all(children.map((child) => waitFor(child, "TICKED")));
    const secondFired = await waitUntil("second bucket execution", async () => {
      const now = await counts();
      return now.probes >= 2 && now.completed >= 2;
    });
    check("second bucket: worker executed again", secondFired);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    c = await counts();
    check("second bucket: exactly two rows total, distinct unique keys",
      c.jobs === 2 && c.keys === 2, `rows=${c.jobs} keys=${c.keys}`);
    check("second bucket: exactly two worker executions total",
      c.probes === 2, `executions=${c.probes}`);
    check("both periodic jobs completed", c.completed === 2,
      `completed=${c.completed}`);
  } catch (error) {
    check("periodic completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    for (const child of children) {
      try {
        child.proc.stdin!.write("stop\n");
        child.proc.stdin!.end();
      } catch {
        // Already gone.
      }
    }
    // Wait for the children to actually exit before closing pools
    // and dropping the database: a SIGKILLed child whose exit is not
    // awaited can still hold connections when the DROP ... WITH
    // (FORCE) lands.
    await Promise.all(
      children.map(async (child) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), 10_000);
        });
        try {
          if (await Promise.race([child.exited.then(() => false), timedOut])) {
            child.proc.kill("SIGKILL");
            await child.exited;
          }
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    await executor?.close().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    await admin
      .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      .catch((error) => console.log(`  cleanup: drop ${dbName} failed: ${error.message}`));
    await admin.end().catch(() => undefined);
  }
  if (failures.length) {
    console.log(`periodic: FAILED ${failures.length}/${checkCount}: ${failures.join("; ")}`);
    return 1;
  }
  console.log(`periodic: passed (${checkCount} checks)`);
  return 0;
}

const args = parseArgs(process.argv.slice(2));
// Explicit exit is the shared harness convention (every CLI in this
// directory ends with process.exit(await main())): child processes
// and pool timers can hold the event loop open after the verdict is
// decided, and the exit code is the harness contract. Teardown above
// is ordered so nothing depends on this exit to clean up.
process.exit(args.child === "true" ? await runChild(args) : await runParent());
