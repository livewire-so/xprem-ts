// eoas publish + republish, unmodified CLI, real Expo export
// (stage6.md gate 3, the half eoas-e2e.mjs does not drive).
//
// A minimal but real Expo project fixture (expo ~52, react,
// react-native, expo-asset, expo-constants, babel-preset-expo) is
// generated in a temp directory and installed with npm; the shipped
// eoas binary (apps/eoas/bin/run.js, built by the caller exactly as
// the test-eoas CI job builds it) then drives:
//
//   publish v1   --platform all --nonInteractive --emitMetadata
//                (real `expo export` for ios+android, Hermes bundles)
//   publish v1   again unchanged: the no-change path must succeed
//                without creating a new update
//   publish v2   after an App.js change and commit
//   rollback     ios, non-interactive (as in eoas-e2e)
//   republish    ios, interactive-only: driven under a pty
//                (pty-drive.py), selecting the v1 update from the
//                picker; the manifest must serve v1's launch hash
//   publish      with a wrong token must fail
//
// Manifest assertions read the wire (fetchManifest), not CLI output,
// except where the CLI's own metadata file is the artifact under
// test. publish-group: eoas sends one group id for both platforms;
// whether the server echoes/acknowledges it is recorded from CLI
// output (control-plane servers acknowledge, community servers may
// not) and the publish-groups read model is checked over HTTP.
//
// Cost: the fixture install is ~860 packages / ~320MB and each
// publish exports both platforms (~1 minute). Set
// EOAS_FIXTURE_NODE_MODULES to an existing compatible node_modules
// directory to reuse it via hardlink copy instead of reinstalling (the
// fixture package.json below must match what was installed there).
//
// Requires CONFORMANCE_PG_ADMIN_URL + CONFORMANCE_SEED_BIN (seeded TS
// server booted by this harness) and apps/eoas built. python3 is
// required for the pty driver.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  API_KEYS,
  APP_ID,
  Checker,
  createSeeded,
  dropSeeded,
  execFileP,
  fetchBounded,
  fetchManifest,
  makeWorkDir,
  notRun,
  parseArgs,
  removeWorkDir,
  repoRoot,
  startSeededServer,
} from "./lib.mjs";

const FIXTURE_PACKAGE_JSON = {
  name: "conformance-expo-app",
  private: true,
  version: "1.0.0",
  main: "node_modules/expo/AppEntry.js",
  dependencies: {
    expo: "~52.0.0",
    "expo-asset": "~11.0.0",
    "expo-constants": "~17.0.0",
    react: "18.3.1",
    "react-native": "0.76.9",
  },
  devDependencies: {
    "@babel/core": "^7.25.2",
    "babel-preset-expo": "~12.0.0",
  },
};

function appJs(marker) {
  return (
    "import { Text, View } from 'react-native';\n" +
    `export default function App() { return (<View><Text>conformance fixture ${marker}</Text></View>); }\n`
  );
}

async function makeFixtureProject(workDir, base) {
  const dir = join(workDir, "eoas-publish-project");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(FIXTURE_PACKAGE_JSON, null, 2));
  writeFileSync(
    join(dir, "app.json"),
    JSON.stringify(
      {
        expo: {
          name: "conformance-app",
          slug: "conformance-app",
          version: "1.0.0",
          runtimeVersion: "1.0.0",
          platforms: ["ios", "android"],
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
  writeFileSync(join(dir, "App.js"), appJs("v1"));
  writeFileSync(
    join(dir, "babel.config.js"),
    "module.exports = function (api) { api.cache(true); return { presets: ['babel-preset-expo'] }; };\n",
  );
  writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n");

  const reuse = process.env.EOAS_FIXTURE_NODE_MODULES;
  if (reuse) {
    if (!existsSync(join(reuse, "expo", "package.json"))) {
      throw new Error(`EOAS_FIXTURE_NODE_MODULES=${reuse} has no expo package`);
    }
    // Hardlink copy, not a symlink: Metro resolves the entry's
    // relative ../../App import through the real path, so a
    // symlinked node_modules points it at the wrong project.
    await execFileP("cp", ["-al", reuse, join(dir, "node_modules")], { cwd: dir });
    // A Metro cache carried over from the donor project poisons the
    // first export (bundle bytes from the donor's config), which
    // then differs from the second export and defeats the server's
    // no-change detection. Start cold.
    rmSync(join(dir, "node_modules", ".cache"), { recursive: true, force: true });
    console.log(`  INFO fixture node_modules reused (hardlinks) from ${reuse}`);
  } else {
    console.log("  INFO installing fixture dependencies (expo ~52; ~860 packages)...");
    const started = Date.now();
    await execFileP(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: dir, env: process.env },
    );
    console.log(`  INFO fixture install took ${Math.round((Date.now() - started) / 1000)}s`);
  }

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "conformance",
    GIT_AUTHOR_EMAIL: "conformance@example.com",
    GIT_COMMITTER_NAME: "conformance",
    GIT_COMMITTER_EMAIL: "conformance@example.com",
  };
  await execFileP("git", ["init", "-q"], { cwd: dir, env: gitEnv });
  await execFileP("git", ["add", "-A"], { cwd: dir, env: gitEnv });
  await execFileP("git", ["commit", "-q", "-m", "conformance fixture v1"], { cwd: dir, env: gitEnv });
  return { dir, gitEnv };
}

function runEoas(projectDir, args, env, timeoutMs = 600_000) {
  return new Promise((resolve) => {
    execFile(
      "node",
      [join(repoRoot, "apps/eoas/bin/run.js"), ...args],
      { cwd: projectDir, env, timeout: timeoutMs, maxBuffer: 64 << 20 },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          output: (stdout ?? "") + (stderr ?? ""),
        });
      },
    );
  });
}

async function commitAppChange(projectDir, gitEnv, marker) {
  writeFileSync(join(projectDir, "App.js"), appJs(marker));
  await execFileP("git", ["add", "-A"], { cwd: projectDir, env: gitEnv });
  await execFileP("git", ["commit", "-q", "-m", `conformance fixture ${marker}`], {
    cwd: projectDir,
    env: gitEnv,
  });
}

function distHashes(projectDir, subdir = "dist") {
  const dist = join(projectDir, subdir);
  const out = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`);
      else {
        const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 12);
        out.push(`${prefix}${name}:${hash}`);
      }
    }
  };
  if (existsSync(dist)) walk(dist, "");
  return out.join(" ");
}

function readEmitMetadata(projectDir) {
  const path = join(projectDir, "dist", "xprem-update-metadata.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

async function updatesCount(base) {
  const response = await fetchBounded(
    `${base}/api/apps/${APP_ID}/branch/main/runtimeVersion/1.0.0/updates?limit=100`,
    { headers: { authorization: `Bearer ${API_KEYS.valid}`, "use-cli-auth": "true" } },
  );
  const body = await response.json();
  const items = Array.isArray(body) ? body : body.items;
  return items.filter((u) => u.platform === "ios").length;
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  if (!adminURL || !seedBin) {
    return notRun("eoas-publish", "CONFORMANCE_PG_ADMIN_URL and CONFORMANCE_SEED_BIN are required");
  }
  if (!existsSync(join(repoRoot, "apps/eoas/dist/commands/publish.js"))) {
    return notRun("eoas-publish", "apps/eoas is not built (npm ci && npm run build in apps/eoas)");
  }
  const workDir = makeWorkDir("eoas-publish");
  const checker = new Checker("eoas-publish/republish unmodified");
  let seeded = null;
  let server = null;
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "eoaspub" });
    server = await startSeededServer({
      kind: "node", goBin: process.env.CONFORMANCE_GO_BIN, seeded, workDir, label: "eoaspub-ts", selfBaseURL: true,
    });
    checker.check("TS server /ready reached 200", server.readyStatus === 200,
      `got ${server.readyStatus}`);
    const base = server.base;
    const { dir: projectDir, gitEnv } = await makeFixtureProject(workDir, base);
    // Project-local TMPDIR: Metro's transform cache lives under
    // TMPDIR and must not be shared with other fixture projects.
    const fixtureTmp = join(workDir, "fixture-tmp");
    mkdirSync(fixtureTmp, { recursive: true });
    const env = { ...process.env, EOO_TOKEN: API_KEYS.valid, CI: "true", TMPDIR: fixtureTmp };
    delete env.EXPO_TOKEN;
    delete env.EXPO_ACCESS_TOKEN;
    delete env.EOAS_PACKAGE_RUNNER;

    const publishArgs = (message) => [
      "publish",
      "--branch", "main",
      "--platform", "all",
      "--nonInteractive",
      "--serverUrl", base,
      "--emitMetadata",
      "-m", message,
    ];

    // Warm-up export (stage-10 A-12): a cold Metro cache produced
    // different bundle bytes on the first export than on the warm
    // second one, so the unchanged publish created a new update and
    // the republish picker then selected that extra update (first
    // local run 3/14, second run 14/14). Run the exact export eoas
    // publish runs (same platforms, same TMPDIR cache, same
    // EXPO_NO_DOTENV) once into a throwaway directory first, so
    // publish v1 is already the warm-cache bytes and the unchanged
    // publish below is a strict no-change assertion again -- no
    // re-run-once guidance needed. A warm-up failure fails the
    // harness; it is never skipped silently.
    let started = Date.now();
    let warmupError = null;
    try {
      await execFileP(
        join(projectDir, "node_modules", ".bin", "expo"),
        [
          "export",
          "--output-dir", "dist-warmup",
          // eoas publish defaults dumpSourcemap on; without it
          // Hermes bakes a random temp path into the bytecode and
          // no two exports hash the same, and warming the cache
          // for the no-sourcemap transform does not warm the
          // sourcemap transform publish actually runs (measured:
          // warm-up without this flag still left v1 != unchanged).
          "--dump-sourcemap",
          "--platform", "ios",
          "--platform", "android",
        ],
        { cwd: projectDir, env: { ...env, EXPO_NO_DOTENV: "1" } },
      );
    } catch (error) {
      warmupError = error;
    }
    console.log(
      `  INFO warm-up export took ${Math.round((Date.now() - started) / 1000)}s` +
        (warmupError ? `, failed: ${warmupError.message}` : ""),
    );
    checker.check("warm-up export exits 0 (cold-cache byte stability)",
      warmupError === null,
      warmupError ? String(warmupError.stderr ?? warmupError.message).slice(-800) : "");
    console.log(`  INFO dist after warm-up: ${distHashes(projectDir, "dist-warmup")}`);
    rmSync(join(projectDir, "dist-warmup"), { recursive: true, force: true });

    // Publish v1 (real export, both platforms).
    started = Date.now();
    const publishV1 = await runEoas(projectDir, publishArgs("conformance v1"), env);
    console.log(`  INFO eoas publish v1 took ${Math.round((Date.now() - started) / 1000)}s, exit ${publishV1.code}`);
    checker.check("eoas publish v1 (ios+android, real export) exits 0",
      publishV1.code === 0,
      publishV1.code === 0 ? "" : publishV1.output.replace(/\x1b\[[0-9;]*m/g, "").slice(-2500));
    console.log(
      `  INFO publish-group acknowledgement in CLI output: ${
        /Publish group:/.test(publishV1.output)
          ? "acknowledged"
          : /without grouping/.test(publishV1.output)
            ? "not acknowledged (community mode)"
            : "not mentioned"
      }`,
    );
    const metadataV1 = readEmitMetadata(projectDir);
    console.log(`  INFO emitMetadata v1: ${JSON.stringify(metadataV1)}`);
    checker.check("emitMetadata written with ios+android updates",
      Array.isArray(metadataV1) && metadataV1.length === 2,
      JSON.stringify(metadataV1));
    const manifestV1 = await fetchManifest(base);
    checker.check("manifest serves v1 after eoas publish",
      manifestV1.partName === "manifest" &&
        metadataV1?.some((m) => m.platform === "ios" && m.id === manifestV1.json?.id),
      `manifest id ${manifestV1.json?.id}`);
    const v1LaunchHash = manifestV1.json?.launchAsset?.hash;
    console.log(`  INFO dist after v1: ${distHashes(projectDir)}`);
    const iosCountAfterV1 = await updatesCount(base);

    // Publish unchanged: no-change path.
    started = Date.now();
    const publishAgain = await runEoas(projectDir, publishArgs("conformance v1 again"), env);
    console.log(`  INFO eoas publish unchanged took ${Math.round((Date.now() - started) / 1000)}s, exit ${publishAgain.code}`);
    checker.check("eoas publish unchanged exits 0 (no-change path)",
      publishAgain.code === 0,
      publishAgain.code === 0 ? "" : publishAgain.output.slice(-800));
    console.log(
      `  INFO no-change wording present: ${/no change/i.test(publishAgain.output)}`,
    );
    console.log(`  INFO dist after unchanged publish: ${distHashes(projectDir)}`);
    const iosCountAfterAgain = await updatesCount(base);
    checker.check("unchanged publish created no new ios update",
      iosCountAfterAgain === iosCountAfterV1,
      `ios updates ${iosCountAfterV1} -> ${iosCountAfterAgain}`);

    // Publish v2 after a code change.
    await commitAppChange(projectDir, gitEnv, "v2");
    started = Date.now();
    const publishV2 = await runEoas(projectDir, publishArgs("conformance v2"), env);
    console.log(`  INFO eoas publish v2 took ${Math.round((Date.now() - started) / 1000)}s, exit ${publishV2.code}`);
    checker.check("eoas publish v2 exits 0", publishV2.code === 0,
      publishV2.code === 0 ? "" : publishV2.output.slice(-800));
    const manifestV2 = await fetchManifest(base);
    checker.check("manifest serves v2 with a different launch hash",
      manifestV2.partName === "manifest" &&
        manifestV2.json?.id !== manifestV1.json?.id &&
        manifestV2.json?.launchAsset?.hash !== v1LaunchHash,
      `manifest id ${manifestV2.json?.id}`);

    // Rollback ios, then interactive republish of v1 under a pty.
    const rollbackRun = await runEoas(projectDir, [
      "rollback", "--branch", "main", "--platform", "ios",
      "--nonInteractive", "--serverUrl", base,
    ], env);
    checker.check("eoas rollback exits 0", rollbackRun.code === 0,
      rollbackRun.code === 0 ? "" : rollbackRun.output.slice(-500));
    const directive = await fetchManifest(base, { currentUpdateId: manifestV2.json.id });
    checker.check("manifest is rollBackToEmbedded after rollback",
      directive.partName === "directive" && directive.json?.type === "rollBackToEmbedded",
      `part ${directive.partName} type ${directive.json?.type}`);

    // Picker order is newest first with rollbacks filtered out:
    // v2, v1, seeded... One arrow-down from the top selects v1.
    // Runtime-version picker comes first (single choice: Enter).
    const pty = await new Promise((resolve) => {
      execFile(
        "python3",
        [
          join(repoRoot, "scripts/conformance/pty-drive.py"),
          "--timeout", "120",
          "--cwd", projectDir,
          "--step", "Select a runtime version=>\\r",
          "--step", "Select an update to republish=>\\x1b[B\\r",
          "--",
          "node", join(repoRoot, "apps/eoas/bin/run.js"),
          "republish", "--branch", "main", "--platform", "ios", "--serverUrl", base,
        ],
        { env, timeout: 180_000, maxBuffer: 64 << 20 },
        (error, stdout, stderr) => {
          resolve({
            code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            output: (stdout ?? "") + (stderr ?? ""),
          });
        },
      );
    });
    checker.check("eoas republish (interactive, pty) exits 0", pty.code === 0,
      pty.code === 0 ? "" : pty.output.slice(-1000));
    const manifestRepublished = await fetchManifest(base);
    checker.check("manifest serves v1 launch hash after republish",
      manifestRepublished.partName === "manifest" &&
        manifestRepublished.json?.launchAsset?.hash === v1LaunchHash,
      `hash ${manifestRepublished.json?.launchAsset?.hash} expected ${v1LaunchHash}`);

    // Wrong token publish must fail and change nothing.
    await commitAppChange(projectDir, gitEnv, "v3");
    const wrong = await runEoas(projectDir, publishArgs("conformance v3 wrong token"),
      { ...env, EOO_TOKEN: API_KEYS.wrong });
    checker.check("eoas publish with wrong token exits non-zero", wrong.code !== 0,
      wrong.code !== 0 ? "" : wrong.output.slice(-500));
    const manifestAfterWrong = await fetchManifest(base);
    checker.check("failed publish changed nothing on the wire",
      manifestAfterWrong.json?.launchAsset?.hash === v1LaunchHash,
      `hash ${manifestAfterWrong.json?.launchAsset?.hash}`);
    void createHash;
  } catch (error) {
    checker.check("eoas-publish completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await server?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
    if (process.env.CONFORMANCE_KEEP_WORKDIR) {
      console.log(`  INFO workdir kept: ${workDir}`);
    } else {
      removeWorkDir(workDir);
    }
  }
  return checker.finish();
}

process.exit(await main());
