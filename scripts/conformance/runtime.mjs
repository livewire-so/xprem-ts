// Runtime adapters: boot one entry point under its runtime (or the
// closest local emulator) and run the shared black-box suite
// (suite.mjs) against it.
//
//   node scripts/conformance/runtime.mjs --runtime node    --expect boot
//   node scripts/conformance/runtime.mjs --runtime bun     --expect boot
//   node scripts/conformance/runtime.mjs --runtime workers --expect boot
//   node scripts/conformance/runtime.mjs --runtime vercel  --expect boot
//   node scripts/conformance/runtime.mjs --runtime deno    --expect boot
//
// --expect boot is the unseeded local gate. Since the composition
// root landed (G-22), Node/Bun boot stateless against a throwaway
// local bucket and must reach /ready 200 (suite ready checks only,
// no seeded black-box/flow); the edge entries have no platform
// bindings locally, so they must hold the never-ready boot shape
// (/hc 200, everything else the 503 boot body) instead of crashing
// or serving traffic.
//
// --expect ready (Node/Bun) seeds an owned Postgres database via the
// judge seed tool and runs the ready suite with the frozen black-box
// sequence and the publish flow. It needs:
//   CONFORMANCE_PG_ADMIN_URL  maintenance-database URL (create/drop)
//   CONFORMANCE_SEED_BIN      prebuilt scripts/judge/seed binary
// Edge runtimes have no local seeded mode: their composition roots
// take platform bindings (Hyperdrive, pooler URLs, object-store
// bindings) that only exist once hosted wiring lands, so --expect
// ready there is NOT RUN with the missing pieces named, never a
// silent boot-mode substitution.
//
// Adapter fidelity, stated plainly:
//   node     real entry process (node cmd/api/main.ts)
//   bun      real entry process (bun cmd/api/bun.ts)
//   workers  wrangler dev --local (miniflare/workerd), pinned CLI;
//            the generated wrapper only re-exports cmd/api/workers.ts
//   vercel   handler shim (vercel-shim.mjs) by default; --vercel-mode
//            dev runs the real `vercel dev`, which needs account
//            credentials even locally (verified 2027-01-01), so CI
//            gates on the shim and dev mode is for credentialed runs
//   deno     real Deno.serve entry (deno run cmd/api/supabase-edge.ts);
//            the entry does not read PORT, Deno.serve binds 8000
//
// CLI commands are overridable for offline/CI mirrors:
// CONFORMANCE_WRANGLER_CMD, CONFORMANCE_VERCEL_CMD,
// CONFORMANCE_DENO_CMD (space-separated, no shell quoting).

import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Checker,
  createSeeded,
  dropSeeded,
  execFileP,
  freePort,
  kindGuard,
  makeWorkDir,
  notRun,
  parseArgs,
  removeWorkDir,
  repoRoot,
  selfTestGuard,
  serverEnv,
  spawnManaged,
  startSeededServer,
  waitForStatus,
} from "./lib.mjs";

const WRANGLER_PIN = "wrangler@4.177.0";
const VERCEL_PIN = "vercel@69.12.0";
const DENO_PIN = "deno@2.9.10";

function splitCmd(value, fallback) {
  return value ? value.split(/\s+/).filter(Boolean) : fallback;
}

async function runSuite(base, mode, extra = []) {
  const args = [
    "scripts/conformance/suite.mjs",
    "--base",
    base,
    "--mode",
    mode,
    ...extra,
  ];
  try {
    const { stdout, stderr } = await execFileP("node", args);
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    return 0;
  } catch (error) {
    process.stdout.write(error.stdout ?? "");
    process.stderr.write(error.stderr ?? "");
    return typeof error.code === "number" ? error.code : 1;
  }
}

// Boot one adapter, wait for /hc, run the boot suite, tear down.
// Returns the suite exit code.
async function bootAdapter(runtime, args, workDir) {
  const port = runtime === "deno" ? 8000 : await freePort();
  const base = `http://127.0.0.1:${port}`;
  // Process runtimes get a complete stateless configuration (flat-env
  // app + environment signing keys + throwaway local bucket) so the
  // wired composition root can finish; edge entries deliberately get
  // none, which is what holds them in the boot shape.
  const statelessReady = runtime === "node" || runtime === "bun";
  let env = serverEnv({ PORT: String(port) });
  if (statelessReady) {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const b64 = (pem) => Buffer.from(pem).toString("base64");
    env = serverEnv({
      PORT: String(port),
      LOCAL_BUCKET_BASE_PATH: join(workDir, "bucket"),
      EXPO_APP_ID: "conformance-app",
      EXPO_ACCESS_TOKEN: "conformance-token",
      KEYS_STORAGE_TYPE: "environment",
      PUBLIC_EXPO_KEY_B64: b64(
        publicKey.export({ type: "spki", format: "pem" }),
      ),
      PRIVATE_EXPO_KEY_B64: b64(
        privateKey.export({ type: "pkcs8", format: "pem" }),
      ),
    });
  }
  let command;
  let cwd = repoRoot;
  let rawTarget = false;

  if (runtime === "node") {
    command = ["node", ["cmd/api/main.ts"]];
    rawTarget = true;
  } else if (runtime === "bun") {
    command = ["bun", ["cmd/api/bun.ts"]];
  } else if (runtime === "deno") {
    const deno = splitCmd(process.env.CONFORMANCE_DENO_CMD, [
      "npx",
      "--yes",
      DENO_PIN,
    ]);
    command = [
      deno[0],
      [
        ...deno.slice(1),
        "run",
        "--allow-net",
        "--allow-env",
        "--allow-read",
        "cmd/api/supabase-edge.ts",
      ],
    ];
  } else if (runtime === "workers") {
    const dir = join(workDir, "workers");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "entry.ts"),
      `import handler from ${JSON.stringify(join(repoRoot, "cmd/api/workers.ts"))};\n` +
        "export default handler;\n",
    );
    writeFileSync(
      join(dir, "wrangler.toml"),
      [
        'name = "conformance-workers"',
        'main = "entry.ts"',
        'compatibility_date = "2025-06-01"',
        // The composition root will need node-postgres through
        // Hyperdrive (D-4); nodejs_compat is part of the target
        // deployment shape, so the emulator runs with it from the
        // start rather than proving a shape production will not use.
        'compatibility_flags = ["nodejs_compat"]',
        "",
      ].join("\n"),
    );
    const wrangler = splitCmd(process.env.CONFORMANCE_WRANGLER_CMD, [
      "npx",
      "--yes",
      WRANGLER_PIN,
    ]);
    command = [
      wrangler[0],
      [
        ...wrangler.slice(1),
        "dev",
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--config",
        join(dir, "wrangler.toml"),
      ],
    ];
    cwd = dir;
  } else if (runtime === "vercel" && args["vercel-mode"] === "dev") {
    const dir = join(workDir, "vercel");
    mkdirSync(join(dir, "api"), { recursive: true });
    writeFileSync(
      join(dir, "api/index.ts"),
      `import handler, { config } from ${JSON.stringify(join(repoRoot, "cmd/api/vercel.ts"))};\n` +
        "export { config };\nexport default handler;\n",
    );
    writeFileSync(
      join(dir, "vercel.json"),
      JSON.stringify({
        rewrites: [{ source: "/(.*)", destination: "/api/index" }],
      }),
    );
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "conformance-vercel", private: true, type: "module" }),
    );
    const vercel = splitCmd(process.env.CONFORMANCE_VERCEL_CMD, [
      "npx",
      "--yes",
      VERCEL_PIN,
    ]);
    command = [
      vercel[0],
      [...vercel.slice(1), "dev", "--listen", `127.0.0.1:${port}`, "--yes"],
    ];
    cwd = dir;
  } else if (runtime === "vercel") {
    command = ["node", ["scripts/conformance/vercel-shim.mjs"]];
  } else {
    throw new Error(`unknown runtime: ${runtime}`);
  }

  console.log(`runtime[${runtime}]: ${command[0]} ${command[1].join(" ")}`);
  const managed = spawnManaged(command[0], command[1], {
    cwd,
    env,
    label: `runtime-${runtime}`,
    workDir,
  });
  try {
    const hc = await waitForStatus(managed, base, "/hc", 200, 120_000);
    if (hc !== 200) {
      console.log(
        `runtime[${runtime}]: /hc never answered 200 (last ${hc}); log tail:\n${managed.logTail()}`,
      );
      return 1;
    }
    if (statelessReady) {
      const ready = await waitForStatus(managed, base, "/ready", 200, 120_000);
      if (ready !== 200) {
        console.log(
          `runtime[${runtime}]: /ready never answered 200 (last ${ready}); log tail:\n${managed.logTail()}`,
        );
        return 1;
      }
      return await runSuite(base, "ready");
    }
    return await runSuite(base, "boot", rawTarget ? ["--raw-target"] : []);
  } finally {
    await managed.stop();
  }
}

// Seeded ready mode for the process runtimes. The server is judged
// only through the suite; if it never leaves the boot state the
// harness records that as the failure it is (composition root not
// wired / not completing), with the server log tail attached.
async function readyAdapter(runtime, workDir) {
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  // Harness self-validation only (judge Go-vs-Go precedent): boot
  // the Go oracle instead of the TS entry to prove the seeded suite
  // before the composition root exists. CI never sets this.
  const kind = process.env.CONFORMANCE_READY_KIND ?? runtime;
  const badKind = kindGuard(
    `runtime[${runtime}] ready`,
    "CONFORMANCE_READY_KIND",
    kind,
    ["node", "bun", "go"],
  );
  if (badKind !== null) return badKind;
  if (kind === "go") {
    const refused = selfTestGuard(
      `runtime[${runtime}] ready`,
      "CONFORMANCE_READY_KIND=go",
    );
    if (refused !== null) return refused;
    console.log(`runtime[${runtime}] ready: SELF-TEST MODE — Go oracle substituted; not TS evidence`);
  }
  if (!adminURL || !seedBin || (kind === "go" && !process.env.CONFORMANCE_GO_BIN)) {
    return notRun(
      `runtime[${runtime}] ready`,
      "CONFORMANCE_PG_ADMIN_URL and CONFORMANCE_SEED_BIN are required for seeded mode",
    );
  }
  const seeded = await createSeeded({
    seedBin,
    adminURL,
    workDir,
    label: `runtime-${runtime}`,
  });
  let server = null;
  try {
    server = await startSeededServer({
      kind,
      goBin: process.env.CONFORMANCE_GO_BIN,
      seeded,
      workDir,
      label: `runtime-${runtime}-ready`,
    });
    const checker = new Checker(`runtime[${runtime}] ready boot`);
    checker.check("/hc answered 200", server.hcStatus === 200,
      `got ${server.hcStatus}`);
    checker.check("/ready reached 200 (composition root completed)",
      server.readyStatus === 200,
      server.readyStatus === 200
        ? ""
        : `last /ready status ${server.readyStatus}; server log tail:\n${server.logTail()}`);
    if (checker.failures.length) return checker.finish();
    return await runSuite(server.base, "ready", ["--blackbox", "--flow"]);
  } finally {
    await server?.stop();
    await dropSeeded({ seedBin, adminURL }, seeded);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runtime = args.runtime;
  const expect = args.expect ?? "boot";
  if (!["node", "bun", "workers", "vercel", "deno"].includes(runtime)) {
    return notRun("runtime", "--runtime must be node|bun|workers|vercel|deno");
  }
  if (expect !== "boot" && expect !== "ready") {
    return notRun("runtime", `--expect must be boot or ready, got ${expect}`);
  }
  const workDir = makeWorkDir(`runtime-${runtime}`);
  try {
    if (expect === "boot") return await bootAdapter(runtime, args, workDir);
    if (runtime === "node" || runtime === "bun") {
      return await readyAdapter(runtime, workDir);
    }
    return notRun(
      `runtime[${runtime}] ready`,
      "edge ready mode needs hosted platform bindings (database/object-store) " +
        "from the composition-root wiring; boot mode is the local gate until then",
    );
  } catch (error) {
    console.log(`runtime[${runtime}]: FAILED — ${error instanceof Error ? error.message : error}`);
    return 1;
  } finally {
    removeWorkDir(workDir);
  }
}

process.exit(await main());
