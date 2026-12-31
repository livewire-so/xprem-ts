// Runtime-neutral black-box conformance suite.
//
// One suite, every runtime: the runtime adapters (runtime.mjs) boot
// an entry point under Node, Bun, the Workers emulator, Vercel, or
// Deno and point this suite at its base URL. The suite itself only
// speaks HTTP, so a failure is attributable to the runtime/entry,
// never to a per-runtime test fork.
//
// Modes:
//   --mode boot    The entry is up but its composition root has not
//                  completed (or is deliberately unwired): /hc 200
//                  with an empty body, everything else the Go boot
//                  shape 503 + Retry-After: 15. This is the state
//                  every entry point must reproduce before readiness
//                  (PORTING.md section 14), and the only state an
//                  unwired entry may claim.
//   --mode ready   A seeded server (judge seed contract) that has
//                  completed initialization: probes, then optionally
//                  the frozen judge black-box sequence against
//                  itself (--blackbox: absolute protocol/invariant
//                  assertions on this one target; the differential
//                  half degenerates to self-comparison and is not
//                  evidence of Go equivalence -- that is live.mjs /
//                  mixed.mjs) and the stateful publish -> manifest
//                  -> rollback -> republish flow (--flow).
//
// --raw-target additionally asserts the ServeMux clean-path redirect
// ("/./hc" -> 301 "/hc"), which only runtimes exposing the raw
// request target can reproduce (Node today; see cmd/api/boot.ts).
// Edge adapters omit it: their platform-normalized path is a
// recorded divergence, not a suite failure.
//
// Usage:
//   node scripts/conformance/suite.mjs --base http://127.0.0.1:3000 --mode boot
//   node scripts/conformance/suite.mjs --base http://127.0.0.1:3000 --mode ready --blackbox --flow
//
// Exit codes: 0 pass, 1 failures, 2 NOT RUN.

import { loadCases, runBlackbox } from "../judge/blackbox.mjs";
import {
  Checker,
  fetchBounded,
  fetchManifest,
  fixtureKeyRegistry,
  notRun,
  parseArgs,
  publishUpdate,
  republish,
  rollback,
} from "./lib.mjs";

const BOOT_BODY = "storage migration in progress, updates are on hold\n";

async function probe(base, path, options = {}) {
  const response = await fetchBounded(base + path, options);
  const body = await response.text();
  return { status: response.status, headers: response.headers, body };
}

async function bootChecks(checker, base, { rawTarget }) {
  const hc = await probe(base, "/hc");
  checker.check("boot: GET /hc -> 200 empty body", hc.status === 200 && hc.body === "",
    `got ${hc.status} ${JSON.stringify(hc.body.slice(0, 60))}`);

  const ready = await probe(base, "/ready");
  checker.check(
    "boot: GET /ready -> 503 boot shape (Retry-After: 15)",
    ready.status === 503 &&
      ready.headers.get("retry-after") === "15" &&
      ready.body === BOOT_BODY,
    `got ${ready.status} retry-after=${ready.headers.get("retry-after")} body=${JSON.stringify(ready.body.slice(0, 60))}`,
  );

  const manifest = await probe(base, "/manifest");
  checker.check(
    "boot: GET /manifest -> 503 boot shape (no traffic before readiness)",
    manifest.status === 503 && manifest.body === BOOT_BODY,
    `got ${manifest.status}`,
  );

  const unknown = await probe(base, "/conformance-no-such-route");
  checker.check("boot: unknown route -> 503 boot shape", unknown.status === 503,
    `got ${unknown.status}`);

  const post = await probe(base, "/hc", { method: "POST" });
  checker.check("boot: POST /hc -> 200 (probe is method-agnostic, as Go)",
    post.status === 200, `got ${post.status}`);

  if (rawTarget) {
    // fetch/URL would normalize "/./hc" away client-side; the raw
    // target only reaches the server through node:http.
    const { request } = await import("node:http");
    const url = new URL(base);
    const raw = await new Promise((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: "/./hc?x=1", method: "GET" },
        (res) => {
          res.resume();
          res.on("end", () =>
            resolve({ status: res.statusCode, location: res.headers.location }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    checker.check(
      "boot: unclean path /./hc?x=1 -> 301 /hc?x=1 (ServeMux cleanPath)",
      raw.status === 301 && raw.location === "/hc?x=1",
      `got ${raw.status} location=${raw.location}`,
    );
  }
}

async function readyChecks(checker, base) {
  const hc = await probe(base, "/hc");
  checker.check("ready: GET /hc -> 200 empty body", hc.status === 200 && hc.body === "",
    `got ${hc.status}`);
  const ready = await probe(base, "/ready");
  checker.check("ready: GET /ready -> 200", ready.status === 200, `got ${ready.status}`);
  const unknown = await probe(base, "/conformance-no-such-route");
  checker.check("ready: unknown route -> 404 (real router, not boot catch-all)",
    unknown.status === 404, `got ${unknown.status}`);
}

async function blackboxChecks(checker, base) {
  const cases = loadCases();
  const outcome = await runBlackbox({
    aUrl: base,
    bUrl: base,
    cases,
    keyRegistry: fixtureKeyRegistry(),
  });
  if (outcome.status === "not-run") {
    checker.check("blackbox: frozen judge sequence executed", false,
      `NOT RUN: ${outcome.reason}`);
    return;
  }
  for (const result of outcome.results) {
    if (result.status !== "pass") {
      checker.check(`blackbox: ${result.id}`, false,
        result.diffs.map((d) => `[${d.category}] ${d.message}`).join("; ") ||
          result.error ||
          result.status);
    }
  }
  checker.check(
    `blackbox: frozen judge sequence ${outcome.summary.pass}/${outcome.summary.total} pass (absolute protocol/invariant assertions; self-differential)`,
    outcome.status === "pass",
    `diffs differential=${outcome.summary.diffCounts.differential} protocol=${outcome.summary.diffCounts.protocol} invariant=${outcome.summary.diffCounts.invariant}`,
  );
}

// Stateful flow on a seeded server: publish a fresh update, see it
// served, roll back to the embedded bundle, republish the update,
// see it served again under a new identity with the same launch
// asset. Each step is asserted on the manifest wire shape, not on
// status codes alone.
async function flowChecks(checker, base) {
  const before = await fetchManifest(base);
  checker.check("flow: seeded manifest served before publish",
    before.status === 200 && before.partName === "manifest" &&
      typeof before.json?.id === "string",
    `status ${before.status} part ${before.partName} id ${before.json?.id}`);

  const published = await publishUpdate(base, { label: "suite-flow" });
  checker.check("flow: publish returns a fresh update UUID",
    typeof published.updateUUID === "string" &&
      published.updateUUID !== before.json?.id,
    `updateId ${published.updateId} uuid ${published.updateUUID}`);

  const served = await fetchManifest(base);
  checker.check("flow: manifest serves exactly the published update",
    served.status === 200 && served.partName === "manifest" &&
      served.json?.id === published.updateUUID &&
      served.json?.launchAsset?.hash === published.launchHash &&
      served.json?.launchAsset?.key === published.launchKey,
    `id ${served.json?.id} launchHash ${served.json?.launchAsset?.hash}`);

  const rolled = await rollback(base);
  checker.check("flow: rollback -> 200", rolled.status === 200,
    `got ${rolled.status} ${rolled.body.slice(0, 120)}`);
  const directive = await fetchManifest(base, { currentUpdateId: published.updateUUID });
  checker.check("flow: manifest after rollback is the rollBackToEmbedded directive",
    directive.status === 200 && directive.partName === "directive" &&
      directive.json?.type === "rollBackToEmbedded",
    `status ${directive.status} part ${directive.partName} type ${directive.json?.type}`);

  const republished = await republish(base, published.updateId);
  checker.check("flow: republish -> 200", republished.status === 200,
    `got ${republished.status} ${republished.body.slice(0, 120)}`);
  const restored = await fetchManifest(base);
  checker.check(
    "flow: manifest after republish serves the same launch asset under a new identity",
    restored.status === 200 && restored.partName === "manifest" &&
      restored.json?.launchAsset?.hash === published.launchHash &&
      typeof restored.json?.id === "string" &&
      restored.json.id !== published.updateUUID,
    `id ${restored.json?.id} launchHash ${restored.json?.launchAsset?.hash}`,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = (args.base ?? process.env.CONFORMANCE_BASE_URL ?? "").replace(/\/$/, "");
  const mode = args.mode ?? "boot";
  if (!base) return notRun("suite", "--base <url> is required");
  if (mode !== "boot" && mode !== "ready") {
    return notRun("suite", `--mode must be boot or ready, got ${mode}`);
  }
  const checker = new Checker(`suite[${mode}] ${base}`);
  try {
    if (mode === "boot") {
      await bootChecks(checker, base, { rawTarget: args["raw-target"] === "true" });
    } else {
      await readyChecks(checker, base);
      if (args.blackbox === "true") await blackboxChecks(checker, base);
      if (args.flow === "true") await flowChecks(checker, base);
    }
  } catch (error) {
    checker.check("suite completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  }
  return checker.finish();
}

process.exit(await main());
