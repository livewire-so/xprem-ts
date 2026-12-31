// eoas unmodified end-to-end against the TypeScript server.
//
// The existing test-eoas CI job (push.yml) builds, lints, and unit
// tests apps/eoas in isolation; nothing ever pointed the real CLI at
// a real server. This harness closes that gap without touching
// apps/eoas: it builds nothing there (CI runs its build first, as
// test-eoas does), generates a minimal Expo project fixture in a temp
// directory, and drives the shipped binary (apps/eoas/bin/run.js)
// through:
//
//   doctor    manifest probe as a v2 client (expo-app-id header)
//   rollback  authenticated rollback publish for ios
//   (wire)    manifest must then be the rollBackToEmbedded directive
//   rollback with a wrong token must fail and change nothing
//
// publish is deliberately not driven here: it shells out to a real
// Expo export, which needs a full Expo project install; the publish
// wire protocol eoas speaks is covered by suite.mjs --flow with the
// identical request sequence. republish is interactive-only (prompt
// selection, no non-interactive flag), so it cannot run unattended;
// that limitation is recorded, not worked around by patching eoas.
//
// Fixture notes: package.json declares an expo dependency (eoas
// refuses projects without one) but nothing is installed, so
// EOAS_PACKAGE_RUNNER=false makes eoas's `expo config` spawn fail
// immediately and fall back to its bundled @expo/config -- the
// fallback path eoas itself implements. The fixture is a git repo
// because rollback resolves the commit hash through VCS.
//
// Server source: by default the harness seeds an owned database and
// boots the TS Node entry itself (CONFORMANCE_PG_ADMIN_URL +
// CONFORMANCE_SEED_BIN). --base attaches to an already-running seeded
// server instead. --runtime go boots the Go oracle binary
// (CONFORMANCE_GO_BIN) for harness self-validation before the TS
// composition root exists; CI never sets it and the harness labels
// the run as self-test, not TS evidence.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  API_KEYS,
  APP_ID,
  CHANNEL,
  Checker,
  createSeeded,
  dropSeeded,
  execFileP,
  fetchManifest,
  SEEDED_IOS_UPDATE_UUID,
  kindGuard,
  makeWorkDir,
  notRun,
  parseArgs,
  removeWorkDir,
  repoRoot,
  selfTestGuard,
  startSeededServer,
} from "./lib.mjs";

async function runEoas(projectDir, args, env) {
  try {
    const { stdout, stderr } = await execFileP(
      "node",
      [join(repoRoot, "apps/eoas/bin/run.js"), ...args],
      { cwd: projectDir, env },
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    return {
      code: typeof error.code === "number" ? error.code : 1,
      output: (error.stdout ?? "") + (error.stderr ?? ""),
    };
  }
}

async function makeFixtureProject(workDir, base) {
  const dir = join(workDir, "eoas-project");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "app.json"),
    JSON.stringify(
      {
        expo: {
          name: "conformance-app",
          slug: "conformance-app",
          version: "1.0.0",
          runtimeVersion: "1.0.0",
          updates: {
            url: `${base}/manifest`,
            requestHeaders: { "expo-app-id": APP_ID },
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "conformance-app",
        private: true,
        version: "1.0.0",
        dependencies: { expo: "~52.0.0" },
      },
      null,
      2,
    ),
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "conformance",
    GIT_AUTHOR_EMAIL: "conformance@example.com",
    GIT_COMMITTER_NAME: "conformance",
    GIT_COMMITTER_EMAIL: "conformance@example.com",
  };
  await execFileP("git", ["init", "-q"], { cwd: dir, env: gitEnv });
  await execFileP("git", ["add", "-A"], { cwd: dir, env: gitEnv });
  await execFileP("git", ["commit", "-q", "-m", "conformance fixture"], {
    cwd: dir,
    env: gitEnv,
  });
  return dir;
}

async function eoasChecks(checker, base, workDir) {
  const projectDir = await makeFixtureProject(workDir, base);
  const env = {
    ...process.env,
    EOO_TOKEN: API_KEYS.valid,
    EOAS_PACKAGE_RUNNER: "false",
    CI: "true",
  };
  delete env.EXPO_TOKEN;
  delete env.EXPO_ACCESS_TOKEN;

  const before = await fetchManifest(base);
  checker.check("eoas: seeded manifest served before CLI runs",
    before.status === 200 && before.partName === "manifest",
    `status ${before.status} part ${before.partName} id ${before.json?.id}`);

  const doctor = await runEoas(
    projectDir,
    ["doctor", "--channel", CHANNEL, "--url", base],
    env,
  );
  checker.check("eoas doctor exits 0 against the server", doctor.code === 0,
    doctor.code === 0 ? "" : `exit ${doctor.code}\n${doctor.output.slice(-600)}`);
  checker.check("eoas doctor reports v2 clients served",
    /v2 clients are served/.test(doctor.output),
    /v2 clients are served/.test(doctor.output) ? "" : doctor.output.slice(-300));

  const rollbackRun = await runEoas(
    projectDir,
    [
      "rollback",
      "--branch", "main",
      "--platform", "ios",
      "--nonInteractive",
      "--serverUrl", base,
    ],
    env,
  );
  checker.check("eoas rollback exits 0", rollbackRun.code === 0,
    rollbackRun.code === 0 ? "" : `exit ${rollbackRun.code}\n${rollbackRun.output.slice(-600)}`);

  const directive = await fetchManifest(base, { currentUpdateId: SEEDED_IOS_UPDATE_UUID });
  checker.check("manifest after eoas rollback is rollBackToEmbedded directive",
    directive.status === 200 && directive.partName === "directive" &&
      directive.json?.type === "rollBackToEmbedded",
    `part ${directive.partName} type ${directive.json?.type}`);

  const wrong = await runEoas(
    projectDir,
    [
      "rollback",
      "--branch", "main",
      "--platform", "ios",
      "--nonInteractive",
      "--serverUrl", base,
    ],
    { ...env, EOO_TOKEN: API_KEYS.wrong },
  );
  checker.check("eoas rollback with a wrong token exits non-zero",
    wrong.code !== 0,
    wrong.code !== 0 ? "" : `exit ${wrong.code}\n${wrong.output.slice(-300)}`);
  const afterWrong = await fetchManifest(base, { currentUpdateId: SEEDED_IOS_UPDATE_UUID });
  checker.check("failed rollback changed nothing on the wire",
    afterWrong.partName === "directive" &&
      afterWrong.json?.type === "rollBackToEmbedded" &&
      afterWrong.json?.parameters?.commitTime ===
        directive.json?.parameters?.commitTime,
    `part ${afterWrong.partName} commitTime ${afterWrong.json?.parameters?.commitTime}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.runtime !== undefined) {
    const badKind = kindGuard("eoas-e2e", "--runtime", args.runtime, [
      "node",
      "bun",
      "go",
    ]);
    if (badKind !== null) return badKind;
  }
  if (args.runtime === "go") {
    const refused = selfTestGuard("eoas-e2e", "--runtime go");
    if (refused !== null) return refused;
  }
  const workDir = makeWorkDir("eoas");
  const checker = new Checker("eoas-e2e");
  let server = null;
  let seeded = null;
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  try {
    let base = (args.base ?? "").replace(/\/$/, "");
    if (!base) {
      if (!adminURL || !seedBin) {
        return notRun(
          "eoas-e2e",
          "--base or CONFORMANCE_PG_ADMIN_URL + CONFORMANCE_SEED_BIN are required",
        );
      }
      seeded = await createSeeded({ seedBin, adminURL, workDir, label: "eoas" });
      if (args.runtime === "go") {
        console.log("eoas-e2e: SELF-TEST MODE — Go oracle substituted for TS; not TS evidence");
      }
      server = await startSeededServer({
        kind: args.runtime ?? "node",
        goBin: process.env.CONFORMANCE_GO_BIN,
        seeded,
        workDir,
        label: "eoas-server",
      });
      checker.check("server /ready reached 200", server.readyStatus === 200,
        server.readyStatus === 200
          ? ""
          : `last /ready ${server.readyStatus}; log tail:\n${server.logTail()}`);
      if (checker.failures.length) return checker.finish();
      base = server.base;
    }
    await eoasChecks(checker, base, workDir);
  } catch (error) {
    checker.check("eoas-e2e completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await server?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
