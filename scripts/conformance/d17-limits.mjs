// D-17 community-mode dashboard limits, differential fixture
// (stage6-hosting.md section 7; stage6.md gates 15/16 audit).
//
// The section-7 contract: permission-gated dashboard routes refuse
// every dashboard principal (admins included) because the community
// build cannot judge ee role grants; ee surfaces answer 501; CLI /
// API-key flows keep working under the F-1 policy; AnyViewer reads
// work only in stateless mode (single-tenant assertion), while DB
// mode refuses app-scoped dashboard views fail-closed.
//
// Differential caveat, stated plainly: the Go oracle binary is the
// full upstream build (ee included -- roles/audit/api-key-access
// answer 200 there), and the MIT config surface has no community
// toggle, so "matches Go community mode" cannot be evidenced
// against this oracle. This fixture therefore asserts the section-7
// contract on the TS server and prints the Go oracle's answers as a
// divergence table (recorded, not asserted equal). A Go community
// build would be needed to close the differential half.
//
// Each server gets its own seeded database so Go-side mutations
// (branch create, key create, ...) cannot contaminate TS assertions.
//
// Requires CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN,
// CONFORMANCE_GO_BIN (prebuilt oracle; never built here).

import { generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  API_KEYS,
  APP_ID,
  BRANCH,
  CHANNEL,
  Checker,
  RUNTIME,
  createSeeded,
  dropSeeded,
  fetchBounded,
  fetchManifest,
  freePort,
  makeWorkDir,
  notRun,
  parseArgs,
  publishUpdate,
  removeWorkDir,
  republish,
  rollback,
  serverEnv,
  spawnManaged,
  startSeededServer,
  waitForStatus,
} from "./lib.mjs";

const ADMIN = { email: "judge-admin@example.com", password: "Judge-admin-password-1!" };

async function login(base) {
  const response = await fetchBounded(base + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(ADMIN),
  });
  const body = await response.text();
  let token = null;
  try {
    token = JSON.parse(body).token ?? null;
  } catch {
    token = null;
  }
  return { status: response.status, token, body };
}

async function call(base, token, method, path, body) {
  const response = await fetchBounded(base + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.slice(0, 160) };
}

// Section-7 rows: [label, method, path, body, expected TS status in
// DB mode]. App-scoped rows refuse at the visibility seam (403)
// before any permission check; account ee surfaces answer 501.
function appRows() {
  const app = `/api/apps/${APP_ID}`;
  return [
    ["read branches (AnyViewer, DB mode)", "GET", `${app}/branches`, undefined, 403],
    ["create branch", "POST", `${app}/branches`, { branchName: "d17-branch" }, 403],
    ["delete branch", "DELETE", `${app}/branches/${BRANCH}`, undefined, 403],
    ["branch protection toggle", "PUT", `${app}/branches/${BRANCH}/protection`, { protected: true }, 403],
    ["read channels (AnyViewer, DB mode)", "GET", `${app}/channels`, undefined, 403],
    ["create channel", "POST", `${app}/channels`, { channelName: "d17-channel", branchName: BRANCH }, 403],
    ["delete channel", "DELETE", `${app}/channels/${CHANNEL}`, undefined, 403],
    ["branch surfing edit", "PUT", `${app}/channels/${CHANNEL}/branch-surfing`, { enabled: true }, 403],
    ["channel->branch mapping edit", "POST", `${app}/branch/1/updateChannelBranchMapping`, { channelName: CHANNEL }, 403],
    ["start channel rollout", "POST", `${app}/channels/${CHANNEL}/rollout`, {}, 403],
    ["adjust channel rollout", "PATCH", `${app}/channels/${CHANNEL}/rollout`, {}, 403],
    ["end channel rollout", "POST", `${app}/channels/${CHANNEL}/rollout/end`, {}, 403],
    ["set update rollout percentage", "PUT", `${app}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/rollout`, { percentage: 50 }, 403],
    ["dashboard rollback", "POST", `${app}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/rollback`, {}, 403],
    ["dashboard republish", "POST", `${app}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/republish`, {}, 403],
    ["read api keys (AnyViewer, DB mode)", "GET", `${app}/apiKeys`, undefined, 403],
    ["create api key", "POST", `${app}/apiKeys`, { name: "d17" }, 403],
    ["revoke api key", "DELETE", `${app}/apiKeys/1/revoke`, undefined, 403],
    ["read api-key access rules", "GET", `${app}/apiKeys/access`, undefined, 403],
    ["write api-key access rules", "PUT", `${app}/apiKeys/1/access`, {}, 403],
    ["delete app", "DELETE", app, undefined, 403],
    ["rename app", "PATCH", `${app}/name`, { name: "d17" }, 403],
    ["change git url", "PATCH", `${app}/git-url`, { gitUrl: "https://example.com/x.git" }, 403],
    ["download certificate", "GET", `${app}/certificate`, undefined, 403],
    ["list signing keys (AnyViewer, DB mode)", "GET", `${app}/signing-keys`, undefined, 403],
    ["add signing key (admin-only)", "POST", `${app}/signing-keys`, {}, 403],
    ["retire signing key (admin-only)", "DELETE", `${app}/signing-keys/main`, undefined, 403],
    ["identity devices", "GET", `${app}/identity/devices`, undefined, 403],
    ["observe overview", "GET", `${app}/observe/overview`, undefined, 403],
  ];
}

function accountRows() {
  return [
    ["roles list", "GET", "/api/roles", undefined, 501],
    ["create role", "POST", "/api/roles", { name: "d17" }, 501],
    ["my permissions", "GET", "/api/me/permissions", undefined, 501],
    ["audit events", "GET", "/api/audit/events", undefined, 501],
    ["license read", "GET", "/api/license", undefined, 501],
    ["sso config read", "GET", "/api/sso", undefined, 501],
    // App listing fails closed (500) rather than serving an
    // unfiltered list when no visibility filter is injected
    // (wire.ts visibleApps note; deliberate divergence from Go).
    ["app listing (fail-closed)", "GET", "/api/apps", undefined, 500],
  ];
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  const goBin = process.env.CONFORMANCE_GO_BIN;
  if (!adminURL || !seedBin || !goBin) {
    return notRun(
      "d17-limits",
      "CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN and CONFORMANCE_GO_BIN are required",
    );
  }
  const workDir = makeWorkDir("d17");
  const checker = new Checker("d17 community limits (TS contract + Go divergence table)");
  let seededTs = null;
  let seededGo = null;
  let ts = null;
  let go = null;
  let stateless = null;
  try {
    seededTs = await createSeeded({ seedBin, adminURL, workDir, label: "d17ts" });
    seededGo = await createSeeded({ seedBin, adminURL, workDir, label: "d17go" });
    const extraEnv = { USE_DASHBOARD: "true" };
    ts = await startSeededServer({ kind: "node", goBin, seeded: seededTs, workDir, label: "d17-ts", extraEnv });
    go = await startSeededServer({ kind: "go", goBin, seeded: seededGo, workDir, label: "d17-go", extraEnv });
    checker.check("both servers ready", ts.readyStatus === 200 && go.readyStatus === 200,
      `ts ${ts.readyStatus} go ${go.readyStatus}`);

    const tsLogin = await login(ts.base);
    const goLogin = await login(go.base);
    checker.check("dashboard admin login works on TS", tsLogin.status === 200 && Boolean(tsLogin.token),
      `status ${tsLogin.status}`);
    console.log(`  INFO go oracle login status: ${goLogin.status}`);

    const unauth = await call(ts.base, null, "GET", `/api/apps/${APP_ID}/branches`);
    checker.check("unauthenticated dashboard read refused (401)", unauth.status === 401,
      `got ${unauth.status}`);

    console.log("  INFO divergence table: label | TS (asserted) | Go oracle (ee-full, recorded)");
    for (const [label, method, path, body, expected] of [...appRows(), ...accountRows()]) {
      const tsResult = await call(ts.base, tsLogin.token, method, path, body);
      const goResult = await call(go.base, goLogin.token, method, path, body);
      console.log(`  INFO   ${label}: TS ${tsResult.status} | Go ${goResult.status}`);
      checker.check(`D-17 TS refuses: ${label} -> ${expected}`,
        tsResult.status === expected,
        `got ${tsResult.status} ${tsResult.body}`);
    }

    // CLI / API-key flows keep working on TS under the F-1 policy.
    const published = await publishUpdate(ts.base, { label: "d17-cli-publish" });
    const manifest = await fetchManifest(ts.base);
    checker.check("CLI publish still works in community mode",
      manifest.json?.id === published.updateUUID, `manifest id ${manifest.json?.id}`);
    const rolled = await rollback(ts.base);
    checker.check("CLI rollback still works in community mode", rolled.status === 200,
      `got ${rolled.status}`);
    const republished = await republish(ts.base, published.updateId);
    checker.check("CLI republish still works in community mode", republished.status === 200,
      `got ${republished.status}`);
    const wrongKey = await rollback(ts.base, { apiKey: API_KEYS.wrong });
    checker.check("wrong API key refused in community mode",
      wrongKey.status >= 400 && wrongKey.status < 500, `got ${wrongKey.status}`);

    // Stateless mode: AnyViewer reads vouched for the configured app,
    // permission-gated actions still refused.
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const bucketDir = join(workDir, "stateless-bucket");
    mkdirSync(bucketDir, { recursive: true });
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    stateless = spawnManaged("node", ["cmd/api/main.ts"], {
      env: serverEnv({
        PORT: String(port),
        BASE_URL: base,
        USE_DASHBOARD: "true",
        LOCAL_BUCKET_BASE_PATH: bucketDir,
        EXPO_APP_ID: "d17-stateless-app",
        EXPO_ACCESS_TOKEN: API_KEYS.valid,
        KEYS_STORAGE_TYPE: "environment",
        PUBLIC_EXPO_KEY_B64: Buffer.from(publicKey.export({ type: "spki", format: "pem" })).toString("base64"),
        PRIVATE_EXPO_KEY_B64: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
      }),
      label: "d17-stateless",
      workDir,
    });
    const ready = await waitForStatus(stateless, base, "/ready", 200, 60_000);
    checker.check("stateless TS server ready", ready === 200,
      ready === 200 ? "" : `last /ready ${ready}; log tail:\n${stateless.logTail()}`);
    if (ready === 200) {
      const slLogin = await login(base);
      console.log(`  INFO stateless dashboard login status: ${slLogin.status} ${slLogin.body.slice(0, 120)}`);
      if (slLogin.token) {
        // Short timeout on purpose: stateless app reads resolve the
        // app name through the Expo provider, and an unreachable or
        // slow provider must not hang the harness for the full
        // fetchBounded minute. A timeout here is recorded as the
        // measured behaviour, not hidden.
        const callShort = async (method, path, body) => {
          try {
            const response = await fetch(base + path, {
              method,
              headers: { authorization: `Bearer ${slLogin.token}`, "content-type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
              signal: AbortSignal.timeout(12_000),
            });
            return { status: response.status, body: (await response.text()).slice(0, 160) };
          } catch (error) {
            return { status: "timeout", body: String(error.message ?? error) };
          }
        };
        const branches = await callShort("GET", "/api/apps/d17-stateless-app/branches");
        console.log(`  INFO stateless AnyViewer branches: ${branches.status} ${branches.body}`);
        checker.check("stateless AnyViewer read answers (vouched, not 403, not hung)",
          typeof branches.status === "number" && branches.status !== 403,
          `got ${branches.status} ${branches.body}`);
        const create = await callShort("POST", "/api/apps/d17-stateless-app/branches",
          { branchName: "d17-branch" });
        console.log(`  INFO stateless permission-gated create branch: ${create.status} ${create.body}`);
        checker.check("stateless permission-gated action refused with an answer",
          typeof create.status === "number" && create.status >= 400,
          `got ${create.status} ${create.body}`);
      } else {
        checker.check("stateless dashboard login issues a token", false,
          `status ${slLogin.status} ${slLogin.body.slice(0, 160)}`);
      }
    }
  } catch (error) {
    checker.check("d17-limits completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await stateless?.stop();
    await ts?.stop();
    await go?.stop();
    if (seededTs) await dropSeeded({ seedBin, adminURL }, seededTs);
    if (seededGo) await dropSeeded({ seedBin, adminURL }, seededGo);
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
