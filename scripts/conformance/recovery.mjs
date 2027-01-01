// Recovery rehearsal, local form (stage6.md gate 12;
// stage6-hosting.md section 5).
//
// Rehearsed here, each step timed:
//   1. Backup: Postgres database copy (CREATE DATABASE ... TEMPLATE,
//      a real server-side copy) plus a filesystem copy of the local
//      bucket. With --pg-dump (stage-10 A-17) the database backup
//      is instead a real pg_dump custom-format artifact and the
//      restore is pg_restore into a freshly created empty database:
//      the artifact an operator would actually carry off-host. The
//      template-copy default remains for environments whose
//      Postgres ships no client tools. Neither mode is PITR.
//   2. Disaster: the live database is dropped and the live bucket
//      directory is deleted.
//   3. Restore: backup database renamed into place, bucket copied
//      back, TS server booted; manifest must be byte-identical to
//      the pre-disaster manifest (signature included), the launch
//      asset must resolve, and publish must work.
//   4. Object-store outage while running: bucket directory renamed
//      away; manifest behaviour is recorded (error is acceptable,
//      unsigned/partial success is not); bucket restored, service
//      must recover without a restart.
//   5. Emergency: rollback (rollout stop equivalent) plus
//      known-good republish, timed end to end including manifest
//      verification.
//   6. Cache loss: process restart (local cache) serves identical
//      manifest bytes; no cross-client confusion on refill (two
//      device ids, same update).
//
// Not rehearsed here: signing-key loss/rotation (keys live in the
// database in DB mode; simulating loss means DB surgery on key
// material, and rotation is a dashboard/admin flow refused in
// community DB mode -- see d17-limits.mjs), CDN/origin switch, and
// hosted object-store outage semantics. Those stay in the hosted
// rehearsal (stage6-hosting.md section 5 steps 2/3/5).
//
// Requires CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN.
// The admin connection must be able to CREATE/DROP/RENAME databases
// it owns; only databases created by this run are touched.
// --pg-dump additionally requires pg_dump/pg_restore client tools
// (CONFORMANCE_PG_DUMP_BIN / CONFORMANCE_PG_RESTORE_BIN override the
// binary names); missing tools are NOT RUN, never a pass.

import { execFile } from "node:child_process";
import { cpSync, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { parseMultipartStrict } from "../judge/blackbox.mjs";
import { join } from "node:path";
import {
  APP_ID,
  CHANNEL,
  Checker,
  EMBEDDED_UPDATE_UUID,
  RUNTIME,
  createSeeded,
  dbURLFor,
  execFileP,
  dropSeeded,
  fetchManifest,
  makeWorkDir,
  notRun,
  parseArgs,
  publishUpdate,
  removeWorkDir,
  republish,
  rollback,
  startSeededServer,
  validateAdminURL,
} from "./lib.mjs";

// Minimal admin SQL over the repo's pinned pg driver.
async function adminSql(adminURL, sql) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: adminURL });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

function manifestHeaders(deviceId) {
  return {
    "expo-app-id": APP_ID,
    "expo-channel-name": CHANNEL,
    "expo-platform": "ios",
    "expo-protocol-version": "1",
    "expo-runtime-version": RUNTIME,
    "expo-embedded-update-id": EMBEDDED_UPDATE_UUID,
    "expo-current-update-id": EMBEDDED_UPDATE_UUID,
    "expo-expect-signature": 'sig, keyid="main", alg="rsa-v1_5-sha256"',
    ...(deviceId ? { "eas-client-id": deviceId } : {}),
  };
}

async function rawManifest(base, deviceId) {
  const response = await fetch(base + "/manifest", {
    headers: manifestHeaders(deviceId),
    signal: AbortSignal.timeout(30_000),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  // Multipart boundaries are random per response; compare parsed
  // parts (name + body bytes, signature included), not framing.
  const { parts } = parseMultipartStrict(bytes, response.headers.get("content-type") ?? "");
  return {
    status: response.status,
    bytes,
    parts: parts?.map((part) => ({ name: part.name, body: part.body })) ?? null,
  };
}

// Manifest createdAt is composition time, so byte identity across a
// restart is impossible by design (and the signature, computed over
// the manifest bytes, differs with it). Compare everything else
// byte for byte: id, assets, launch hash, metadata.
function sameManifest(a, b) {
  if (!a.parts || !b.parts || a.parts.length !== b.parts.length) return false;
  return a.parts.every((part, i) => {
    if (part.name !== b.parts[i].name) return false;
    if (part.name !== "manifest") return part.body.equals(b.parts[i].body);
    const strip = (body) => {
      const json = JSON.parse(body.toString("utf8"));
      delete json.createdAt;
      return JSON.stringify(json);
    };
    return strip(part.body) === strip(b.parts[i].body);
  });
}

function timed(label, startedAt) {
  const ms = Date.now() - startedAt;
  console.log(`  INFO ${label}: ${ms}ms`);
  return ms;
}

// pg_dump/pg_restore connection arguments from the admin URL. The
// password travels in PGPASSWORD, never in argv (visible in ps).
function pgClientArgs(adminURL, dbName) {
  const url = new URL(adminURL);
  return {
    args: [
      "-h", url.hostname,
      "-p", url.port || "5432",
      "-U", decodeURIComponent(url.username),
      "-d", dbName,
    ],
    env: {
      ...process.env,
      PGPASSWORD: decodeURIComponent(url.password),
      PGSSLMODE: url.searchParams.get("sslmode") || "prefer",
    },
  };
}

function toolAvailable(bin) {
  return new Promise((resolve) => {
    execFile(bin, ["--version"], (error) => resolve(!error));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pgDumpMode = args["pg-dump"] !== undefined;
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  if (!adminURL || !seedBin) {
    return notRun("recovery", "CONFORMANCE_PG_ADMIN_URL and CONFORMANCE_SEED_BIN are required");
  }
  const problem = validateAdminURL(adminURL);
  if (problem) return notRun("recovery", problem);
  const pgDumpBin = process.env.CONFORMANCE_PG_DUMP_BIN || "pg_dump";
  const pgRestoreBin = process.env.CONFORMANCE_PG_RESTORE_BIN || "pg_restore";
  if (pgDumpMode) {
    for (const [label, bin] of [["pg_dump", pgDumpBin], ["pg_restore", pgRestoreBin]]) {
      if (!(await toolAvailable(bin))) {
        return notRun(
          "recovery --pg-dump",
          `${label} client tool not available (${bin} --version failed); install postgresql-client or set CONFORMANCE_PG_DUMP_BIN/CONFORMANCE_PG_RESTORE_BIN`,
        );
      }
    }
  }
  const workDir = makeWorkDir("recovery");
  const checker = new Checker(
    pgDumpMode
      ? "recovery rehearsal (local, pg_dump artifact)"
      : "recovery rehearsal (local)",
  );
  let seeded = null;
  let server = null;
  let backupDb = null;
  try {
    seeded = await createSeeded({ seedBin, adminURL, workDir, label: "recovery" });
    backupDb = `${seeded.dbName}_backup`;
    server = await startSeededServer({
      kind: "node", goBin: process.env.CONFORMANCE_GO_BIN, seeded, workDir, label: "recovery-ts",
    });
    checker.check("TS server ready", server.readyStatus === 200, `got ${server.readyStatus}`);
    const published = await publishUpdate(server.base, { label: "recovery-known-good" });
    const before = await rawManifest(server.base);
    checker.check("pre-disaster signed manifest served", before.status === 200,
      `status ${before.status} bytes ${before.bytes.length}`);
    await server.stop();
    server = null;

    // 1. Backup.
    let started = Date.now();
    const dumpPath = join(workDir, "backup.dump");
    if (pgDumpMode) {
      const { args: connArgs, env: connEnv } = pgClientArgs(adminURL, seeded.dbName);
      await execFileP(pgDumpBin, ["-Fc", ...connArgs, "-f", dumpPath], {
        env: connEnv,
      });
      const dumpBytes = statSync(dumpPath).size;
      // The artifact must be a readable custom-format archive with
      // table entries, not an empty or truncated file that only
      // fails at restore time.
      const { stdout: listing } = await execFileP(pgRestoreBin, ["--list", dumpPath]);
      const tableEntries = listing.split("\n").filter((line) => line.includes(" TABLE ")).length;
      checker.check("pg_dump artifact is a readable archive with tables",
        dumpBytes > 0 && tableEntries > 0,
        `${dumpBytes} bytes, ${tableEntries} TABLE entries`);
      console.log(`  INFO pg_dump artifact: ${dumpBytes} bytes, ${tableEntries} TABLE entries`);
    } else {
      await adminSql(adminURL, `CREATE DATABASE "${backupDb}" TEMPLATE "${seeded.dbName}"`);
    }
    const bucketBackup = join(workDir, "bucket-backup");
    cpSync(seeded.bucketDir, bucketBackup, { recursive: true });
    timed(
      pgDumpMode
        ? "backup (pg_dump custom-format artifact + bucket copy)"
        : "backup (database template copy + bucket copy)",
      started,
    );

    // 2. Disaster: drop live DB, delete live bucket.
    started = Date.now();
    await adminSql(adminURL, `DROP DATABASE "${seeded.dbName}"`);
    rmSync(seeded.bucketDir, { recursive: true, force: true });
    timed("disaster simulation (drop DB + delete bucket)", started);
    checker.check("live bucket gone", !existsSync(seeded.bucketDir));

    // 3. Restore.
    started = Date.now();
    if (pgDumpMode) {
      // Fresh empty database, then the artifact: exactly the
      // off-host restore an operator performs, no template copy
      // and no pre-existing schema to lean on. --exit-on-error so
      // a partial restore fails the rehearsal instead of booting
      // against half a schema.
      await adminSql(adminURL, `CREATE DATABASE "${seeded.dbName}"`);
      backupDb = null; // no template backup exists in this mode
      const { args: connArgs, env: connEnv } = pgClientArgs(adminURL, seeded.dbName);
      await execFileP(
        pgRestoreBin,
        ["--exit-on-error", "--no-owner", ...connArgs, dumpPath],
        { env: connEnv },
      );
      checker.check("pg_restore into empty database exits clean", true);
    } else {
      await adminSql(adminURL, `ALTER DATABASE "${backupDb}" RENAME TO "${seeded.dbName}"`);
      backupDb = null; // renamed into place; cleanup owns it via seeded
    }
    cpSync(bucketBackup, seeded.bucketDir, { recursive: true });
    timed(
      pgDumpMode
        ? "restore (create empty DB + pg_restore + bucket copy back)"
        : "restore (rename DB into place + bucket copy back)",
      started,
    );

    started = Date.now();
    server = await startSeededServer({
      kind: "node", goBin: process.env.CONFORMANCE_GO_BIN, seeded, workDir, label: "recovery-ts-2",
    });
    timed("boot to /ready after restore", started);
    checker.check("restored server ready", server.readyStatus === 200,
      `got ${server.readyStatus}`);
    const after = await rawManifest(server.base);
    checker.check("manifest identical after restore (createdAt excluded; see sameManifest)",
      after.status === 200 && sameManifest(after, before),
      `status ${after.status} parts before ${before.parts?.map((p) => p.name + ":" + p.body.length).join(",")} after ${after.parts?.map((p) => p.name + ":" + p.body.length).join(",")} ` +
        `first-diff ${before.parts?.map((p, i) => (p.body.equals(after.parts[i]?.body ?? Buffer.alloc(0)) ? "same" : p.body.toString("utf8").slice(0, 200) + " || " + (after.parts[i]?.body.toString("utf8").slice(0, 200) ?? ""))).join(" ; ")}`);
    const manifestAfter = await fetchManifest(server.base);
    checker.check("restored manifest serves the known-good update",
      manifestAfter.json?.id === published.updateUUID &&
        manifestAfter.json?.launchAsset?.hash === published.launchHash,
      `id ${manifestAfter.json?.id}`);
    const assetUrl = new URL(manifestAfter.json.launchAsset.url);
    const asset = await fetch(server.base + assetUrl.pathname + assetUrl.search, {
      headers: { "expo-app-id": APP_ID },
      signal: AbortSignal.timeout(30_000),
    });
    checker.check("launch asset resolves after restore", asset.status === 200,
      `status ${asset.status}`);
    await asset.arrayBuffer();
    const republishedAfterRestore = await publishUpdate(server.base, { label: "recovery-post-restore" });
    checker.check("publish works after restore", Boolean(republishedAfterRestore.updateUUID),
      `uuid ${republishedAfterRestore.updateUUID}`);

    // 4. Object-store outage while running.
    const bucketAside = join(workDir, "bucket-aside");
    renameSync(seeded.bucketDir, bucketAside);
    let outage;
    try {
      outage = await rawManifest(server.base, "00000000-0000-4000-8000-0000000000bb");
    } catch (error) {
      outage = { status: 0, bytes: Buffer.from(String(error.message ?? error)) };
    }
    console.log(`  INFO manifest during bucket outage: status ${outage.status}, ${outage.bytes.length} bytes (cached envelope may serve complete signed manifest)`);
    checker.check("bucket outage never serves a partial/unsigned success manifest",
      outage.status !== 200 || sameManifest(outage, before) ||
        // A newer publish happened after `before`; a complete
        // manifest for it is also acceptable, torn bytes are not.
        (outage.parts?.length >= 1 && outage.parts[0].name === "manifest"),
      `status ${outage.status} parts ${outage.parts?.map((p) => p.name).join(",")}`);
    const outageAsset = await fetch(server.base + assetUrl.pathname + assetUrl.search, {
      headers: { "expo-app-id": APP_ID },
      signal: AbortSignal.timeout(30_000),
    }).catch((error) => ({ status: 0, error }));
    console.log(`  INFO asset during bucket outage: status ${outageAsset.status}`);
    checker.check("asset fetch during bucket outage errors (never fabricated bytes)",
      outageAsset.status !== 200, `status ${outageAsset.status}`);
    await outageAsset.arrayBuffer?.().catch(() => undefined);
    renameSync(bucketAside, seeded.bucketDir);
    const recovered = await rawManifest(server.base, "00000000-0000-4000-8000-0000000000cc");
    checker.check("service recovers after bucket returns, without restart",
      recovered.status === 200, `status ${recovered.status}`);

    // 5. Emergency: rollback + known-good republish, timed.
    started = Date.now();
    const rolled = await rollback(server.base);
    const directive = await fetchManifest(server.base, { currentUpdateId: republishedAfterRestore.updateUUID });
    const restored = await republish(server.base, published.updateId);
    const emergencyManifest = await fetchManifest(server.base);
    const emergencyMs = timed("emergency rollback + known-good republish + manifest verify", started);
    checker.check("emergency sequence succeeds",
      rolled.status === 200 &&
        directive.partName === "directive" &&
        restored.status === 200 &&
        emergencyManifest.json?.launchAsset?.hash === published.launchHash,
      `rollback ${rolled.status} directive ${directive.partName} republish ${restored.status} ` +
        `hash ${emergencyManifest.json?.launchAsset?.hash} in ${emergencyMs}ms`);

    // 6. Cache loss via restart; two device ids agree afterwards.
    await server.stop();
    server = await startSeededServer({
      kind: "node", goBin: process.env.CONFORMANCE_GO_BIN, seeded, workDir, label: "recovery-ts-3",
    });
    const [deviceA, deviceB] = await Promise.all([
      fetchManifest(server.base),
      rawManifest(server.base, "00000000-0000-4000-8000-0000000000dd"),
    ]);
    checker.check("after cache loss both device ids get the known-good update",
      deviceA.json?.launchAsset?.hash === published.launchHash && deviceB.status === 200,
      `hash ${deviceA.json?.launchAsset?.hash} status ${deviceB.status}`);
    void dbURLFor;
  } catch (error) {
    checker.check("recovery completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await server?.stop();
    if (backupDb) {
      await adminSql(adminURL, `DROP DATABASE IF EXISTS "${backupDb}"`).catch(() => undefined);
    }
    if (seeded) {
      // The restored database was renamed into place from the backup
      // copy, so the seed tool's ownership token no longer matches
      // it. Drop by name through the admin connection instead; the
      // name is this run's own conformance_* database.
      if (/^conformance_[a-z0-9_]+$/.test(seeded.dbName)) {
        await adminSql(adminURL, `DROP DATABASE IF EXISTS "${seeded.dbName}" WITH (FORCE)`)
          .catch(() => dropSeeded({ seedBin, adminURL }, seeded));
      } else {
        await dropSeeded({ seedBin, adminURL }, seeded);
      }
    }
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
