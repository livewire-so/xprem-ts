// Dashboard real-UI E2E harness (stage 10, shard A).
//
// Drives the built dashboard (embedded into the TS server at build
// time from apps/dashboard/dist and served by the server itself
// under /dashboard) in a real Chromium via Playwright,
// against two server shapes booted by this harness:
//
//   1. Stateless (flat-env) mode with a local bucket seeded from the
//      repo's own test/test-updates fixture. This is the community
//      read path: the single-tenant visibility assertion vouches for
//      the configured app, so login, the app selector, branch detail,
//      runtime versions, the update list, and app info render real
//      seeded data. Permission-gated actions (rollouts included) and
//      ee surfaces must refuse / explain, never silently work.
//   2. DB (control-plane) mode on an owned, judge-seeded Postgres
//      database (scripts/conformance/lib.mjs createSeeded, the same
//      lifecycle the conformance harnesses use). Community DB mode
//      injects no app-visibility seam, so the dashboard must fail
//      closed: login succeeds, then the settings surface refuses and
//      app-scoped reads / rollout mutations answer 403. Asserting
//      that surface is deliberate (stage6-hosting.md section 7,
//      D-17): if a visibility seam ever lands, this harness is the
//      place that must be updated to assert the new behaviour.
//
// Known external dependency, recorded not hidden: in stateless mode
// the branches/channels LIST endpoints resolve channel mapping
// through the Expo GraphQL API with the configured access token.
// The harness token is a fixture, so those lists answer 500 and the
// tables show their error state; branch detail / runtime / update
// reads are bucket-local and are asserted with real data. The list
// pages are asserted for shell rendering only.
//
// Exit-code contract matches scripts/conformance/lib.mjs:
//   0  every executed check passed
//   1  at least one check failed
//   2  NOT RUN (dashboard build, Playwright, or seeded-DB config
//      missing; never a pass)
//
// Required for the full run:
//   CONFORMANCE_PG_ADMIN_URL  maintenance-database URL (create/drop)
//   CONFORMANCE_SEED_BIN      prebuilt scripts/judge/seed binary
// --stateless-only skips the DB half explicitly (local quick run);
// it prints the DB half as NOT RUN and is not full evidence.
// Browser: UI_E2E_CHROMIUM_PATH overrides; otherwise Playwright's
// bundled Chromium when installed, else a system Chrome/Chromium.
// Failure screenshots land in UI_E2E_ARTIFACT_DIR or ./artifacts.

import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_ID,
  BRANCH,
  Checker,
  RUNTIME,
  SERVER_ENV,
  createSeeded,
  dropSeeded,
  freePort,
  makeWorkDir,
  notRun,
  removeWorkDir,
  repoRoot,
  serverEnv,
  spawnManaged,
  startSeededServer,
  waitForStatus,
} from "../../scripts/conformance/lib.mjs";

const LABEL = "dashboard-ui-e2e";
const here = dirname(fileURLToPath(import.meta.url));
const artifactDir = process.env.UI_E2E_ARTIFACT_DIR || join(here, "artifacts");

// Stateless fixture identity: the app id is the fixture directory
// name under test/test-updates, branch-1 / runtime 1 carry one
// checked update (see that fixture's update-metadata.json).
const STATELESS_APP_ID = "test-app-id";
const STATELESS_BRANCH = "branch-1";
const STATELESS_RUNTIME = "1";
const STATELESS_UPDATE_ID = "1674170951";
const STATELESS_UPDATE_UUID = "04b793a0-b6ab-fd4f-308c-b91d812adec2";

const ADMIN = { email: SERVER_ENV.ADMIN_EMAIL, password: SERVER_ENV.ADMIN_PASSWORD };

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    return null;
  }
}

function resolveChromiumPath(chromium) {
  const override = process.env.UI_E2E_CHROMIUM_PATH;
  if (override) return override;
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return undefined; // Playwright default.
  } catch {
    // No bundled browser registered; fall through to system Chrome.
  }
  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

// Poll for visible body text instead of fixed sleeps: react-query
// retries and the stateless Expo lookup make fixed waits flaky.
async function waitForText(page, needle, timeoutMs = 30_000) {
  try {
    await page.waitForFunction(
      (text) => document.body?.innerText?.includes(text),
      needle,
      { timeout: timeoutMs },
    );
    return true;
  } catch {
    return false;
  }
}

async function bodyText(page) {
  return page.locator("body").innerText().catch(() => "");
}

async function screenshot(page, name) {
  try {
    mkdirSync(artifactDir, { recursive: true });
    await page.screenshot({ path: join(artifactDir, `${name}.png`), fullPage: true });
  } catch {
    // Diagnostics only; never mask the real failure.
  }
}

// One browser-session API call with the dashboard's own token, for
// the surfaces the community UI deliberately does not expose
// (rollout mutations, ee account routes). Still through the real
// logged-in browser context, not a side channel.
async function sessionApi(page, calls) {
  return page.evaluate(async (list) => {
    const token = localStorage.getItem("token");
    const out = {};
    for (const [name, method, path, body] of list) {
      const response = await fetch(path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      out[name] = { status: response.status, body: (await response.text()).slice(0, 200) };
    }
    return out;
  }, calls);
}

async function loginThroughUi(checker, page, base, label) {
  await page.goto(base + "/dashboard/");
  const formReady = await waitForText(page, "Sign in to manage your over-the-air updates");
  checker.check(`${label}: unauthenticated root lands on the login form`,
    formReady && page.url().endsWith("/dashboard/login"), page.url());
  await page.fill("#login-email", ADMIN.email);
  await page.fill("#login-password", "wrong-password");
  await page.click('button[type="submit"]');
  const rejected = await waitForText(page, "Invalid email or password");
  checker.check(`${label}: wrong password is rejected in the UI`,
    rejected && page.url().endsWith("/dashboard/login"), page.url());
  await page.fill("#login-password", ADMIN.password);
  await page.click('button[type="submit"]');
}

async function runStateless(checker, browser, workDir) {
  const bucketDir = join(workDir, "stateless-bucket");
  mkdirSync(bucketDir, { recursive: true });
  // V1 bucket layout: branch directories at the bucket root; the
  // server's bucket migration scopes them under the app id at boot.
  cpSync(join(repoRoot, "test/test-updates", STATELESS_APP_ID), bucketDir, {
    recursive: true,
  });
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const b64 = (pem) => Buffer.from(pem).toString("base64");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawnManaged("node", ["cmd/api/main.ts"], {
    env: serverEnv({
      PORT: String(port),
      BASE_URL: base,
      USE_DASHBOARD: "true",
      LOCAL_BUCKET_BASE_PATH: bucketDir,
      EXPO_APP_ID: STATELESS_APP_ID,
      EXPO_ACCESS_TOKEN: "ui-e2e-fixture-token",
      KEYS_STORAGE_TYPE: "environment",
      PUBLIC_EXPO_KEY_B64: b64(publicKey.export({ type: "spki", format: "pem" })),
      PRIVATE_EXPO_KEY_B64: b64(privateKey.export({ type: "pkcs8", format: "pem" })),
    }),
    label: "ui-e2e-stateless",
    workDir,
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));
  try {
    const ready = await waitForStatus(server, base, "/ready", 200, 60_000);
    checker.check("stateless: server ready", ready === 200,
      ready === 200 ? "" : `last /ready ${ready}; log tail:\n${server.logTail()}`);
    if (ready !== 200) return;

    await loginThroughUi(checker, page, base, "stateless");
    // The branches heading renders before the app list resolves;
    // wait for the selector value so the sidebar asserts below do
    // not race the settings/apps fetch.
    const landed = await waitForText(page, STATELESS_APP_ID);
    checker.check("stateless: login lands on the branches view",
      landed && page.url().endsWith("/dashboard/branches"), page.url());

    const sidebar = await bodyText(page);
    checker.check("stateless: app selector shows the configured app",
      sidebar.includes(STATELESS_APP_ID));
    checker.check("stateless: community nav shows Channels/Branches/App info",
      ["Channels", "Branches", "App info"].every((text) => sidebar.includes(text)));
    // Sidebar cleanup (stage 9) plus control-plane-only entries:
    // none of these may appear in the stateless community nav.
    const hiddenNav = ["Observe", "Roles", "SSO", "Audit log", "License", "Users", "API tokens", "Updates"];
    checker.check("stateless: ee/control-plane nav entries are hidden",
      hiddenNav.every((text) => !sidebar.includes(text)),
      hiddenNav.filter((text) => sidebar.includes(text)).join(", "));

    // Branch detail is bucket-local: runtime versions render real
    // seeded data even though the branches LIST needs Expo mapping.
    await page.goto(`${base}/dashboard/branches/${STATELESS_BRANCH}`);
    const branchReady = await waitForText(page, "Runtime versions");
    const branchText = await bodyText(page);
    checker.check("stateless: branch detail shows the seeded branch and runtime",
      branchReady && branchText.includes(STATELESS_BRANCH) &&
        branchText.includes("Channel-branch mapping"));

    await page.goto(
      `${base}/dashboard/branches/${STATELESS_BRANCH}/runtime-versions/${STATELESS_RUNTIME}`,
    );
    const updateReady = await waitForText(page, STATELESS_UPDATE_UUID);
    const updateText = await bodyText(page);
    checker.check("stateless: update list shows the seeded update",
      updateReady && updateText.includes(STATELESS_UPDATE_ID) &&
        updateText.includes("No message"));

    await page.goto(base + "/dashboard/app-info");
    const appInfoReady = await waitForText(page, "Signing keys");
    const appInfoText = await bodyText(page);
    checker.check("stateless: app info shows the app id and key storage",
      appInfoReady && appInfoText.includes(`App ID:`) &&
        appInfoText.includes(STATELESS_APP_ID) && appInfoText.includes("Environment"));

    // Channels shell renders; its rows resolve through Expo GraphQL
    // with a fixture token, so row content is not asserted (see the
    // header note). Rollout controls are control-plane only and
    // must not appear here.
    await page.goto(base + "/dashboard/channels");
    const channelsReady = await waitForText(page, "Linked branch");
    const channelsText = await bodyText(page);
    checker.check("stateless: channels page shell renders without rollout controls",
      channelsReady && !channelsText.includes("Start rollout") &&
        !channelsText.includes("Manage rollout") &&
        !channelsText.includes("Progressive rollout"));

    await page.goto(base + "/dashboard/updates");
    await page.waitForFunction(() => location.pathname.endsWith("/branches"), null,
      { timeout: 30_000 }).catch(() => undefined);
    checker.check("stateless: update feed (control-plane only) redirects to branches",
      page.url().endsWith("/dashboard/branches"), page.url());

    await page.goto(base + "/dashboard/observe");
    await page.waitForFunction(() => location.pathname.endsWith("/branches"), null,
      { timeout: 30_000 }).catch(() => undefined);
    checker.check("stateless: observe (ee) redirects to branches",
      page.url().endsWith("/dashboard/branches"), page.url());

    await page.goto(base + "/dashboard/license");
    checker.check("stateless: license route explains community limits",
      await waitForText(page, "License is not available in the community edition."));
    await page.goto(base + "/dashboard/roles");
    checker.check("stateless: roles route explains community limits",
      await waitForText(page, "Roles is not available in the community edition."));

    // Rollout mutation is the permission-gated surface the UI does
    // not expose in community mode; the server must refuse it for
    // the logged-in admin session too (fail-closed, D-17).
    const api = await sessionApi(page, [
      ["channelRolloutStart", "POST",
        `/api/apps/${STATELESS_APP_ID}/channels/production/rollout`, {}],
      ["updateRolloutSet", "PUT",
        `/api/apps/${STATELESS_APP_ID}/branch/${STATELESS_BRANCH}/runtimeVersion/${STATELESS_RUNTIME}/rollout`,
        { percentage: 50 }],
      ["updateRolloutGet", "GET",
        `/api/apps/${STATELESS_APP_ID}/branch/${STATELESS_BRANCH}/runtimeVersion/${STATELESS_RUNTIME}/rollout`,
        undefined],
      ["license", "GET", "/api/license", undefined],
    ]);
    checker.check("stateless: channel rollout start refused (403)",
      api.channelRolloutStart.status === 403, JSON.stringify(api.channelRolloutStart));
    checker.check("stateless: update rollout percentage refused (403)",
      api.updateRolloutSet.status === 403, JSON.stringify(api.updateRolloutSet));
    checker.check("stateless: update rollout read names the control-plane requirement (400)",
      api.updateRolloutGet.status === 400 &&
        api.updateRolloutGet.body.includes("Progressive rollouts require the database control plane"),
      JSON.stringify(api.updateRolloutGet));
    checker.check("stateless: license API is not-supported (501)",
      api.license.status === 501, JSON.stringify(api.license));

    await page.goto(base + "/dashboard/branches");
    await waitForText(page, "Log out");
    await page.getByText("Log out", { exact: true }).click();
    const loggedOut = await waitForText(page, "Sign in to manage your over-the-air updates");
    const tokenCleared = await page.evaluate(() => localStorage.getItem("token") === null);
    checker.check("stateless: logout returns to login and clears the session",
      loggedOut && tokenCleared && page.url().includes("/dashboard/login"), page.url());

    checker.check("stateless: no uncaught page errors", pageErrors.length === 0,
      pageErrors.join("; "));
    if (checker.failures.length) await screenshot(page, "stateless-failure");
  } catch (error) {
    checker.check("stateless: harness completed without error", false,
      `${error instanceof Error ? error.message : String(error)}\nlog tail:\n${server.logTail()}`);
    await screenshot(page, "stateless-error");
  } finally {
    await page.close().catch(() => undefined);
    await server.stop();
  }
}

async function runSeededDb(checker, browser, workDir, adminURL, seedBin) {
  let seeded = null;
  let server = null;
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "uie2e" });
    server = await startSeededServer({
      kind: "node",
      seeded,
      workDir,
      label: "ui-e2e-db",
      extraEnv: { USE_DASHBOARD: "true" },
      selfBaseURL: true,
    });
    checker.check("db: seeded server ready", server.readyStatus === 200,
      server.readyStatus === 200 ? "" :
        `last /ready ${server.readyStatus}; log tail:\n${server.logTail()}`);
    if (server.readyStatus !== 200) return;

    await loginThroughUi(checker, page, server.base, "db");
    // Community DB mode has no app-visibility seam (F-2): the
    // settings fetch fails closed and the UI must say so plainly
    // instead of rendering an empty or half-authorized dashboard.
    const refused = await waitForText(page, "Could not reach the server");
    const refusedText = await bodyText(page);
    checker.check("db: dashboard fails closed after login (no visibility seam)",
      refused && refusedText.includes("An internal error occurred while fetching app settings"),
      refusedText.slice(0, 200));

    const api = await sessionApi(page, [
      ["apps", "GET", "/api/apps", undefined],
      ["branches", "GET", `/api/apps/${APP_ID}/branches`, undefined],
      ["channels", "GET", `/api/apps/${APP_ID}/channels`, undefined],
      ["channelRolloutAdjust", "PATCH", `/api/apps/${APP_ID}/channels/rollout/rollout`,
        { percentage: 60 }],
      ["updateRolloutSet", "PUT",
        `/api/apps/${APP_ID}/branch/${BRANCH}/runtimeVersion/${RUNTIME}/rollout`,
        { percentage: 50 }],
    ]);
    checker.check("db: app listing fails closed (500, never unfiltered)",
      api.apps.status === 500, JSON.stringify(api.apps));
    checker.check("db: branch/channel reads refused for dashboard session (403)",
      api.branches.status === 403 && api.channels.status === 403,
      `${JSON.stringify(api.branches)} ${JSON.stringify(api.channels)}`);
    checker.check("db: seeded channel rollout cannot be adjusted from the dashboard (403)",
      api.channelRolloutAdjust.status === 403, JSON.stringify(api.channelRolloutAdjust));
    checker.check("db: update rollout percentage refused (403)",
      api.updateRolloutSet.status === 403, JSON.stringify(api.updateRolloutSet));

    checker.check("db: no uncaught page errors", pageErrors.length === 0,
      pageErrors.join("; "));
    if (checker.failures.length) await screenshot(page, "db-failure");
  } catch (error) {
    checker.check("db: harness completed without error", false,
      `${error instanceof Error ? error.message : String(error)}` +
        (server ? `\nlog tail:\n${server.logTail()}` : ""));
    await screenshot(page, "db-error");
  } finally {
    await page.close().catch(() => undefined);
    await server?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
  }
}

async function main() {
  const statelessOnly = process.argv.includes("--stateless-only");
  const embedded = join(
    repoRoot,
    "internal/router/dashboard_assets.generated.ts",
  );
  if (!existsSync(embedded)) {
    return notRun(LABEL,
      "embedded dashboard assets are missing; build them first " +
        "(npm run build:dashboard)");
  }
  const playwright = await loadPlaywright();
  if (!playwright) {
    return notRun(LABEL,
      "playwright is not installed; run npm ci in tests/e2e-ui first");
  }
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  if (!statelessOnly && (!adminURL || !seedBin)) {
    return notRun(LABEL,
      "CONFORMANCE_PG_ADMIN_URL and CONFORMANCE_SEED_BIN are required " +
        "for the seeded DB half (or pass --stateless-only for a partial local run)");
  }

  const checker = new Checker(LABEL);
  const workDir = makeWorkDir("ui-e2e");
  let browser = null;
  try {
    browser = await playwright.chromium.launch({
      executablePath: resolveChromiumPath(playwright.chromium),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    await runStateless(checker, browser, workDir);
    if (statelessOnly) {
      console.log(`${LABEL}: db half NOT RUN (--stateless-only); this is partial evidence.`);
    } else {
      await runSeededDb(checker, browser, workDir, adminURL, seedBin);
    }
  } catch (error) {
    checker.check("browser launch / harness setup", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await browser?.close().catch(() => undefined);
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exitCode = await main();
