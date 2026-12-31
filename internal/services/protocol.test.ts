// Stage-5 services shard tests: expo protocol multipart bytes,
// signature header, fail-closed signing.

import assert from "node:assert/strict";
import test from "node:test";

import {
  AppConfig,
  KeysConfig,
  keysModeEnvironment,
} from "../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { generateRSAKeyPair } from "../crypto/crypto.ts";
import { base64StdEncode } from "../gostd/encoding_base64.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import type { AppRepository } from "./app_service.ts";
import { defaultBranchRules } from "./branch_rules.ts";
import {
  acceptsBsDiff,
  createMultipartResponse,
  ExpoProtocolService,
  formatCommitTime,
  httpError,
  ManifestRequestParams,
} from "./expo_protocol_service.ts";
import { PatchCache } from "./patch_cache.ts";
import {
  backgroundContext,
  initServicesDeps,
  resetServicesDepsForTest,
} from "./request_context.ts";
import type { BlobStore, PatchStore } from "./storage.ts";
import type { ChannelRepository } from "./channel_service.ts";
import { ChannelResolution, Update } from "../types/types.ts";
import { resetCacheForTest } from "../cache/cache.ts";
import { ClientUpdateResolution } from "./update_service.ts";
import { ManifestResponseEntry } from "./update_service.ts";
import type { UpdateRepository, UpdateService } from "./update_service.ts";

function setup(): void {
  resetConfigForTest();
  initConfigDefaults(() => "");
  resetServicesDepsForTest();
  initServicesDeps({
    log: () => {},
    print: () => {},
    // Deterministic boundary: 30 bytes of 0xab.
    randomBytes: (length) => new Uint8Array(length).fill(0xab),
  });
}

test("multipart body is Go-shaped with sorted headers", () => {
  setup();
  const { boundary, body } = createMultipartResponse(
    [
      ["Content-Type", "application/json"],
      ["Content-Disposition", 'form-data; name="manifest"'],
      ["Content-Type", "application/json; charset=utf-8"],
    ],
    utf8Bytes('{"id":"x"}'),
  );
  assert.equal(boundary, "ab".repeat(30));
  const text = new TextDecoder().decode(body);
  assert.equal(
    text,
    "--" + boundary + "\r\n" +
      'Content-Disposition: form-data; name="manifest"\r\n' +
      "Content-Type: application/json\r\n" +
      "Content-Type: application/json; charset=utf-8\r\n" +
      "\r\n" +
      '{"id":"x"}' +
      "\r\n--" + boundary + "--\r\n",
  );
});

test("httpError shape and 204", async () => {
  const err = httpError("nope", 406);
  assert.equal(err.status, 406);
  assert.equal(await err.text(), "nope\n");
  assert.equal(err.headers.get("x-content-type-options"), "nosniff");
  const empty = httpError("gone", 204);
  assert.equal(empty.status, 204);
  assert.equal(await empty.text(), "");
  // Go sets both headers before WriteHeader even for 204.
  assert.equal(empty.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(empty.headers.get("x-content-type-options"), "nosniff");
});

test("acceptsBsDiff token parsing", () => {
  assert.ok(acceptsBsDiff("bsdiff"));
  assert.ok(acceptsBsDiff("gzip, bsdiff;q=1.0"));
  assert.ok(acceptsBsDiff("BSDIFF"));
  assert.ok(!acceptsBsDiff("gzip, br"));
  assert.ok(!acceptsBsDiff(""));
});

test("formatCommitTime", () => {
  assert.equal(formatCommitTime(0n), "1970-01-01T00:00:00.000Z");
  assert.equal(
    formatCommitTime(1767323045123n * 1_000_000n),
    "2026-01-02T03:04:05.123Z",
  );
});

async function protocolService(app: AppConfig): Promise<ExpoProtocolService> {
  const appRepo = {
    async getAppById(): Promise<AppConfig> {
      return app;
    },
  } as unknown as AppRepository;
  const never = new Proxy(
    {},
    {
      get() {
        throw new Error("unexpected dependency call");
      },
    },
  );
  const patchStore = never as PatchStore;
  return new ExpoProtocolService(
    appRepo,
    never as ChannelRepository,
    never as UpdateRepository,
    never as UpdateService,
    defaultBranchRules(),
    never as BlobStore,
    patchStore,
    new PatchCache(patchStore, 1024n),
  );
}

test("signed manifest response carries Expo-Signature over exact bytes", async () => {
  setup();
  const [publicKey, privateKey] = await generateRSAKeyPair();
  const app = new AppConfig({
    id: "app-1",
    name: "app",
    keys: new KeysConfig({
      mode: keysModeEnvironment,
      publicB64: base64StdEncode(utf8Bytes(publicKey)),
      privateB64: base64StdEncode(utf8Bytes(privateKey)),
    }),
  });
  const service = await protocolService(app);
  const content = utf8Bytes('{"id":"manifest-1"}');
  const response = await service.putResponse(
    backgroundContext(),
    new ManifestRequestParams({
      appId: "app-1",
      protocolVersion: 1n,
      signingKeyId: "main",
    }),
    content,
    "manifest",
  );
  assert.equal(response.status, 200);
  const body = new TextDecoder().decode(await response.arrayBuffer());
  // Go's multipart writer canonicalizes the part header key.
  assert.match(body, /Expo-Signature: sig="[A-Za-z0-9+/=]+", keyid="main"/);
  assert.ok(body.includes('{"id":"manifest-1"}'));
  // Same bytes, same signature (cache or recompute).
  const again = await service.putResponse(
    backgroundContext(),
    new ManifestRequestParams({
      appId: "app-1",
      protocolVersion: 1n,
      signingKeyId: "main",
    }),
    content,
    "manifest",
  );
  assert.equal(await again.text(), body);
});

test("unknown signing key is 406, never unsigned", async () => {
  setup();
  const [publicKey, privateKey] = await generateRSAKeyPair();
  const app = new AppConfig({
    id: "app-1",
    name: "app",
    keys: new KeysConfig({
      mode: keysModeEnvironment,
      publicB64: base64StdEncode(utf8Bytes(publicKey)),
      privateB64: base64StdEncode(utf8Bytes(privateKey)),
    }),
  });
  const service = await protocolService(app);
  const response = await service.putResponse(
    backgroundContext(),
    new ManifestRequestParams({
      appId: "app-1",
      protocolVersion: 1n,
      signingKeyId: "retired-key",
    }),
    utf8Bytes('{"id":"x"}'),
    "manifest",
  );
  assert.equal(response.status, 406);
});

test("signing failure is 500, never unsigned fallback", async () => {
  setup();
  const app = new AppConfig({
    id: "app-1",
    name: "app",
    keys: new KeysConfig({
      mode: keysModeEnvironment,
      publicB64: base64StdEncode(utf8Bytes("not a key")),
      privateB64: base64StdEncode(utf8Bytes("not a key")),
    }),
  });
  const service = await protocolService(app);
  const response = await service.putResponse(
    backgroundContext(),
    new ManifestRequestParams({
      appId: "app-1",
      protocolVersion: 1n,
      signingKeyId: "main",
    }),
    utf8Bytes('{"id":"x"}'),
    "manifest",
  );
  assert.equal(response.status, 500);
  assert.ok(!(await response.text()).toLowerCase().includes("expo-signature"));
});

test("multipart canonicalizes header keys like Go textproto", () => {
  setup();
  const { body } = createMultipartResponse(
    [
      ["expo-signature", 'sig="x"'],
      ["X-CUSTOM-header", "v"],
      ["content-type", "application/json"],
    ],
    utf8Bytes("{}"),
  );
  const text = new TextDecoder().decode(body);
  assert.ok(text.includes('Expo-Signature: sig="x"\r\n'));
  assert.ok(text.includes("X-Custom-Header: v\r\n"));
  assert.ok(text.includes("Content-Type: application/json\r\n"));
  // Sorted by canonical key.
  assert.ok(
    text.indexOf("Content-Type") < text.indexOf("Expo-Signature") &&
      text.indexOf("Expo-Signature") < text.indexOf("X-Custom-Header"),
  );
});

test("manifest-filters branch is structured-string escaped", async () => {
  setup();
  const app = new AppConfig({ id: "app-1", name: "app" });
  const service = await protocolService(app);
  service.updateServiceInternal = {
    async cachedManifestResponse() {
      return new ManifestResponseEntry({
        manifestJson: utf8Bytes('{"id":"m1"}'),
        updateUuid: "uuid-1",
      });
    },
  } as unknown as UpdateService;
  const response = await service.putUpdateInResponse(
    backgroundContext(),
    new ManifestRequestParams({
      appId: "app-1",
      protocolVersion: 1n,
      platform: "ios",
    }),
    new Update({
      appId: "app-1",
      branch: 'feat"ure\\x',
      runtimeVersion: "1",
      updateId: "42",
    }),
    "",
  );
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("expo-manifest-filters"),
    'branch="feat\\"ure\\\\x"',
  );
});

test("metrics failure does not kill the poll", async () => {
  // Prometheus on, cache uninitialized: trackActiveUser throws
  // inside requireCache. The poll must still answer.
  resetConfigForTest();
  initConfigDefaults((key) => (key === "PROMETHEUS_ENABLED" ? "true" : ""));
  resetCacheForTest();
  resetServicesDepsForTest();
  initServicesDeps({ log: () => {}, print: () => {} });
  const app = new AppConfig({ id: "app-1", name: "app" });
  const service = await protocolService(app);
  service.channelRepoInternal = {
    async getChannelBranchMapping() {
      return new ChannelResolution({ branchName: "main" });
    },
  } as unknown as ChannelRepository;
  service.updateServiceInternal = {
    async getLatestUpdateForClient() {
      return new ClientUpdateResolution({ update: null, branchHasUpdate: true });
    },
  } as unknown as UpdateService;
  const decision = await service.resolveUpdateForDevice(
    backgroundContext(),
    new ManifestRequestParams({
      requestId: "r1",
      appId: "app-1",
      channelName: "production",
      platform: "ios",
      runtimeVersion: "1",
      clientId: "device-1",
      currentUpdateId: "uuid-0",
      expoFatalError: "boom",
    }),
  );
  assert.equal(decision.update, null);
  assert.equal(decision.branchName, "main");
});
