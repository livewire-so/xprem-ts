// D-17 / F-1 differential fixture: restriction rows written the way
// the Go build writes them, judged on the TS server
// (stage6-security-review.md F-1 remainder, stage-10 A-9).
//
// The community API-key policy allows a keyed credential only when
// the database proves no restriction rows exist for the key. Until
// now that was evidenced by unit tests over a fake probe
// (internal/router/wire.test.ts) and by the seeded CLI flow with an
// unrestricted key (d17-limits.mjs). This harness seeds the actual
// restriction rows into a real seeded database, in the exact schema
// shape the Go build's migrations define:
//
//   - api_keys.allowed_ips: CIDR[] (20260718000000; NULL or empty
//     array = no IP restriction, e.g. 203.0.113.0/24)
//   - api_key_branch_rules rows: (api_key_id, pattern, actions)
//     with actions drawn from read|publish|rollback
//     (20260729120000, including its data-migration row shape
//     ARRAY['read','publish','rollback'])
//
// and asserts on the wire: unrestricted key allowed (read +
// publish), allowed-IPs key refused, branch-rule key refused,
// empty allowed_ips allowed again, restrictions removed allowed
// again, and the unauthenticated device manifest path unaffected
// throughout. Refusal must be 403 (errCliAccessDenied), never a
// 5xx and never a silent allow: this build cannot enforce the
// restrictions, so it must not wave the key through.
//
// Rows are written by direct SQL into this run's own seeded
// database (created and dropped via the seed tool's ownership
// token, like every conformance harness). No schema is changed.
// The Go dashboard write API for restrictions is an ee surface and
// is not driven here; the row shapes above are the migration-
// defined contract the enforcement read (getApiKeyAccess) judges.
//
// Requires CONFORMANCE_PG_ADMIN_URL, CONFORMANCE_SEED_BIN.

import {
  API_KEYS,
  APP_ID,
  BRANCH,
  Checker,
  RUNTIME,
  createSeeded,
  dropSeeded,
  fetchBounded,
  fetchManifest,
  makeWorkDir,
  notRun,
  parseArgs,
  publishUpdate,
  removeWorkDir,
  startSeededServer,
  validateAdminURL,
} from "./lib.mjs";

async function sql(databaseURL, text, params = []) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: databaseURL });
  await client.connect();
  try {
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}

// A CLI read the F-1 policy gates (access_cli.ts): 200 only when
// the key is allowed for this app.
async function cliRead(base, apiKey) {
  const response = await fetchBounded(
    `${base}/api/apps/${APP_ID}/branch/${BRANCH}/runtimeVersions`,
    {
      headers: {
        authorization: `Bearer ${apiKey}`,
        "use-cli-auth": "true",
      },
    },
  );
  await response.arrayBuffer().catch(() => undefined);
  return response.status;
}

async function main() {
  parseArgs(process.argv.slice(2));
  const adminURL = process.env.CONFORMANCE_PG_ADMIN_URL;
  const seedBin = process.env.CONFORMANCE_SEED_BIN;
  if (!adminURL || !seedBin) {
    return notRun(
      "d17-restrictions",
      "CONFORMANCE_PG_ADMIN_URL and CONFORMANCE_SEED_BIN are required",
    );
  }
  const problem = validateAdminURL(adminURL);
  if (problem) return notRun("d17-restrictions", problem);
  const workDir = makeWorkDir("d17-restrictions");
  const checker = new Checker("d17 restriction rows (F-1 differential)");
  let seeded = null;
  let server = null;
  try {
    seeded = await createSeeded({
      seedBin,
      adminURL,
      workDir,
      label: "d17restr",
    });
    server = await startSeededServer({
      kind: "node",
      goBin: process.env.CONFORMANCE_GO_BIN,
      seeded,
      workDir,
      label: "d17restr-ts",
    });
    checker.check("TS server ready", server.readyStatus === 200,
      `got ${server.readyStatus}`);
    const base = server.base;

    // The seeded valid key row (seed identity: name judge-valid).
    const keyRows = await sql(
      seeded.databaseURL,
      "SELECT id, allowed_ips FROM api_keys WHERE app_id = $1 AND name = 'judge-valid' AND revoked_at IS NULL",
      [APP_ID],
    );
    checker.check("seeded valid key row found exactly once",
      keyRows.rows.length === 1,
      `rows ${keyRows.rows.length}`);
    const keyId = keyRows.rows[0].id;
    checker.check("seeded key starts unrestricted (allowed_ips NULL)",
      keyRows.rows[0].allowed_ips === null,
      `allowed_ips ${JSON.stringify(keyRows.rows[0].allowed_ips)}`);
    const ruleCount = await sql(
      seeded.databaseURL,
      "SELECT count(*)::int AS n FROM api_key_branch_rules WHERE api_key_id = $1",
      [keyId],
    );
    checker.check("seeded key starts with no branch rules",
      ruleCount.rows[0].n === 0, `rules ${ruleCount.rows[0].n}`);

    // Baseline: unrestricted key allowed for read and publish.
    checker.check("unrestricted key: CLI read allowed (200)",
      (await cliRead(base, API_KEYS.valid)) === 200);
    const published = await publishUpdate(base, { label: "d17-restr-baseline" });
    checker.check("unrestricted key: publish allowed",
      Boolean(published.updateUUID), `uuid ${published.updateUUID}`);

    // Allowed-IPs restriction row, Go shape: CIDR[] allowlist that
    // does not contain the loopback caller. The community policy
    // must refuse the key outright (it cannot evaluate the list),
    // for reads and for the publish entry point alike.
    await sql(
      seeded.databaseURL,
      "UPDATE api_keys SET allowed_ips = ARRAY['203.0.113.0/24']::cidr[] WHERE id = $1",
      [keyId],
    );
    checker.check("allowed-ips key: CLI read refused (403)",
      (await cliRead(base, API_KEYS.valid)) === 403);
    let publishRefused = "";
    try {
      await publishUpdate(base, { label: "d17-restr-ip" });
    } catch (error) {
      publishRefused = error.message;
    }
    checker.check("allowed-ips key: publish refused (403)",
      /requestUploadUrl -> 403/.test(publishRefused),
      publishRefused.slice(0, 160));
    const manifestDuringIp = await fetchManifest(base);
    checker.check("device manifest unaffected by key restriction",
      manifestDuringIp.status === 200 &&
        manifestDuringIp.json?.id === published.updateUUID,
      `status ${manifestDuringIp.status} id ${manifestDuringIp.json?.id}`);

    // Empty array is the other Go spelling of "no restriction".
    await sql(
      seeded.databaseURL,
      "UPDATE api_keys SET allowed_ips = ARRAY[]::cidr[] WHERE id = $1",
      [keyId],
    );
    checker.check("empty allowed_ips key: CLI read allowed again (200)",
      (await cliRead(base, API_KEYS.valid)) === 200);

    // Branch-rule restriction row, Go shape: one rule per pattern,
    // actions from read|publish|rollback. Even a rule that names
    // the very branch being read, with every action granted, must
    // refuse: this build cannot enforce rules, so presence alone
    // is the refusal trigger.
    await sql(
      seeded.databaseURL,
      "UPDATE api_keys SET allowed_ips = NULL WHERE id = $1",
      [keyId],
    );
    await sql(
      seeded.databaseURL,
      "INSERT INTO api_key_branch_rules (api_key_id, pattern, actions) VALUES ($1, $2, ARRAY['read', 'publish', 'rollback'])",
      [keyId, BRANCH],
    );
    checker.check("branch-rule key: CLI read refused (403)",
      (await cliRead(base, API_KEYS.valid)) === 403);
    publishRefused = "";
    try {
      await publishUpdate(base, { label: "d17-restr-rule" });
    } catch (error) {
      publishRefused = error.message;
    }
    checker.check("branch-rule key: publish refused (403)",
      /requestUploadUrl -> 403/.test(publishRefused),
      publishRefused.slice(0, 160));

    // A second rule with a wildcard pattern changes nothing.
    await sql(
      seeded.databaseURL,
      "INSERT INTO api_key_branch_rules (api_key_id, pattern, actions) VALUES ($1, 'pr-*', ARRAY['read'])",
      [keyId],
    );
    checker.check("branch-rule key (wildcard rule too): still refused (403)",
      (await cliRead(base, API_KEYS.valid)) === 403);

    // Removing every restriction row restores allowance: the
    // refusal is row-driven, not a sticky key state.
    await sql(
      seeded.databaseURL,
      "DELETE FROM api_key_branch_rules WHERE api_key_id = $1",
      [keyId],
    );
    checker.check("restrictions removed: CLI read allowed again (200)",
      (await cliRead(base, API_KEYS.valid)) === 200);
    const republished = await publishUpdate(base, { label: "d17-restr-restored" });
    checker.check("restrictions removed: publish allowed again",
      Boolean(republished.updateUUID), `uuid ${republished.updateUUID}`);

    // Neighbouring refusals stay refusals (not widened by the
    // allowance path): revoked key, other-app key, wrong key.
    checker.check("revoked key refused",
      (await cliRead(base, API_KEYS.revoked)) >= 400);
    checker.check("other-app key refused on this app",
      (await cliRead(base, API_KEYS.otherApp)) >= 400);
    checker.check("wrong key refused",
      (await cliRead(base, API_KEYS.wrong)) >= 400);
    void RUNTIME;
  } catch (error) {
    checker.check("d17-restrictions completed without harness error", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    await server?.stop();
    if (seeded) await dropSeeded({ seedBin, adminURL }, seeded);
    removeWorkDir(workDir);
  }
  return checker.finish();
}

process.exit(await main());
