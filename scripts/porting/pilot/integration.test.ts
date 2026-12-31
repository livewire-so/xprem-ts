// Stage-3 pilot integration (throwaway glue, not a merge candidate).
//
// Composes the rulebook-edition pilot translations across package
// boundaries, with minimal glue standing in for the untranslated
// services/key-store/driver layers. Glue cost is measured separately
// from translation cost (docs/porting/stage3.md); nothing here is
// counted as a translated file.
//
//   1. Manifest read path: manifest_handler + bucketing + updates +
//      crypto, signed multipart/directive, rollout boundary in/out,
//      surf-refused stamp (extra.branchSurfingRefused + server-defined
//      header), against the stage-1 signing fixture keys.
//   2. Signing-key lifecycle: crypto seal/unseal with the AAD layout of
//      internal/keyStore (main key has no key-id segment, additional
//      keys do), pre-sign cache, rotation fallback to request-time
//      signing, fail-closed on unknown key / bad sealed blob.
//   3. Shared-DB publish/rollback: channel_postgres + rollout_postgres
//      executed SQL run against a real local Postgres over a schema
//      built from the upstream migration files for the tables these
//      repositories touch. The driver is a psql-session stub (textual
//      parameter literals, column text normalized to the pilot row
//      shapes); it proves SQL/schema/transaction behavior, not any
//      real driver's type mapping (D-4). Skipped with a stated reason
//      when no Postgres binaries are present.
//
// Run: node --test scripts/porting/pilot/integration.test.ts
//      bun test scripts/porting/pilot/integration.test.ts

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bucket, inBucket, updateSalt } from "./src/internal/rollout/bucketing.ts";
import {
  composeUpdateManifest,
  createNoUpdateAvailableDirective,
  createRollbackDirective,
  encodeNoUpdateAvailableDirective,
  encodeRollbackDirective,
  encodeUpdateManifest,
  type Update,
  type UpdateDeps,
  type UpdateManifest,
  type UpdateMetadata,
  type UpdateStoredMetadata,
} from "./src/internal/update/updates.ts";
import {
  createHash,
  parseRSAPublicKeyPEM,
  sealAESGCM,
  signRSASHA256,
  unsealAESGCM,
} from "./src/internal/crypto/crypto.ts";
import {
  ExpoProtocolError,
  ExpoProtocolHandler,
  type ManifestProtocolService,
  type ManifestRequestParams,
  type UpdateDecision,
} from "./src/internal/handlers/manifest_handler.ts";
import {
  PostgresChannelRepository,
  deleteChannelByName,
  getChannelBranchMapping,
  getChannelBranchSurfing,
  getChannelNamesByBranchName,
  getChannelsByAppId,
  getUpdatesByByBranchNameAndRuntimeVersion,
  insertChannel,
  updateChannelBranchSurfing,
  type ChannelPostgresDependencies,
  type QueryExecutor,
  type RequestContext,
} from "./src/internal/repository/channel_postgres.ts";
import {
  PostgresRolloutRepository,
  sqlClearUpdateRollout,
  sqlDeleteChannelRollout,
  sqlGetActiveRolloutUpdates,
  sqlGetChannelRollout,
  sqlGetChannelRolloutsByBranch,
  sqlInsertChannelRollout,
  sqlRepointChannelToRolloutBranch,
  sqlSetUpdateRolloutPercentage,
  sqlUpdateChannelRolloutPercentage,
  type RolloutEngine,
  type RolloutQueries,
} from "./src/internal/repository/rollout_postgres.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const enc = new TextEncoder();
const dec = new TextDecoder();

interface FixtureKey {
  keyId: string;
  privatePkcs1Pem: string;
  privatePkcs8Pem: string;
  publicSpkiPem: string;
}
const signingFx = JSON.parse(
  readFileSync(join(repoRoot, "scripts/judge/fixtures/signing.json"), "utf8"),
) as { keys: FixtureKey[] };
const mainKey = signingFx.keys.find((k) => k.keyId === "main")!;
const secondaryKey = signingFx.keys.find((k) => k.keyId === "secondary")!;

// ---------------------------------------------------------------------
// Glue: signing-key registry + pre-sign cache (stands in for keyStore +
// the protocol service's signContentBytes). AAD layout mirrors
// internal/keyStore: main key "<appId>|<half>", additional key
// "<appId>|<keyId>|<half>" (PORTING.md section 9 trap).
// ---------------------------------------------------------------------

const MAIN_KEY_ID = "main";

function sealedKeyAAD(appId: string, keyId: string, isPublic: boolean): Uint8Array {
  const half = isPublic ? "public" : "private";
  return enc.encode(keyId === MAIN_KEY_ID ? `${appId}|${half}` : `${appId}|${keyId}|${half}`);
}

class UnknownSigningKey extends Error {
  readonly code = "ErrUnknownSigningKey";
  constructor() {
    super("unknown or retired signing key");
    this.name = "UnknownSigningKey";
  }
}

interface StoredKey {
  sealedPublic: string;
  sealedPrivate: string;
}

class KeyRegistry {
  private readonly masterKey: Uint8Array;
  private readonly keys = new Map<string, StoredKey>();
  // Pre-sign cache: appId|keyFingerprint|contentHash -> signature,
  // the same key shape as the Go signature cache.
  private readonly signatureCache = new Map<string, string>();
  signCount = 0;

  constructor(masterKey: Uint8Array) {
    this.masterKey = masterKey;
  }

  async addKey(appId: string, keyId: string, publicPem: string, privatePem: string): Promise<void> {
    this.keys.set(`${appId}|${keyId}`, {
      sealedPublic: await sealAESGCM(enc.encode(publicPem), this.masterKey, sealedKeyAAD(appId, keyId, true)),
      sealedPrivate: await sealAESGCM(enc.encode(privatePem), this.masterKey, sealedKeyAAD(appId, keyId, false)),
    });
  }

  hasKey(appId: string, keyId: string): boolean {
    return this.keys.has(`${appId}|${keyId}`);
  }

  retireKey(appId: string, keyId: string): void {
    this.keys.delete(`${appId}|${keyId}`);
  }

  async privateKeyPem(appId: string, keyId: string): Promise<string> {
    const stored = this.keys.get(`${appId}|${keyId}`);
    if (!stored) throw new UnknownSigningKey();
    // Fail-closed: a blob that does not open under this app/key AAD
    // throws; there is no unsigned or main-key fallback.
    return dec.decode(await unsealAESGCM(stored.sealedPrivate, this.masterKey, sealedKeyAAD(appId, keyId, false)));
  }

  async publicKeyPem(appId: string, keyId: string): Promise<string> {
    const stored = this.keys.get(`${appId}|${keyId}`);
    if (!stored) throw new UnknownSigningKey();
    return dec.decode(await unsealAESGCM(stored.sealedPublic, this.masterKey, sealedKeyAAD(appId, keyId, true)));
  }

  // Publish-time pre-sign: fill the cache so the read path needs no
  // private key for fixed bodies.
  async preSign(appId: string, keyId: string, body: Uint8Array): Promise<string> {
    return this.sign(appId, keyId, body);
  }

  async sign(appId: string, keyId: string, body: Uint8Array): Promise<string> {
    if (keyId === "") return "";
    const privatePem = await this.privateKeyPem(appId, keyId);
    const fingerprint = await createHash(enc.encode(privatePem), "sha256", "hex");
    const contentHash = await createHash(body, "sha256", "hex");
    const cacheKey = `${appId}|${fingerprint}|${contentHash}`;
    const cached = this.signatureCache.get(cacheKey);
    if (cached !== undefined) return cached;
    this.signCount++;
    const signature = await signRSASHA256(body, privatePem);
    this.signatureCache.set(cacheKey, signature);
    return signature;
  }

  cachedSignatureCount(): number {
    return this.signatureCache.size;
  }
}

async function verifySignature(body: Uint8Array, signatureB64: string, publicPem: string): Promise<boolean> {
  const key = await parseRSAPublicKeyPEM(publicPem);
  const sig = Uint8Array.from(atob(signatureB64), (c) => c.charCodeAt(0));
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, body);
}

// ---------------------------------------------------------------------
// Glue: manifest protocol service (stands in for
// internal/services/expo_protocol_service.go + branch rules). Branch
// resolution order: surf request -> channel rollout -> default branch.
// ---------------------------------------------------------------------

interface BranchUpdate {
  update: Update;
  metadata: UpdateMetadata;
  stored: UpdateStoredMetadata;
  type: "normal" | "rollback";
  commitTime: string;
}

const APP_ID = "00000000-0000-4000-8000-000000000001";
const ROLLOUT_SALT = "3f6b2a90-7c1d-4e2a-9b0f-1a2b3c4d5e6f";

function surfBlockToken(branchName: string, updateId: string): string {
  const raw = branchName + "\x00" + updateId;
  return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

class ManifestService implements ManifestProtocolService {
  readonly registry: KeyRegistry;
  private readonly branches = new Map<string, BranchUpdate>();
  private readonly deps: UpdateDeps;
  defaultBranch = "main";
  rollout: { branch: string; percentage: number; salt: string } | null = null;
  surfEnabled = true;
  surfPattern = "*";
  // Fixed boundary: Go generates a random one; the judge normalizes it.
  private readonly boundary = "----integrationBoundary7MA4YWxkTrZu0gW";

  constructor(registry: KeyRegistry) {
    this.registry = registry;
    const cache = new Map<string, unknown>();
    this.deps = {
      getFile: async (_update, path) =>
        path === "expoConfig.json"
          ? { bytes: enc.encode('{"name":"integration"}'), createdAt: new Date(0) }
          : null,
      blobExists: async () => true,
      blobPromote: async () => {},
      cacheGet: (key) => cache.get(key),
      cacheSet: (key, value) => void cache.set(key, value),
      baseUrl: "https://updates.example.invalid",
    };
  }

  publish(branch: string, updateId: string, uuid: string, type: "normal" | "rollback" = "normal"): void {
    this.branches.set(branch, {
      update: { appId: APP_ID, branch, runtimeVersion: "1.0.0", updateId, updateUuid: uuid },
      metadata: {
        metadataJSON: {
          version: 0,
          bundler: "metro",
          fileMetadata: {
            android: { bundle: "bundles/android.js", assets: [] },
            ios: { bundle: "bundles/ios.js", assets: [] },
          },
        },
        createdAt: "2026-12-31T00:00:00.000Z",
        id: updateId,
        fingerprint: "fp",
      },
      stored: { platform: "ios", commitHash: "abc", updateUUID: uuid },
      type,
      commitTime: "2026-12-31T00:00:00.000Z",
    });
  }

  private surfMatches(branch: string): boolean {
    if (!this.surfEnabled) return false;
    const pattern = this.surfPattern;
    if (pattern === "*") return true;
    if (pattern.endsWith("*")) return branch.startsWith(pattern.slice(0, -1));
    return branch === pattern;
  }

  async resolveUpdateForDevice(params: ManifestRequestParams): Promise<UpdateDecision> {
    if (params.signingKeyId !== "" && !this.registry.hasKey(params.appId, params.signingKeyId)) {
      throw new ExpoProtocolError(406, "unknown or retired signing key");
    }
    const candidates: string[] = [];
    let blockedSurf: { branchName: string; token: string } | null = null;
    if (params.xpremBranch !== "" && this.surfMatches(params.xpremBranch)) {
      const target = this.branches.get(params.xpremBranch);
      const token = target ? surfBlockToken(params.xpremBranch, target.update.updateId) : "";
      const carried = params.surfBlockTokens.split(",").map((s) => s.trim());
      if (target && carried.includes(token)) {
        blockedSurf = { branchName: params.xpremBranch, token };
      } else {
        candidates.push(params.xpremBranch);
      }
    }
    if (this.rollout && (await inBucket(params.clientId, this.rollout.salt, this.rollout.percentage))) {
      candidates.push(this.rollout.branch);
    }
    candidates.push(this.defaultBranch);
    for (const branch of candidates) {
      const entry = this.branches.get(branch);
      if (!entry || entry.update.runtimeVersion !== params.runtimeVersion) continue;
      return {
        update: { updateId: entry.update.updateId },
        branchName: branch,
        updateType: entry.type === "normal" ? 0 : 1,
        blockedSurf,
      };
    }
    return { update: null, branchName: this.defaultBranch, updateType: 0, blockedSurf };
  }

  private entryFor(update: { updateId: string }): BranchUpdate {
    for (const entry of this.branches.values()) {
      if (entry.update.updateId === update.updateId) return entry;
    }
    throw new Error("unknown update " + update.updateId);
  }

  async manifestBytes(entry: BranchUpdate, platform: string, refusedBranch: string): Promise<Uint8Array> {
    const manifest: UpdateManifest = await composeUpdateManifest(
      entry.metadata,
      entry.update,
      entry.stored,
      {
        launchAsset: {
          hash: "launchhash",
          key: "launchkey",
          fileExtension: ".bundle",
          contentType: "application/javascript",
        },
        assets: [],
      },
      platform,
      this.deps,
    );
    if (refusedBranch !== "") manifest.extra.branchSurfingRefused = refusedBranch;
    return enc.encode(encodeUpdateManifest(manifest));
  }

  private async putRaw(
    params: ManifestRequestParams,
    headers: Headers,
    body: Uint8Array,
    fieldName: string,
  ): Promise<Response> {
    let signature: string;
    try {
      signature = await this.registry.sign(params.appId, params.signingKeyId, body);
    } catch (err) {
      if (err instanceof UnknownSigningKey) {
        return new Response(err.message + "\n", { status: 406, headers });
      }
      // Fail-closed: a signing failure is a 500, never an unsigned 200.
      return new Response("Error signing content\n", { status: 500, headers });
    }
    const partHeaders = [
      `Content-Disposition: form-data; name="${fieldName}"`,
      "Content-Type: application/json",
      "content-type: application/json; charset=utf-8",
      ...(signature !== "" ? [`expo-signature: sig="${signature}", keyid="${params.signingKeyId}"`] : []),
    ];
    const head = enc.encode(`--${this.boundary}\r\n${partHeaders.join("\r\n")}\r\n\r\n`);
    const tail = enc.encode(`\r\n--${this.boundary}--\r\n`);
    const payload = new Uint8Array(head.length + body.length + tail.length);
    payload.set(head, 0);
    payload.set(body, head.length);
    payload.set(tail, head.length + body.length);
    headers.set("expo-protocol-version", params.protocolVersion.toString());
    headers.set("expo-sfv-version", "0");
    headers.set("cache-control", "private, max-age=0");
    headers.set("content-type", `multipart/mixed; boundary=${this.boundary}`);
    return new Response(payload, { status: 200, headers });
  }

  async putUpdateInResponse(
    params: ManifestRequestParams,
    update: { updateId: string },
    refusedBranch: string,
    headers: Headers,
  ): Promise<Response> {
    const entry = this.entryFor(update);
    if (
      params.protocolVersion === 1n &&
      params.currentUpdateId !== "" &&
      params.currentUpdateId === entry.stored.updateUUID
    ) {
      return this.putNoUpdateAvailableInResponse(params, headers);
    }
    headers.set("expo-manifest-filters", `branch="${entry.update.branch}"`);
    return this.putRaw(params, headers, await this.manifestBytes(entry, params.platform, refusedBranch), "manifest");
  }

  async putRollbackInResponse(
    params: ManifestRequestParams,
    update: { updateId: string },
    headers: Headers,
  ): Promise<Response> {
    if (params.protocolVersion === 0n) {
      return new Response("Rollback not supported in protocol version 0\n", { status: 400, headers });
    }
    if (params.embeddedUpdateId === "") {
      return new Response("No embedded update id provided\n", { status: 400, headers });
    }
    if (params.currentUpdateId !== "" && params.currentUpdateId === params.embeddedUpdateId) {
      return this.putNoUpdateAvailableInResponse(params, headers);
    }
    const entry = this.entryFor(update);
    const body = enc.encode(encodeRollbackDirective(createRollbackDirective(entry.update, entry.commitTime)));
    return this.putRaw(params, headers, body, "directive");
  }

  async putNoUpdateAvailableInResponse(params: ManifestRequestParams, headers: Headers): Promise<Response> {
    if (params.protocolVersion === 0n) {
      return new Response("NoUpdateAvailable directive not available in protocol version 0\n", {
        status: 204,
        headers,
      });
    }
    const body = enc.encode(encodeNoUpdateAvailableDirective(createNoUpdateAvailableDirective()));
    return this.putRaw(params, headers, body, "directive");
  }
}

function manifestRequest(extra: Record<string, string> = {}): Request {
  return new Request("https://updates.example.invalid/manifest", {
    headers: {
      "expo-app-id": APP_ID,
      "expo-channel-name": "production",
      "expo-protocol-version": "1",
      "expo-platform": "ios",
      "expo-runtime-version": "1.0.0",
      "expo-expect-signature": 'sig, keyid="main"',
      ...extra,
    },
  });
}

async function partBody(response: Response): Promise<{ headers: string; body: Uint8Array }> {
  const text = dec.decode(new Uint8Array(await response.arrayBuffer()));
  const split = text.indexOf("\r\n\r\n");
  const end = text.lastIndexOf("\r\n--");
  return { headers: text.slice(0, split), body: enc.encode(text.slice(split + 4, end)) };
}

function signatureOf(partHeaders: string): string {
  const match = /expo-signature: sig="([^"]+)", keyid="([^"]+)"/.exec(partHeaders);
  assert.ok(match, "expo-signature part header present");
  return match[1]!;
}

async function makeService(): Promise<{ service: ManifestService; handler: ExpoProtocolHandler; registry: KeyRegistry }> {
  const registry = new KeyRegistry(enc.encode("0123456789abcdef0123456789abcdef"));
  await registry.addKey(APP_ID, "main", mainKey.publicSpkiPem, mainKey.privatePkcs1Pem);
  const service = new ManifestService(registry);
  service.publish("main", "17672256000001", "00000000-0000-4000-8000-000000000101");
  service.publish("next", "17672256000002", "00000000-0000-4000-8000-000000000102");
  service.publish("feature", "17672256000003", "00000000-0000-4000-8000-000000000103");
  const handler = new ExpoProtocolHandler(service, { newRequestId: () => "req-1" });
  return { service, handler, registry };
}

// ---------------------------------------------------------------------
// Integration 1: manifest read path
// ---------------------------------------------------------------------

test("integration 1: signed multipart manifest, pre-signed body served from cache", async () => {
  const { service, handler, registry } = await makeService();
  // Publish-time pre-sign of the fixed (update, platform) body.
  const entry = (service as unknown as { branches: Map<string, BranchUpdate> }).branches.get("main")!;
  const fixedBody = await service.manifestBytes(entry, "ios", "");
  await registry.preSign(APP_ID, "main", fixedBody);
  assert.equal(registry.signCount, 1);

  const response = await handler.handleManifest(manifestRequest({ "EAS-Client-ID": "device-1" }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, max-age=0");
  assert.equal(response.headers.get("expo-manifest-filters"), 'branch="main"');
  const { headers, body } = await partBody(response);
  assert.ok(headers.includes('Content-Disposition: form-data; name="manifest"'));
  assert.deepEqual(body, fixedBody);
  assert.ok(await verifySignature(body, signatureOf(headers), mainKey.publicSpkiPem));
  // Read path reused the pre-signed cache entry: no second signing.
  assert.equal(registry.signCount, 1);
  const manifest = JSON.parse(dec.decode(body)) as { id: string; extra: { branch: string } };
  assert.equal(manifest.id, "00000000-0000-4000-8000-000000000101");
  assert.equal(manifest.extra.branch, "main");
});

test("integration 1: rollout boundary in/out and empty client id", async () => {
  const { service, handler } = await makeService();
  service.rollout = { branch: "next", percentage: 50, salt: ROLLOUT_SALT };
  // Find boundary devices deterministically from the bucket function
  // itself, then assert the handler composition honors the same split.
  let inDevice = "";
  let outDevice = "";
  for (let i = 0; i < 10000 && (inDevice === "" || outDevice === ""); i++) {
    const id = "boundary-device-" + i;
    const value = await bucket(id, ROLLOUT_SALT);
    if (value < 0.5 && value > 0.49 && inDevice === "") inDevice = id;
    if (value >= 0.5 && value < 0.51 && outDevice === "") outDevice = id;
  }
  assert.ok(inDevice !== "" && outDevice !== "", "boundary devices found within 1% of threshold");

  const branchOf = async (clientId: string): Promise<string> => {
    const response = await handler.handleManifest(manifestRequest({ "EAS-Client-ID": clientId }));
    assert.equal(response.status, 200);
    const { body } = await partBody(response);
    return (JSON.parse(dec.decode(body)) as { extra: { branch: string } }).extra.branch;
  };
  assert.equal(await branchOf(inDevice), "next");
  assert.equal(await branchOf(outDevice), "main");
  // Empty client id buckets to 1.0: never inside a rollout.
  assert.equal(await branchOf(""), "main");
  // Per-update salt composition stays disjoint from the channel salt.
  assert.notEqual(
    await bucket(inDevice, updateSalt(APP_ID, "next", "1.0.0", "17672256000002")),
    await bucket(inDevice, ROLLOUT_SALT),
  );
});

test("integration 1: surf honoured, surf refused stamp is signed and not cached into the fixed body", async () => {
  const { handler, registry } = await makeService();
  const honoured = await handler.handleManifest(
    manifestRequest({ "EAS-Client-ID": "device-1", "xprem-branch": "feature" }),
  );
  assert.equal(honoured.status, 200);
  const honouredPart = await partBody(honoured);
  assert.equal(
    (JSON.parse(dec.decode(honouredPart.body)) as { extra: { branch: string } }).extra.branch,
    "feature",
  );

  const token = surfBlockToken("feature", "17672256000003");
  const refused = await handler.handleManifest(
    manifestRequest({
      "EAS-Client-ID": "device-1",
      "xprem-branch": "feature",
      "xprem-surf-blocked": token,
    }),
  );
  assert.equal(refused.status, 200);
  // Server-defined header carries the verdict back to the device.
  assert.ok((refused.headers.get("expo-server-defined-headers") ?? "").includes(token));
  const refusedPart = await partBody(refused);
  const manifest = JSON.parse(dec.decode(refusedPart.body)) as {
    extra: { branch: string; branchSurfingRefused?: string };
  };
  assert.equal(manifest.extra.branch, "main");
  assert.equal(manifest.extra.branchSurfingRefused, "feature");
  // The stamped variant is a distinct signed body.
  assert.ok(await verifySignature(refusedPart.body, signatureOf(refusedPart.headers), mainKey.publicSpkiPem));
  assert.ok(registry.cachedSignatureCount() >= 2);

  // A later plain poll serves the unstamped fixed body again.
  const plain = await handler.handleManifest(manifestRequest({ "EAS-Client-ID": "device-1" }));
  const plainPart = await partBody(plain);
  assert.equal(
    (JSON.parse(dec.decode(plainPart.body)) as { extra: { branchSurfingRefused?: string } }).extra
      .branchSurfingRefused,
    undefined,
  );
});

test("integration 1: directives (noUpdateAvailable, rollback) are signed multipart", async () => {
  const { service, handler } = await makeService();
  const upToDate = await handler.handleManifest(
    manifestRequest({
      "EAS-Client-ID": "device-1",
      "expo-current-update-id": "00000000-0000-4000-8000-000000000101",
    }),
  );
  assert.equal(upToDate.status, 200);
  const directive = await partBody(upToDate);
  assert.ok(directive.headers.includes('name="directive"'));
  assert.equal(dec.decode(directive.body), '{"type":"noUpdateAvailable"}');
  assert.ok(await verifySignature(directive.body, signatureOf(directive.headers), mainKey.publicSpkiPem));

  service.publish("main", "17672256000009", "00000000-0000-4000-8000-000000000109", "rollback");
  const rollback = await handler.handleManifest(
    manifestRequest({
      "EAS-Client-ID": "device-1",
      "expo-current-update-id": "00000000-0000-4000-8000-000000000101",
      "expo-embedded-update-id": "00000000-0000-4000-8000-000000000100",
    }),
  );
  assert.equal(rollback.status, 200);
  const rollbackPart = await partBody(rollback);
  assert.equal(
    dec.decode(rollbackPart.body),
    '{"type":"rollBackToEmbedded","parameters":{"commitTime":"2026-12-31T00:00:00.000Z"}}',
  );
  assert.ok(await verifySignature(rollbackPart.body, signatureOf(rollbackPart.headers), mainKey.publicSpkiPem));
});

// ---------------------------------------------------------------------
// Integration 2: signing-key lifecycle
// ---------------------------------------------------------------------

test("integration 2: sealed AAD main vs additional, cross-context blobs refuse to open", async () => {
  const registry = new KeyRegistry(enc.encode("0123456789abcdef0123456789abcdef"));
  await registry.addKey(APP_ID, "main", mainKey.publicSpkiPem, mainKey.privatePkcs1Pem);
  await registry.addKey(APP_ID, "secondary", secondaryKey.publicSpkiPem, secondaryKey.privatePkcs8Pem);
  assert.equal(await registry.privateKeyPem(APP_ID, "main"), mainKey.privatePkcs1Pem);
  assert.equal(await registry.privateKeyPem(APP_ID, "secondary"), secondaryKey.privatePkcs8Pem);

  // A main-key blob sealed with the additional-key AAD shape (the
  // "fixed" format) must not open as main, and vice versa: the AAD
  // asymmetry is load-bearing for existing blobs.
  const master = enc.encode("0123456789abcdef0123456789abcdef");
  const wrongShape = await sealAESGCM(
    enc.encode(mainKey.privatePkcs1Pem),
    master,
    enc.encode(`${APP_ID}|main|private`),
  );
  await assert.rejects(unsealAESGCM(wrongShape, master, sealedKeyAAD(APP_ID, "main", false)));
  // Wrong app, wrong half, wrong key id all refuse.
  const sealed = await sealAESGCM(enc.encode("pem"), master, sealedKeyAAD(APP_ID, "secondary", false));
  await assert.rejects(unsealAESGCM(sealed, master, sealedKeyAAD("other-app", "secondary", false)));
  await assert.rejects(unsealAESGCM(sealed, master, sealedKeyAAD(APP_ID, "secondary", true)));
  await assert.rejects(unsealAESGCM(sealed, master, sealedKeyAAD(APP_ID, "main", false)));
});

test("integration 2: rotation fallback signs at request time; unknown/retired key fails closed", async () => {
  const { service, handler, registry } = await makeService();
  // Rotate: add the secondary key after publish. Nothing was
  // pre-signed under it, so the read path must sign dynamically.
  await registry.addKey(APP_ID, "secondary", secondaryKey.publicSpkiPem, secondaryKey.privatePkcs8Pem);
  const rotated = await handler.handleManifest(
    manifestRequest({ "EAS-Client-ID": "device-1", "expo-expect-signature": 'sig, keyid="secondary"' }),
  );
  assert.equal(rotated.status, 200);
  const rotatedPart = await partBody(rotated);
  assert.ok(rotatedPart.headers.includes('keyid="secondary"'));
  assert.ok(await verifySignature(rotatedPart.body, signatureOf(rotatedPart.headers), secondaryKey.publicSpkiPem));
  assert.ok(!(await verifySignature(rotatedPart.body, signatureOf(rotatedPart.headers), mainKey.publicSpkiPem)));

  // Unknown key id: 406, no manifest body, no main-key fallback.
  const unknown = await handler.handleManifest(
    manifestRequest({ "EAS-Client-ID": "device-1", "expo-expect-signature": 'sig, keyid="retired-2099"' }),
  );
  assert.equal(unknown.status, 406);
  assert.ok(!(await unknown.text()).includes("launchAsset"));

  // Retire the secondary key: the same request now fails closed too.
  registry.retireKey(APP_ID, "secondary");
  const retired = await handler.handleManifest(
    manifestRequest({ "EAS-Client-ID": "device-1", "expo-expect-signature": 'sig, keyid="secondary"' }),
  );
  assert.equal(retired.status, 406);

  // Corrupt sealed blob under a known key id: 500, never unsigned 200.
  const internals = registry as unknown as { keys: Map<string, StoredKey> };
  const stored = internals.keys.get(`${APP_ID}|main`)!;
  internals.keys.set(`${APP_ID}|main`, { ...stored, sealedPrivate: stored.sealedPublic });
  // The signature cache would mask the corruption for a fixed body;
  // clear it to prove the signing path itself fails closed.
  (registry as unknown as { signatureCache: Map<string, string> }).signatureCache.clear();
  const corrupt = await handler.handleManifest(manifestRequest({ "EAS-Client-ID": "device-1" }));
  assert.equal(corrupt.status, 500);
  assert.ok(!(await corrupt.text()).includes("launchAsset"));
  void service;
});

// ---------------------------------------------------------------------
// Integration 3: shared-DB publish/rollback on real Postgres
// ---------------------------------------------------------------------

function pgBinDir(): string | null {
  const candidates = ["/usr/lib/postgresql/16/bin", "/usr/lib/postgresql/15/bin", "/usr/local/bin", "/usr/bin"];
  for (const dir of candidates) {
    if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "psql"))) return dir;
  }
  return null;
}

// Minimal psql session driver stub: one pinned connection, textual
// parameter literals (test constants only), VERBOSITY verbose so
// SQLSTATE is parseable, column text normalized to pilot row shapes.
class PsqlSession {
  private readonly proc: ChildProcess;
  private buffer = "";
  private stderrBuffer = "";
  private waiters: Array<() => void> = [];

  constructor(binDir: string, socketDir: string, port: number, db: string) {
    this.proc = spawn(
      join(binDir, "psql"),
      ["-h", socketDir, "-p", String(port), "-U", "postgres", "-d", db, "-At", "-F", "\t", "-P", "null=<NULL>"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    this.proc.stdout!.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString();
      this.wake();
    });
    this.proc.stderr!.on("data", (chunk: Buffer) => {
      this.stderrBuffer += chunk.toString();
      this.wake();
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  async query(sql: string): Promise<{ rows: string[][]; tag: string }> {
    const marker = "__integration_done__";
    this.buffer = "";
    this.stderrBuffer = "";
    const statement = sql.startsWith("\\") ? sql : sql.replace(/;\s*$/, "") + ";";
    this.proc.stdin!.write(statement + "\n\\echo " + marker + "\n");
    const deadline = Date.now() + 30000;
    while (!this.buffer.includes(marker)) {
      if (Date.now() > deadline) throw new Error("psql query timed out: " + sql.slice(0, 80));
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    const out = this.buffer.slice(0, this.buffer.indexOf(marker));
    const err = this.stderrBuffer;
    if (err.includes("ERROR:")) {
      const codeMatch = /ERROR:\s+([0-9A-Z]{5}):/.exec(err);
      const error = new Error(err.trim().split("\n")[0]) as Error & { code?: string };
      if (codeMatch) error.code = codeMatch[1];
      throw error;
    }
    const lines = out.split("\n").filter((line) => line !== "");
    let tag = "";
    const rows: string[][] = [];
    for (const line of lines) {
      if (/^(INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK)\b/.test(line) && !line.includes("\t")) {
        tag = line;
      } else {
        rows.push(line.split("\t"));
      }
    }
    return { rows, tag };
  }

  close(): void {
    this.proc.stdin!.end();
    this.proc.kill();
  }
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "bigint" || typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function bind(sql: string, params: unknown[]): string {
  // Replace highest placeholders first so $1 does not eat $10's prefix.
  let out = sql;
  for (let i = params.length; i >= 1; i--) {
    out = out.replaceAll("$" + i, literal(params[i - 1]));
  }
  return out;
}

function rowsAffected(tag: string): bigint {
  const match = /(\d+)$/.exec(tag.trim());
  return match ? BigInt(match[1]!) : 0n;
}

// timestamptz text from psql ("2026-12-31 21:00:00.123456+00") to the
// RFC3339Nano-ish text the pilot row shapes carry. This normalization
// is the driver type-parser stub's job (D-13), not the SQL's.
function timestamptzText(value: string): string | null {
  if (value === "<NULL>") return null;
  return value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
}

function nullable(value: string): string | null {
  return value === "<NULL>" ? null : value;
}

test("integration 3: channel/rollout repositories on real Postgres (Go schema)", async (t) => {
  const binDir = pgBinDir();
  if (binDir === null) {
    t.skip("no local Postgres binaries (initdb/psql) in this environment");
    return;
  }
  const workDir = mkdtempSync(join(tmpdir(), "xprem-integration-pg-"));
  const dataDir = join(workDir, "data");
  const port = 55400 + (process.pid % 400);
  let session: PsqlSession | null = null;
  // initdb/postgres refuse to run as root; drop to the postgres user.
  const asPg: string[] =
    typeof process.getuid === "function" && process.getuid() === 0 ? ["runuser", "-u", "postgres", "--"] : [];
  const pgExec = (bin: string, args: string[]) =>
    execFileSync(asPg[0] ?? join(binDir, bin), asPg.length ? [...asPg.slice(1), join(binDir, bin), ...args] : args, {
      stdio: "pipe",
    });
  try {
    if (asPg.length) {
      const uid = Number(execFileSync("id", ["-u", "postgres"], { encoding: "utf8" }).trim());
      const gid = Number(execFileSync("id", ["-g", "postgres"], { encoding: "utf8" }).trim());
      chownSync(workDir, uid, gid);
    }
    pgExec("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust"]);
    pgExec("pg_ctl", ["-D", dataDir, "-o", `-k ${workDir} -p ${port} -c listen_addresses=''`, "-l", join(workDir, "log"), "start"]);
    session = new PsqlSession(binDir, workDir, port, "postgres");
    await session.query("\\set VERBOSITY verbose");
    await session.query("SET timezone = 'UTC'");

    // Schema: upstream migration files for the tables these
    // repositories touch, Up sections only, in migration order. The
    // full 57-migration chain needs the Go goose runner (Go
    // migrations included); that remains a stage-4/CI gate.
    const migrationFiles = [
      "20260521183047_init.sql",
      "20260719000000_progressive_rollouts.sql",
      "20260724120000_publish_group.sql",
      "20260802120000_channel_branch_surfing.sql",
      "20260803120000_branch_surfing_pattern_default.sql",
      "20261208120000_app_signing_keys.sql",
    ];
    for (const file of migrationFiles) {
      const raw = readFileSync(join(repoRoot, "internal/database/postgres/migrations", file), "utf8");
      const up = raw.split(/-- \+goose Down/)[0]!
        .replaceAll("-- +goose Up", "")
        .replaceAll("-- +goose StatementBegin", "")
        .replaceAll("-- +goose StatementEnd", "");
      await session.query(up);
    }

    const run = async (sql: string, params: unknown[]) => session!.query(bind(sql, params));

    // Seed the publish state the way the Go side would have written it:
    // app, two branches, runtime version, checked updates on both.
    await run("INSERT INTO apps (id, name) VALUES ($1, $2)", [APP_ID, "integration"]);
    const branchMain = BigInt((await run("INSERT INTO branches (app_id, name) VALUES ($1, $2) RETURNING id", [APP_ID, "main"])).rows[0]![0]!);
    const branchNext = BigInt((await run("INSERT INTO branches (app_id, name) VALUES ($1, $2) RETURNING id", [APP_ID, "next"])).rows[0]![0]!);
    const rtv = BigInt((await run("INSERT INTO runtime_versions (app_id, version) VALUES ($1, $2) RETURNING id", [APP_ID, "1.0.0"])).rows[0]![0]!);
    await run(
      "INSERT INTO updates (id, update_uuid, branch_id, runtime_version_id, update_type, commit_hash, platform, checked_at) VALUES ($1, $2, $3, $4, 0, 'c1', 'ios', CURRENT_TIMESTAMP)",
      [17672256000001n, "00000000-0000-4000-8000-000000000101", branchMain, rtv],
    );
    await run(
      "INSERT INTO updates (id, update_uuid, branch_id, runtime_version_id, update_type, commit_hash, platform, checked_at) VALUES ($1, $2, $3, $4, 0, 'c2', 'ios', CURRENT_TIMESTAMP)",
      [17672256000002n, "00000000-0000-4000-8000-000000000102", branchNext, rtv],
    );

    // Channel repository over the psql driver stub.
    const errNoRows = new Error("no rows in result set");
    const deps: ChannelPostgresDependencies = {
      toPgUuid: (id) =>
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : null,
      isUniqueViolation: (err) =>
        typeof err === "object" && err !== null && "code" in err && err.code === "23505",
      errNoRows,
      errorsIs: (err, target) => err === target,
      wrapError: (message, cause) => {
        const error = new Error(message) as Error & { code: string; causes: unknown[] };
        error.code = "Errorf";
        error.causes = [cause];
        return error;
      },
      errResourceAlreadyExists: (resource, identifier) => {
        const error = new Error(
          `cannot create ${resource}: a resource with identifier "${identifier}" already exists.`,
        ) as Error & { code: "ErrResourceAlreadyExists"; causes: unknown[]; resource: string; identifier: string };
        error.code = "ErrResourceAlreadyExists";
        error.causes = [];
        error.resource = resource;
        error.identifier = identifier;
        return error;
      },
      errResourceNotFound: (resource, identifier) => {
        const error = new Error(`${resource} "${identifier}" not found`) as Error & {
          code: "ErrResourceNotFound";
          causes: unknown[];
          resource: string;
          identifier: string;
        };
        error.code = "ErrResourceNotFound";
        error.causes = [];
        error.resource = resource;
        error.identifier = identifier;
        return error;
      },
      branchUpdateState: (runtimeVersion, commitHash, createdAt, rolloutPercentage) =>
        runtimeVersion === null
          ? null
          : {
              runtimeVersion,
              commitHash: commitHash ?? "",
              createdAt: createdAt ?? "",
              rolloutPercentage: rolloutPercentage === null ? null : BigInt(rolloutPercentage),
            },
    };
    const executor: QueryExecutor = {
      async execute(_ctx, sql, params) {
        const { rows, tag } = await run(sql, params as unknown[]);
        switch (sql) {
          case insertChannel:
            return BigInt(rows[0]![0]!) as never;
          case deleteChannelByName:
          case updateChannelBranchSurfing:
            return rowsAffected(tag) as never;
          case getChannelNamesByBranchName:
            return rows.map((row) => row[0]!) as never;
          case getChannelsByAppId:
            return rows.map((row) => ({
              id: BigInt(row[0]!),
              appId: nullable(row[1]!),
              branchId: nullable(row[2]!) === null ? null : BigInt(row[2]!),
              name: row[3]!,
              createdAt: timestamptzText(row[4]!),
              branchSurfingEnabled: row[5] === "t",
              branchSurfingPattern: row[6]!,
              branchName: nullable(row[7]!),
              rolloutId: nullable(row[8]!),
              rolloutBranchName: nullable(row[9]!),
              rolloutPercentage: nullable(row[10]!) === null ? null : Number(row[10]),
              rolloutCreatedAt: timestamptzText(row[11]!),
              rolloutUpdatedAt: timestamptzText(row[12]!),
              branchCurrentRuntimeVersion: nullable(row[13]!),
              branchCurrentCommitHash: nullable(row[14]!),
              branchCurrentUpdateCreatedAt: timestamptzText(row[15]!),
              branchCurrentRolloutPercentage: nullable(row[16]!) === null ? null : Number(row[16]),
              rolloutBranchCurrentRuntimeVersion: nullable(row[17]!),
              rolloutBranchCurrentCommitHash: nullable(row[18]!),
              rolloutBranchCurrentUpdateCreatedAt: timestamptzText(row[19]!),
              rolloutBranchCurrentRolloutPercentage: nullable(row[20]!) === null ? null : Number(row[20]),
            })) as never;
          case getChannelBranchSurfing:
            if (rows.length === 0) throw errNoRows;
            return { branchSurfingEnabled: rows[0]![0] === "t", branchSurfingPattern: rows[0]![1]! } as never;
          case getUpdatesByByBranchNameAndRuntimeVersion:
            return rows.map((row) => ({
              id: BigInt(row[0]!),
              updateUuid: nullable(row[1]!),
              updateType: Number(row[2]),
              createdAt: timestamptzText(row[3]!),
              commitHash: row[4]!,
              platform: row[5]!,
              message: nullable(row[6]!),
              checkedAt: timestamptzText(row[7]!),
              rolloutPercentage: nullable(row[8]!) === null ? null : Number(row[8]),
              controlUpdateId: nullable(row[9]!) === null ? null : BigInt(row[9]!),
              publishGroup: nullable(row[10]!),
            })) as never;
          case getChannelBranchMapping:
            if (rows.length === 0) throw errNoRows;
            return {
              id: BigInt(rows[0]![0]!),
              branchName: rows[0]![1]!,
              rolloutId: nullable(rows[0]![2]!),
              rolloutBranchName: nullable(rows[0]![3]!),
              rolloutPercentage: nullable(rows[0]![4]!) === null ? null : Number(rows[0]![4]),
            } as never;
          default:
            throw new Error("unhandled channel SQL in driver stub");
        }
      },
    };
    const channels = new PostgresChannelRepository(executor, deps);
    const ctx: RequestContext = { signal: new AbortController().signal };

    const channelId = await channels.insertChannel(ctx, APP_ID, branchMain, "production");
    assert.ok(channelId > 0n);
    // Unique violation maps to the domain error, on the real constraint.
    await assert.rejects(channels.insertChannel(ctx, APP_ID, branchMain, "production"), /already exists/);
    assert.deepEqual(await channels.getChannelNameByBranchName(ctx, APP_ID, "main"), ["production"]);
    const mapping = await channels.getChannelBranchMapping(ctx, APP_ID, "production");
    assert.equal(mapping?.branchName, "main");
    assert.equal(mapping?.rollout, null);
    assert.equal(await channels.getChannelBranchMapping(ctx, APP_ID, "missing"), null);
    // Malformed app id binds NULL (pgtype zero), matching nothing.
    assert.equal(await channels.getChannelBranchMapping(ctx, "not-a-uuid", "production"), null);
    await channels.setBranchSurfing(ctx, APP_ID, "production", { enabled: true, pattern: "feature-*" });
    assert.deepEqual(await channels.getBranchSurfing(ctx, APP_ID, "production"), {
      enabled: true,
      pattern: "feature-*",
    });
    const updates = await channels.getUpdatesByRunTimeVersionAndBranchName(ctx, APP_ID, "1.0.0", "main");
    assert.equal(updates?.length, 1);
    assert.equal(updates?.[0]?.id, 17672256000001n);

    // Rollout repository over the same connection; withTx pins it.
    const rolloutQueries = (inTx: boolean): RolloutQueries => ({
      async insertChannelRollout(arg) {
        const { tag } = await run(sqlInsertChannelRollout, [arg.id, arg.percentage, arg.appId, arg.name, arg.name2]);
        return rowsAffected(tag);
      },
      async getChannelRollout(arg) {
        const { rows } = await run(sqlGetChannelRollout, [arg.appId, arg.name]);
        if (rows.length === 0) return null;
        const row = rows[0]!;
        return {
          id: row[0]!,
          channelName: row[2]!,
          defaultBranchName: row[3]!,
          rolloutBranchName: row[4]!,
          percentage: Number(row[5]),
          createdAt: new Date(timestamptzText(row[6]!)!),
          updatedAt: new Date(timestamptzText(row[7]!)!),
        };
      },
      async updateChannelRolloutPercentage(arg) {
        const { tag } = await run(sqlUpdateChannelRolloutPercentage, [arg.percentage, arg.appId, arg.name]);
        return rowsAffected(tag);
      },
      async deleteChannelRollout(arg) {
        const { tag } = await run(sqlDeleteChannelRollout, [arg.appId, arg.name]);
        return rowsAffected(tag);
      },
      async repointChannelToRolloutBranch(arg) {
        const { tag } = await run(sqlRepointChannelToRolloutBranch, [arg.appId, arg.name]);
        return rowsAffected(tag);
      },
      async getChannelRolloutsByBranch(arg) {
        const { rows } = await run(sqlGetChannelRolloutsByBranch, [arg.appId, arg.name]);
        return rows.map((row) => row[0]!);
      },
      async getActiveRolloutUpdates(arg) {
        const { rows } = await run(sqlGetActiveRolloutUpdates, [arg.appId, arg.name, arg.version]);
        return rows.map((row) => ({
          id: BigInt(row[0]!),
          platform: row[1]!,
          rolloutPercentage: nullable(row[2]!) === null ? null : Number(row[2]),
          controlUpdateId: nullable(row[3]!) === null ? null : BigInt(row[3]!),
          createdAt: new Date(timestamptzText(row[4]!)!),
        }));
      },
      async setUpdateRolloutPercentage(arg) {
        const { tag } = await run(sqlSetUpdateRolloutPercentage, [arg.appId, arg.name, arg.version, arg.rolloutPercentage]);
        return rowsAffected(tag);
      },
      async clearUpdateRollout(arg) {
        const { tag } = await run(sqlClearUpdateRollout, [arg.appId, arg.name, arg.version]);
        return rowsAffected(tag);
      },
      // Marker so the tx variant is distinguishable in failures.
      ...(inTx ? {} : {}),
    });
    const engine: RolloutEngine = {
      queries: rolloutQueries(false),
      async withTx(fn) {
        await session!.query("BEGIN");
        try {
          const result = await fn(rolloutQueries(true));
          await session!.query("COMMIT");
          return result;
        } catch (err) {
          await session!.query("ROLLBACK");
          throw err;
        }
      },
    };
    const rollouts = new PostgresRolloutRepository(engine);

    // Publish a channel rollout from TS; read it back through both
    // repositories (the shared-DB read shape).
    assert.equal(await rollouts.createChannelRollout(ROLLOUT_SALT, APP_ID, "production", "next", 50), 1n);
    const active = await rollouts.getChannelRollout(APP_ID, "production");
    assert.equal(active?.id, ROLLOUT_SALT);
    assert.equal(active?.defaultBranchName, "main");
    assert.equal(active?.rolloutBranchName, "next");
    assert.equal(active?.percentage, 50);
    await assert.rejects(
      rollouts.createChannelRollout("3f6b2a90-7c1d-4e2a-9b0f-1a2b3c4d5e70", APP_ID, "production", "next", 10),
      /already exists/,
    );
    const withRollout = await channels.getChannels(ctx, APP_ID);
    assert.equal(withRollout[0]?.rollout?.rolloutBranchName, "next");
    assert.equal(withRollout[0]?.rollout?.percentage, 50n);
    assert.equal(withRollout[0]?.branchCurrentUpdate?.commitHash, "c1");
    assert.equal(withRollout[0]?.rolloutBranchCurrentUpdate?.commitHash, "c2");
    assert.deepEqual(await rollouts.getChannelRolloutsByBranch(APP_ID, "next"), ["production"]);
    assert.equal(await rollouts.updateChannelRolloutPercentage(APP_ID, "production", 75), 1n);
    assert.equal((await rollouts.getChannelRollout(APP_ID, "production"))?.percentage, 75);

    // Transaction atomicity: a failure after the repoint inside withTx
    // rolls the channel mapping back; the rollout row survives.
    await assert.rejects(
      engine.withTx(async (q) => {
        const rows = await q.repointChannelToRolloutBranch({ appId: APP_ID, name: "production" });
        assert.equal(rows, 1n);
        throw new Error("injected failure after repoint");
      }),
      /injected failure/,
    );
    assert.equal((await channels.getChannelBranchMapping(ctx, APP_ID, "production"))?.branchName, "main");
    assert.ok(await rollouts.getChannelRollout(APP_ID, "production"));

    // Promote for real: repoint + delete commit together.
    assert.equal(await rollouts.promoteChannelRollout(APP_ID, "production"), 1n);
    assert.equal((await channels.getChannelBranchMapping(ctx, APP_ID, "production"))?.branchName, "next");
    assert.equal(await rollouts.getChannelRollout(APP_ID, "production"), null);
    // Promote with no active rollout is the empty-transaction commit.
    assert.equal(await rollouts.promoteChannelRollout(APP_ID, "production"), 0n);

    // Rollback path: re-create a rollout back to main, then discard it
    // (delete) without repointing.
    assert.equal(
      await rollouts.createChannelRollout("3f6b2a90-7c1d-4e2a-9b0f-1a2b3c4d5e71", APP_ID, "production", "main", 25),
      1n,
    );
    assert.equal(await rollouts.deleteChannelRollout(APP_ID, "production"), 1n);
    assert.equal((await channels.getChannelBranchMapping(ctx, APP_ID, "production"))?.branchName, "next");

    // Per-update rollout rows: seed one the Go way, then TS
    // increase/clear against the monotonic guard in the SQL.
    await run(
      "UPDATE updates SET rollout_percentage = 10, control_update_id = NULL WHERE branch_id = $1 AND id = $2",
      [branchNext, 17672256000002n],
    );
    const activeUpdates = await rollouts.getActiveRolloutUpdates(APP_ID, "next", "1.0.0");
    assert.equal(activeUpdates.length, 1);
    assert.equal(activeUpdates[0]?.percentage, 10);
    assert.equal(await rollouts.setUpdateRolloutPercentage(APP_ID, "next", "1.0.0", 5), 0n); // not an increase
    assert.equal(await rollouts.setUpdateRolloutPercentage(APP_ID, "next", "1.0.0", 60), 1n);
    assert.equal((await rollouts.getActiveRolloutUpdates(APP_ID, "next", "1.0.0"))[0]?.percentage, 60);
    assert.equal(await rollouts.clearUpdateRollout(APP_ID, "next", "1.0.0"), 1n);
    assert.equal((await rollouts.getActiveRolloutUpdates(APP_ID, "next", "1.0.0")).length, 0);

    await channels.deleteChannel(ctx, "production", APP_ID);
    assert.equal(await channels.getChannelBranchMapping(ctx, APP_ID, "production"), null);
  } finally {
    session?.close();
    try {
      pgExec("pg_ctl", ["-D", dataDir, "-m", "immediate", "stop"]);
    } catch {
      // Server may never have started; cleanup continues either way.
    }
    rmSync(workDir, { recursive: true, force: true });
  }
});
