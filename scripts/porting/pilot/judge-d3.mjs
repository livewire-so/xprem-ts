// D3 pilot judge: runs both editions (rulebook src/ and idiomatic/) against
// the stage-1 fixtures and unit assertions. Usage: bun judge-d3.mjs [edition]
// Prints one JSON summary per edition; exit 1 if any check fails.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const rolloutFx = JSON.parse(readFileSync(join(repoRoot, "scripts/judge/fixtures/rollout.json"), "utf8"));
const signingFx = JSON.parse(readFileSync(join(repoRoot, "scripts/judge/fixtures/signing.json"), "utf8"));

const editions = process.argv[2] ? [process.argv[2]] : ["src", "idiomatic"];
let anyFail = false;

for (const edition of editions) {
  const base = join(here, edition, "internal");
  const results = { edition, sections: {}, failures: [] };
  const section = (name) => (results.sections[name] = { pass: 0, fail: 0 });
  const check = (sec, cond, label) => {
    if (cond) sec.pass++;
    else { sec.fail++; if (results.failures.length < 40) results.failures.push(label); }
  };
  const throws = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

  // ---- bucketing: golden fixtures, per-device mismatch must be 0 ----
  {
    const sec = section("bucketing");
    const m = await import(join(base, "rollout/bucketing.ts"));
    for (const c of rolloutFx.named) {
      const v = await m.bucket(c.clientID, c.salt);
      check(sec, v === Number(c.bucket), `named ${c.id} bucket ${v} != ${c.bucket}`);
      for (const [pct, want] of Object.entries(c.inBucket)) {
        check(sec, (await m.inBucket(c.clientID, c.salt, Number(pct))) === want, `named ${c.id} inBucket ${pct}`);
      }
    }
    for (const c of rolloutFx.uint64Boundaries) {
      const v = m.bucketFromUint64(BigInt(c.uint64));
      check(sec, v === Number(c.bucket), `uint64 ${c.id} ${v} != ${c.bucket}`);
      for (const [pct, want] of Object.entries(c.inBucket)) {
        check(sec, (v < Number(pct) / 100) === want, `uint64 ${c.id} pct ${pct}`);
      }
    }
    for (const c of rolloutFx.updateSalts) {
      const salt = m.updateSalt(c.appId, c.branchName, c.runtimeVersion, c.updateId);
      check(sec, salt === c.salt, `updateSalt ${c.id}`);
      check(sec, (await m.bucket(c.clientID, salt)) === Number(c.bucket), `updateSalt bucket ${c.id}`);
    }
    let mismatches = 0;
    for (const device of rolloutFx.bulk.devices) {
      for (let i = 0; i < rolloutFx.bulk.salts.length; i++) {
        const v = await m.bucket(device.clientID, rolloutFx.bulk.salts[i]);
        if (v !== Number(device.results[i].bucket)) mismatches++;
        let mask = 0;
        rolloutFx.bulk.percentages.forEach((pct, j) => { if (v < pct / 100) mask |= 1 << j; });
        if (mask !== device.results[i].mask) mismatches++;
      }
    }
    check(sec, mismatches === 0, `bulk mismatches=${mismatches}`);
    check(sec, (await throws(() => m.bucket("\uD800", "salt"))) !== null, "lone surrogate rejected, not U+FFFD-substituted");
    results.sections.bucketing.bulkDevices = rolloutFx.bulk.devices.length;
    results.sections.bucketing.bulkMismatches = mismatches;
  }

  // ---- crypto: signing vectors + AES-GCM round trip ----
  {
    const sec = section("crypto");
    const m = await import(join(base, "crypto/crypto.ts"));
    const enc = new TextEncoder();
    const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    for (const body of signingFx.bodies) {
      for (const key of signingFx.keys) {
        const want = body.signaturesByKeyId[key.keyId];
        const bodyBytes = body.dataBase64 ? b64ToBytes(body.dataBase64) : enc.encode(body.dataUtf8);
        const bodyArg = body.dataBase64 ? bodyBytes : body.dataUtf8;
        for (const pem of [key.privatePkcs1Pem, key.privatePkcs8Pem]) {
          const sig = await m.signRSASHA256(bodyArg, pem);
          check(sec, sig === want, `sign ${body.id}/${key.keyId}`);
        }
        // label independence: PKCS#1 body under a PRIVATE KEY label
        const relabelled = key.privatePkcs1Pem.replaceAll("RSA PRIVATE KEY", "PRIVATE KEY");
        check(sec, (await m.signRSASHA256(bodyArg, relabelled)) === want, `sign relabelled ${body.id}/${key.keyId}`);
        const pub = await m.parseRSAPublicKeyPEM(key.publicSpkiPem);
        const ok = await crypto.subtle.verify(
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, pub,
          b64ToBytes(want), bodyBytes);
        check(sec, ok, `verify ${body.id}/${key.keyId}`);
        const other = signingFx.keys.find((k) => k.keyId !== key.keyId);
        const otherPub = await m.parseRSAPublicKeyPEM(other.publicSpkiPem);
        const bad = await crypto.subtle.verify(
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, otherPub,
          b64ToBytes(want), bodyBytes);
        check(sec, !bad, `verify wrong key ${body.id}/${key.keyId}`);
      }
    }
    check(sec, (await throws(() => m.signRSASHA256("x", "not a pem"))) !== null, "sign invalid pem throws (fail-closed)");
    check(sec, (await m.createHash(enc.encode("abc"), "md5", "hex")) === "900150983cd24fb0d6963f7d28e17f72", "md5 abc");
    check(sec, (await m.createHash(enc.encode("abc"), "sha256", "hex")) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "sha256 abc");
    check(sec, (await m.createHash(enc.encode("abc"), "sha512", "base64")).length === 88, "sha512 base64 len");
    check(sec, (await throws(() => m.createHash(enc.encode("abc"), "sha1", "hex")))?.message === "unsupported hashing algorithm: sha1", "hash algo error");
    check(sec, (await throws(() => m.createHash(enc.encode("abc"), "sha256", "base32")))?.message === "unsupported encoding: base32", "hash encoding error");
    check(sec, m.convertSHA256HashToUUID("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") === "ba7816bf-8f01-8fea-8141-40de5dae2223", "convert uuid v8");
    check(sec, m.convertSHA256HashToUUID("short") === "" && m.convertSHA256HashToUUID("z".repeat(64)) === "", "convert uuid invalid");
    check(sec, m.getBase64URLEncoding("ab+cd/ef==") === "ab-cd_ef", "base64url");
    const master = crypto.getRandomValues(new Uint8Array(32));
    const aad = enc.encode("app|main|private");
    const sealed = await m.sealAESGCM(enc.encode("secret-key-material"), master, aad);
    check(sec, new TextDecoder().decode(await m.unsealAESGCM(sealed, master, aad)) === "secret-key-material", "aes-gcm round trip");
    check(sec, (await throws(() => m.unsealAESGCM(sealed, master, enc.encode("app|private")))) !== null, "aes-gcm aad mismatch throws");
    check(sec, (await throws(() => m.unsealAESGCM(sealed, crypto.getRandomValues(new Uint8Array(32)), aad))) !== null, "aes-gcm wrong key throws");
    check(sec, (await throws(() => m.sealAESGCM(enc.encode("x"), new Uint8Array(16), null)))?.message.includes("exactly 32 bytes"), "aes-gcm key length");
    check(sec, (await throws(() => m.unsealAESGCM("aGk=", master, null)))?.message === "ciphertext too short", "aes-gcm short");
    const sealedNoAad = await m.sealAESGCM(enc.encode("plain"), master, null);
    check(sec, new TextDecoder().decode(await m.unsealAESGCM(sealedNoAad, master, null)) === "plain", "aes-gcm no aad");
    const [pubPem, privPem] = await m.generateRSAKeyPair();
    check(sec, pubPem.startsWith("-----BEGIN PUBLIC KEY-----"), "keygen pub label");
    check(sec, privPem.startsWith("-----BEGIN RSA PRIVATE KEY-----"), "keygen priv label");
    const sig2 = await m.signRSASHA256("hello", privPem);
    const pub2 = await m.parseRSAPublicKeyPEM(pubPem);
    check(sec, await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, pub2, b64ToBytes(sig2), enc.encode("hello")), "keygen sign/verify");
    const cert = await m.generateSelfSignedCodeSigningCertificateFromPEM(
      pubPem, privPem, "test-cn", 12345n, new Date("2026-01-01T00:00:00Z"));
    check(sec, cert.startsWith("-----BEGIN CERTIFICATE-----"), "cert pem");
    check(sec, new TextDecoder("latin1").decode(b64ToBytes(cert.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""))).includes("test-cn"), "cert cn present");
    const mismatch = await throws(() => m.generateSelfSignedCodeSigningCertificateFromPEM(
      signingFx.keys[0].publicSpkiPem, privPem, "x", 1n, new Date()));
    check(sec, mismatch?.message === "the public key does not match the private key", "cert mismatch refused");
    const apiKey = await m.generateAPIKey();
    check(sec, /^eoo_[0-9a-f]{64}$/.test(apiKey), "api key format");
    check(sec, (await m.hashPlaintextAPIKey(apiKey)) === (await m.createHash(enc.encode(apiKey), "sha256", "hex")), "api key hash");
  }

  // ---- updates: manifest JSON bytes / omitempty ----
  {
    const sec = section("updates");
    const m = await import(join(base, "update/updates.ts"));
    const launch = { hash: "h", key: "k", fileExtension: ".bundle", contentType: "application/javascript", url: "https://x/assets?h=h" };
    const manifest = {
      id: "id-1", createdAt: "2026-01-01T00:00:00.000Z", runtimeVersion: "1.0.0",
      metadata: '{"branch":"a<b>&"}', assets: [], launchAsset: launch,
      extra: { expoClient: '{"name":"x"}', branch: "a<b>&" },
    };
    const want = '{"id":"id-1","createdAt":"2026-01-01T00:00:00.000Z","runtimeVersion":"1.0.0","metadata":{"branch":"a<b>&"},"assets":[],"launchAsset":{"hash":"h","key":"k","fileExtension":".bundle","contentType":"application/javascript","url":"https://x/assets?h=h"},"extra":{"expoClient":{"name":"x"},"branch":"a\\u003cb\\u003e\\u0026"}}';
    check(sec, m.encodeUpdateManifest(manifest) === want, `manifest bytes: ${m.encodeUpdateManifest(manifest)}`);
    const nullAssets = { ...manifest, assets: null, extra: { ...manifest.extra, branchSurfingRefused: "feat" } };
    check(sec, m.encodeUpdateManifest(nullAssets).includes('"assets":null'), "manifest nil assets null");
    check(sec, m.encodeUpdateManifest(nullAssets).includes('"branchSurfingRefused":"feat"'), "manifest omitempty present");
    check(sec, !m.encodeUpdateManifest(manifest).includes("branchSurfingRefused"), "manifest omitempty absent");
    check(sec, m.encodeRollbackDirective(m.createRollbackDirective({}, "2026-01-01T00:00:00.000Z")) === '{"type":"rollBackToEmbedded","parameters":{"commitTime":"2026-01-01T00:00:00.000Z"}}', "rollback directive bytes");
    check(sec, m.encodeNoUpdateAvailableDirective(m.createNoUpdateAvailableDirective()) === '{"type":"noUpdateAvailable"}', "noUpdate directive bytes");
    check(sec, m.computeMetadataCacheKey("app", "feat:x", "1.0.0", "42") === "metadata:development:app:feat%3Ax:1.0.0:42", "cache key escaping");
    check(sec, m.buildFinalManifestAssetUrlURL("https://h/assets", "a b.js", "1.0.0", "ios", "main", "42") === "https://h/assets?asset=a+b.js&branch=main&platform=ios&runtimeVersion=1.0.0&updateId=42", "asset url sorted+escaped");
    check(sec, m.buildBlobAssetURL("https://h/assets", "abc", ".bundle", "android") === "https://h/assets?ext=bundle&h=abc&platform=android", "blob url");
    const mapping = (hashes) => ({
      launchAsset: { hash: "L", key: "", fileExtension: "", contentType: "" },
      assets: hashes.map((hash) => ({ hash, key: "", fileExtension: "", contentType: "" })),
      configFiles: [{ path: "expoConfig.json", hash: "c1" }],
    });
    check(sec, m.areUpdatesIdentical(mapping(["a", "a", "b"]), mapping(["b", "a", "a"])) === true, "identical multiset");
    check(sec, m.areUpdatesIdentical(mapping(["a", "b"]), mapping(["a", "a"])) === false, "identical multiset mismatch");
    check(sec, m.areUpdatesIdentical(null, mapping([])) === false, "identical nil");
    const enc = new TextEncoder();
    const files = new Map([
      ["expoConfig.json", { bytes: enc.encode('{"name":"x"}'), createdAt: new Date() }],
      ["metadata.json", { bytes: enc.encode('{"version":0,"bundler":"metro","fileMetadata":{"android":{"bundle":"a.js","assets":[]},"ios":{"bundle":"i.js","assets":[]}}}'), createdAt: new Date("2026-01-01T00:00:00Z") }],
    ]);
    const deps = {
      getFile: async (_u, path) => files.get(path) ?? null,
      blobExists: async () => true, blobPromote: async () => {},
      cacheGet: () => undefined, cacheSet: () => {},
      baseUrl: "https://h", version: "development",
    };
    const update = { appId: "app", branch: "main", runtimeVersion: "1.0.0", updateId: "42" };
    const metadata = await m.getMetadata(update, deps);
    check(sec, metadata.createdAt === "2026-01-01T00:00:00.000Z", "metadata createdAt format");
    check(sec, /^[0-9a-f]{64}$/.test(metadata.id) && /^[0-9a-f]{64}$/.test(metadata.fingerprint) && metadata.id !== metadata.fingerprint, "metadata id/fingerprint");
    const composed = await m.composeUpdateManifest(metadata, update,
      { platform: "ios", commitHash: "", updateUUID: "uuid-1" },
      { launchAsset: { hash: "lh", key: "lk", fileExtension: ".bundle", contentType: "application/javascript" }, assets: [] },
      "ios", deps);
    check(sec, composed.id === "uuid-1" && composed.launchAsset.url === "https://h/assets?ext=bundle&h=lh&platform=ios", "compose from mapping");
    check(sec, composed.metadata === '{"branch":"main"}' && composed.extra.expoClient === '{"name":"x"}', "compose metadata/expoClient");
    files.set("expoConfig.json", { bytes: enc.encode("{} {}"), createdAt: new Date() });
    const trailing = await throws(() => m.getExpoConfig(update, deps));
    check(sec, m.isSentinel(trailing, m.errInvalidExpoConfig), "expoConfig trailing invalid");
    files.set("expoConfig.json", { bytes: enc.encode("{oops"), createdAt: new Date() });
    check(sec, m.isSentinel(await throws(() => m.getExpoConfig(update, deps)), m.errInvalidExpoConfig), "expoConfig malformed invalid");
    files.delete("expoConfig.json");
    check(sec, (await m.getExpoConfig(update, deps)) === "{}", "expoConfig missing empty object");
    const ts = m.generateUpdateTimestamp("ios", 1700000000000);
    check(sec, ts === 17000000000001n && m.convertUpdateTimestampToString(ts) === "17000000000001", "update timestamp modifier");
  }

  // ---- rollout_postgres: SQL bytes + transaction boundary ----
  {
    const sec = section("rollout_postgres");
    const m = await import(join(base, "repository/rollout_postgres.ts"));
    const pgdb = readFileSync(join(repoRoot, "internal/database/postgres/pgdb/queries.sql.go"), "utf8");
    const sqlNames = ["insertChannelRollout", "getChannelRollout", "updateChannelRolloutPercentage",
      "deleteChannelRollout", "repointChannelToRolloutBranch", "getChannelRolloutsByBranch",
      "getActiveRolloutUpdates", "setUpdateRolloutPercentage", "clearUpdateRollout"];
    for (const name of sqlNames) {
      const want = pgdb.match(new RegExp("const " + name + " = `([^`]*)`"))[1];
      const got = m["sql" + name[0].toUpperCase() + name.slice(1)];
      check(sec, got === want, `sql bytes ${name}`);
    }
    const appId = "00000000-0000-4000-8000-000000000001";
    const calls = [];
    const queries = {
      insertChannelRollout: async () => 1n,
      getChannelRollout: async (p) => { calls.push(`get:${p.appId}`); return null; },
      updateChannelRolloutPercentage: async () => 1n,
      deleteChannelRollout: async () => { calls.push("delete"); return 1n; },
      repointChannelToRolloutBranch: async () => { calls.push("repoint"); return 1n; },
      getChannelRolloutsByBranch: async () => ["prod"],
      getActiveRolloutUpdates: async () => [
        { id: 9007199254740993n, platform: "ios", rolloutPercentage: 30, controlUpdateId: 42n, createdAt: new Date("2026-01-01T00:00:00Z") },
        { id: 7n, platform: "android", rolloutPercentage: null, controlUpdateId: null, createdAt: new Date("2026-01-01T00:00:00Z") },
      ],
      setUpdateRolloutPercentage: async () => 2n,
      clearUpdateRollout: async () => 2n,
    };
    const engine = {
      queries,
      withTx: async (fn) => { calls.push("begin"); const r = await fn(queries); calls.push("commit"); return r; },
    };
    const repo = new m.PostgresRolloutRepository(engine);
    check(sec, (await repo.promoteChannelRollout(appId, "prod")) === 1n, "promote rows");
    check(sec, calls.join(",") === "begin,repoint,delete,commit", `promote tx order ${calls}`);
    calls.length = 0;
    queries.repointChannelToRolloutBranch = async () => { calls.push("repoint"); return 0n; };
    check(sec, (await repo.promoteChannelRollout(appId, "prod")) === 0n, "promote no rollout");
    check(sec, calls.join(",") === "begin,repoint,commit", `promote empty tx ${calls}`);
    queries.repointChannelToRolloutBranch = async () => 1n;
    queries.deleteChannelRollout = async () => { throw new Error("boom"); };
    const promoteErr = await throws(() => repo.promoteChannelRollout(appId, "prod"));
    check(sec, promoteErr?.message.startsWith("failed to promote channel rollout:"), "promote error wrapped");
    queries.insertChannelRollout = async () => { throw Object.assign(new Error("dup"), { code: "23505" }); };
    const dupErr = await throws(() => repo.createChannelRollout(appId, appId, "prod", "feat", 10));
    check(sec, dupErr instanceof m.ErrResourceAlreadyExists, "unique violation mapped");
    check(sec, (await throws(() => repo.createChannelRollout("nope", appId, "prod", "feat", 10)))?.message.startsWith("failed to parse rollout id:"), "bad rollout id");
    check(sec, (await repo.getChannelRollout(appId, "prod")) === null, "get rollout none");
    calls.length = 0;
    await repo.getChannelRollout("not-a-uuid", "prod");
    check(sec, calls.at(-1) === "get:null", `malformed appId binds SQL NULL, got ${calls.at(-1)}`);
    await repo.getChannelRollout("{00000000-0000-4000-8000-000000000001}", "prod");
    check(sec, calls.at(-1) === `get:${appId}`, `braced uuid accepted, got ${calls.at(-1)}`);
    const active = await repo.getActiveRolloutUpdates(appId, "main", "1.0.0");
    check(sec, active[0].updateId === "9007199254740993" && active[0].controlUpdateId === "42" && active[0].percentage === 30, "active rollout mapping");
    check(sec, active[1].percentage === 0 && !("controlUpdateId" in active[1]), "active rollout null mapping");
  }

  // ---- manifest_handler: headers / directive selection ----
  {
    const sec = section("manifest_handler");
    const m = await import(join(base, "handlers/manifest_handler.ts"));
    const mkReq = (headers, url = "https://h/manifest") => new Request(url, { headers });
    const good = {
      "expo-app-id": "app-1", "expo-channel-name": "prod", "expo-protocol-version": "1",
      "expo-platform": "ios", "expo-runtime-version": "1.0.0", "EAS-Client-ID": "device-1",
      "expo-current-update-id": "cur", "expo-embedded-update-id": "emb",
      "expo-expect-signature": 'sig, keyid="key-2"', "xprem-branch": "feat",
      "xprem-surf-blocked": "tok1", "expo-fatal-error": "crash",
      "Expo-Recent-Failed-Update-Ids": '"u1"',
    };
    const params = m.manifestParams(mkReq(good), "req-1");
    check(sec, params.appId === "app-1" && params.channelName === "prod" && params.platform === "ios"
      && params.runtimeVersion === "1.0.0" && params.protocolVersion === 1n && params.clientId === "device-1"
      && params.signingKeyId === "key-2" && params.xpremBranch === "feat" && params.surfBlockTokens === "tok1"
      && params.expoFatalError === "crash" && params.recentFailedUpdateIds === '"u1"', "manifest params mapping");
    const drop = (k) => { const h = { ...good }; delete h[k]; return mkReq(h); };
    check(sec, (await throws(() => m.manifestParams(drop("expo-app-id"), "r")))?.message === "No app id provided", "no app id");
    check(sec, m.manifestParams(drop("expo-app-id"), "r", { legacyFallbackAppId: () => "legacy" }).appId === "legacy", "legacy fallback app id");
    check(sec, (await throws(() => m.manifestParams(drop("expo-channel-name"), "r")))?.message === "No channel name provided", "no channel");
    check(sec, (await throws(() => m.manifestParams(mkReq({ ...good, "expo-protocol-version": "x" }), "r")))?.message === "Invalid protocol version", "bad protocol version");
    check(sec, (await throws(() => m.manifestParams(mkReq({ ...good, "expo-platform": "web" }), "r")))?.message === "Invalid platform", "bad platform");
    check(sec, (await throws(() => m.manifestParams(drop("expo-runtime-version"), "r")))?.message === "No runtime version provided", "no runtime version");
    const queryFallback = m.manifestParams(
      mkReq({ "expo-app-id": "a", "expo-channel-name": "c", "expo-protocol-version": "0" },
        "https://h/manifest?platform=android&runtimeVersion=2.0.0"), "r");
    check(sec, queryFallback.platform === "android" && queryFallback.runtimeVersion === "2.0.0", "query fallback platform/runtime");
    check(sec, m.requestedSigningKey([]) === "" && m.requestedSigningKey([""]) === "", "signing key absent");
    check(sec, m.requestedSigningKey(["true"]) === "main", "signing key non-dict main");
    check(sec, m.requestedSigningKey(['keyid=""']) === "main", "signing key empty main");
    check(sec, m.requestedSigningKey(['keyid="k1"']) === "k1", "signing key id");
    check(sec, m.requestedSigningKey(["x".repeat(2000)]) === "main", "signing key too long main");
    check(sec, m.requestedBranch(mkReq({ "xprem-branch": "a".repeat(129) })) === "", "branch too long dropped");
    check(sec, m.requestedBranch(mkReq({ "xprem-branch": "é".repeat(65) })) === "", "branch byte length (130 bytes) dropped");
    check(sec, m.requestedBranch(mkReq({ "xprem-branch": "é".repeat(64) })) === "é".repeat(64), "branch 128 bytes kept");

    const seen = [];
    const service = (decision) => ({
      resolveUpdateForDevice: async () => decision,
      putNoUpdateAvailableInResponse: async (_p, headers) => { seen.push("noUpdate"); return new Response("noUpdate", { headers }); },
      putUpdateInResponse: async (_p, _u, refused, headers) => { seen.push(`update:${refused}`); return new Response("update", { headers }); },
      putRollbackInResponse: async (_p, _u, headers) => { seen.push("rollback"); return new Response("rollback", { headers }); },
    });
    const checkIns = [];
    const handler = new m.ExpoProtocolHandler(
      service({ update: { updateId: "u" }, branchName: "main", updateType: 0, blockedSurf: { branchName: "feat", token: "tok" } }),
      { newRequestId: () => "req-9", encodeServerDefinedHeaders: () => 'xprem-surf-blocked="tok"' });
    handler.setOnDeviceCheckIn((c) => checkIns.push(c));
    const resp = await handler.handleManifest(mkReq(good));
    check(sec, seen.at(-1) === "update:feat", "directive normal update + refused branch");
    check(sec, resp.headers.get("expo-server-defined-headers") === 'xprem-surf-blocked="tok"', "server-defined headers set");
    check(sec, checkIns.length === 1 && checkIns[0].easClientId === "device-1" && checkIns[0].rejected === false, "device check-in");
    const rollback = new m.ExpoProtocolHandler(service({ update: { updateId: "u" }, branchName: "main", updateType: 1, blockedSurf: null }));
    await rollback.handleManifest(mkReq(good));
    check(sec, seen.at(-1) === "rollback", "directive rollback");
    const none = new m.ExpoProtocolHandler(service({ update: null, branchName: "main", updateType: 0, blockedSurf: null }));
    await none.handleManifest(mkReq(good));
    check(sec, seen.at(-1) === "noUpdate", "directive no update");
    const badParams = await none.handleManifest(mkReq({}));
    check(sec, badParams.status === 400 && (await badParams.text()) === "No app id provided\n", "400 params error body");
    const failing = new m.ExpoProtocolHandler({
      resolveUpdateForDevice: async () => { throw new m.ExpoProtocolError(503, "down"); },
      putNoUpdateAvailableInResponse: async () => new Response(""),
      putUpdateInResponse: async () => new Response(""),
      putRollbackInResponse: async () => new Response(""),
    });
    const rejected = [];
    failing.setOnDeviceCheckIn((c) => rejected.push(c));
    const failResp = await failing.handleManifest(mkReq(good));
    check(sec, failResp.status === 503 && (await failResp.text()) === "down\n", "service error mapping");
    check(sec, rejected.length === 1 && rejected[0].rejected === true && rejected[0].fatalError === "crash", "rejected crash reported on 5xx");
    const clientErr = new m.ExpoProtocolHandler({
      resolveUpdateForDevice: async () => { throw new m.ExpoProtocolError(404, "no app"); },
      putNoUpdateAvailableInResponse: async () => new Response(""),
      putUpdateInResponse: async () => new Response(""),
      putRollbackInResponse: async () => new Response(""),
    });
    const rejected2 = [];
    clientErr.setOnDeviceCheckIn((c) => rejected2.push(c));
    await clientErr.handleManifest(mkReq(good));
    check(sec, rejected2.length === 0, "rejected crash not reported on 4xx");
  }

  const totals = Object.values(results.sections).reduce(
    (a, s) => ({ pass: a.pass + s.pass, fail: a.fail + s.fail }), { pass: 0, fail: 0 });
  results.totals = totals;
  if (totals.fail > 0) anyFail = true;
  console.log(JSON.stringify(results, null, 1));
}
process.exit(anyFail ? 1 : 0);
