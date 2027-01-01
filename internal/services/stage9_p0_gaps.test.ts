// Stage-9 shard C: P0 gaps found by the Go-test audit
// (docs/porting/stage9-gotest-audit.md). Each test names the Go file
// whose behaviour had no TS or judge replacement.

import assert from "node:assert/strict";
import test from "node:test";

import { AppConfig, KeysConfig, SigningKey } from "../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { initCache, resetCacheForTest } from "../cache/cache.ts";
import { ChannelResolution, Update } from "../types/types.ts";
import { version } from "../version/version.ts";
import {
  collectSurfBlocks,
  surfBlockToken,
} from "./branch_surf_block.ts";
import {
  appConfigCacheKey,
  appConfigGenerationCacheKey,
  cachedChannelMapping,
  carriesPlaintextSecret,
  channelMappingCacheKey,
  patchExistsCacheKey,
  signatureCacheKey,
  updateByUuidCacheKey,
} from "./protocol_cache.ts";
import { backgroundContext } from "./request_context.ts";

// Go: test/cache_keys_test.go TestExportedPayloadCacheKeysEmbedReleaseVersion
// and internal/services/protocol_cache_test.go
// TestPayloadCacheKeysEmbedReleaseVersion. A key without the release
// version would let a new binary read payloads marshaled by the old
// one across a deploy.
test("stage9: payload cache keys embed the release version", () => {
  const keys = [
    appConfigCacheKey("app", "gen"),
    channelMappingCacheKey("app", "prod"),
    updateByUuidCacheKey("app", "uuid-1"),
    signatureCacheKey("app", "fingerprint", "hash"),
    patchExistsCacheKey("app", "main", "42", "41"),
  ];
  for (const key of keys) {
    assert.ok(
      key.split(":").includes(version) || key.includes(version),
      `key ${key} does not embed version ${version}`,
    );
  }
  // The generation key is deliberately NOT release-scoped: a
  // signing-key write must move readers of every replica.
  assert.ok(!appConfigGenerationCacheKey("app").includes(version));
});

// Go: internal/services/protocol_cache_test.go
// TestAppConfigCarryingAPlaintextSecretIsNeverCached (the predicate
// half). Sealed keys and secret references are not plaintext.
test("stage9: carriesPlaintextSecret only for token or clear private key", () => {
  assert.equal(carriesPlaintextSecret(new AppConfig()), false);
  assert.equal(
    carriesPlaintextSecret(new AppConfig({ accessToken: "tok" })),
    true,
  );
  assert.equal(
    carriesPlaintextSecret(
      new AppConfig({ keys: new KeysConfig({ privateB64: "AAAA" }) }),
    ),
    true,
  );
  assert.equal(
    carriesPlaintextSecret(
      new AppConfig({
        keys: new KeysConfig({
          sealedPrivateKey: "sealed",
          privateSecretId: "secret-id",
          privatePath: "/keys/private.pem",
        }),
      }),
    ),
    false,
  );
  // A plaintext private key on an additional signing key keeps
  // the whole config out of the shared cache too.
  assert.equal(
    carriesPlaintextSecret(
      new AppConfig({
        additionalSigningKeys: new Map([
          ["next", new SigningKey({ keys: new KeysConfig({ privateB64: "AAAA" }) })],
        ]),
      }),
    ),
    true,
  );
  assert.equal(
    carriesPlaintextSecret(
      new AppConfig({
        additionalSigningKeys: new Map([
          ["next", new SigningKey({ keys: new KeysConfig({ sealedPrivateKey: "sealed" }) })],
        ]),
      }),
    ),
    false,
  );
});

// Go: internal/services/branch_surf_block_test.go
// TestSurfIsRefusedWhenTheServedUpdateCrashed,
// TestSurfStaysRefusedFromTheEchoedVerdictAlone and the unknown-id
// skip in collectSurfBlocks.
test("stage9: collectSurfBlocks merges echoed verdicts and crashes", async () => {
  const crashed = new Update({ branch: "feature", updateId: "42" });
  const repo = {
    async getUpdateByUUID(
      _signal: unknown,
      _appId: string,
      uuid: string,
    ): Promise<Update | null> {
      if (uuid === "9f1c1d2e-0000-4000-8000-000000000001") return crashed;
      if (uuid === "9f1c1d2e-0000-4000-8000-000000000003") throw new Error("repo down");
      return null;
    },
  } as never;
  const echoed = surfBlockToken("other", "7");
  const blocks = await collectSurfBlocks(
    backgroundContext(),
    repo,
    "app",
    echoed,
    '"9f1c1d2e-0000-4000-8000-000000000001", "9f1c1d2e-0000-4000-8000-000000000002", "9f1c1d2e-0000-4000-8000-000000000003"',
  );
  assert.ok(blocks.contains("feature", "42"), "crashed update blocked");
  assert.ok(blocks.contains("other", "7"), "echoed verdict kept");
  assert.ok(!blocks.contains("feature", "43"), "other update not blocked");
  assert.ok(!blocks.contains("main", "42"), "mapped branch not blocked");
});

// Go: internal/services/protocol_cache_test.go
// TestChannelBranchMappingNilNeverCached and
// test/channel_mapping_cache_test.go TestChannelMappingIsCached. A
// cached nil would keep a newly created channel unmapped for a TTL;
// a cached mapping must spare the repository on the hot path.
test("stage9: channel mapping cached, nil mapping never cached", async () => {
  resetConfigForTest();
  initConfigDefaults((key) =>
    key === "DB_URL" ? "postgres://localhost/db" : "",
  );
  resetCacheForTest();
  initCache({ version: "test" });
  try {
    let reads = 0;
    let mapping: ChannelResolution | null = null;
    const repo = {
      async getChannelBranchMapping(): Promise<ChannelResolution | null> {
        reads++;
        return mapping;
      },
    } as never;
    const ctx = backgroundContext();
    assert.equal(await cachedChannelMapping(ctx, repo, "app", "prod"), null);
    assert.equal(await cachedChannelMapping(ctx, repo, "app", "prod"), null);
    assert.equal(reads, 2, "nil mapping must be re-read, not cached");

    mapping = new ChannelResolution({ id: "1", branchName: "main" });
    const first = await cachedChannelMapping(ctx, repo, "app", "prod");
    const second = await cachedChannelMapping(ctx, repo, "app", "prod");
    assert.equal(first?.branchName, "main");
    assert.equal(second?.branchName, "main");
    assert.equal(reads, 3, "cached mapping must spare the repository");
  } finally {
    resetCacheForTest();
    resetConfigForTest();
  }
});

// Go: internal/services/asset_branch_guard_test.go
// TestAssetBranchGuardMirrorsTheManifest and
// TestAssetBranchGuardDeniesOnUnknownChannel. The asset guard must
// stay exactly as permissive as manifest resolution.
test("stage9: asset branch guard mirrors the manifest", async () => {
  const { ExpoProtocolService } = await import("./expo_protocol_service.ts");
  const { BranchSurfing, ChannelRolloutInfo } =
    await import("../types/types.ts");
  resetConfigForTest();
  initConfigDefaults((key) =>
    key === "DB_URL" ? "postgres://localhost/db" : "",
  );
  resetCacheForTest();
  initCache({ version: "test" });
  try {
    const mapped = new ChannelResolution({ id: "1", branchName: "staging" });
    const withRollout = new ChannelResolution({
      id: "1",
      branchName: "staging",
      rollout: new ChannelRolloutInfo({
        id: "r1",
        branchName: "canary",
        percentage: 50n,
      }),
    });
    const cases: Array<{
      surfing: InstanceType<typeof BranchSurfing> | null;
      mapping: ChannelResolution;
      branch: string;
      want: boolean;
    }> = [
      { surfing: new BranchSurfing(), mapping: mapped, branch: "staging", want: true },
      { surfing: new BranchSurfing(), mapping: withRollout, branch: "canary", want: true },
      { surfing: new BranchSurfing(), mapping: mapped, branch: "pr-482", want: false },
      {
        surfing: new BranchSurfing({ enabled: true, pattern: "pr-*" }),
        mapping: mapped,
        branch: "pr-482",
        want: true,
      },
      {
        surfing: new BranchSurfing({ enabled: true, pattern: "pr-*" }),
        mapping: mapped,
        branch: "secret",
        want: false,
      },
      {
        surfing: new BranchSurfing({ enabled: true, pattern: "*" }),
        mapping: mapped,
        branch: "secret",
        want: true,
      },
      { surfing: null, mapping: mapped, branch: "pr-482", want: false },
    ];
    for (const [i, tc] of cases.entries()) {
      const channelRepo = {
        async getBranchSurfing() {
          return tc.surfing;
        },
      } as never;
      const service = new ExpoProtocolService(
        null as never,
        channelRepo,
        null as never,
        null as never,
        [],
        null as never,
        null as never,
        null as never,
      );
      // Distinct channel per case: the surfing setting is cached.
      const allowed = await service.isAssetBranchAllowed(
        backgroundContext(),
        "app",
        `qa-${i}`,
        tc.branch,
        tc.mapping,
      );
      assert.equal(allowed, tc.want, `case ${i} branch ${tc.branch}`);
    }
  } finally {
    resetCacheForTest();
    resetConfigForTest();
  }
});
