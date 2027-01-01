// Stage-10 shard D3: partial-coverage rows from the stage-9 Go-test
// audit (docs/porting/stage9-gotest-audit.md, item A-13 of the
// stage-10 residual audit) whose un-asserted cases are unit-level.
// Each test names the Go file it closes cases from; the remaining
// partial rows are dispositioned in
// docs/porting/stage10-review-residuals.md.

import assert from "node:assert/strict";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { initCache, resetCacheForTest } from "../cache/cache.ts";
import { newRequestScope, type RequestScope } from "../middleware/http.ts";
import { decodeRawTargetPath, MuxRouter } from "../router/router.ts";
import { registerDashboardAssets } from "../router/routes_dashboard_assets.ts";
import type { AppContainer } from "../router/wire.ts";
import { ChannelService } from "../services/channel_service.ts";
import { backgroundContext } from "../services/request_context.ts";
import {
  BranchSurfing,
  ChannelResolution,
  SurfableBranch,
} from "../types/types.ts";
import { manifestParams } from "./manifest_handler.ts";

function initConfig(env: Record<string, string> = {}): void {
  resetConfigForTest();
  initConfigDefaults((key) => env[key] ?? "", {
    logger: {
      printf: () => {},
      fatalf: (format: string) => {
        throw new Error(format);
      },
    },
  });
}

function scope(init?: Partial<RequestScope>): RequestScope {
  return newRequestScope({
    logger: {
      printf: () => {},
      fatalf: (format: string) => {
        throw new Error(format);
      },
    },
    ...init,
  });
}

// Go: test/url_encoding_test.go -- the encoded-plus end-to-end case.
// A runtime version carrying a literal plus arrives percent-encoded
// in the query fallback and must survive as "+", while a bare "+"
// is Go query decoding for a space. Collapsing the two would serve
// (or refuse) the wrong runtime's update.
test("stage10: manifest query fallback keeps %2B distinct from +", () => {
  initConfig({ SKIP_LEGACY_APP_ID_FALLBACK: "true", JWT_SECRET: "s" });
  const headers = {
    "expo-app-id": "d3a60200-4574-4781-9734-c174b511fb55",
    "expo-channel-name": "qa",
    "expo-protocol-version": "1",
    "expo-platform": "ios",
  };
  const encoded = manifestParams(
    new Request("http://x/manifest?runtimeVersion=1.0%2Bbuild", { headers }),
    scope({ rawQuery: "runtimeVersion=1.0%2Bbuild" }),
    "req-1",
  );
  assert.equal(encoded.runtimeVersion, "1.0+build");
  const bare = manifestParams(
    new Request("http://x/manifest?runtimeVersion=1.0+build", { headers }),
    scope({ rawQuery: "runtimeVersion=1.0+build" }),
    "req-1",
  );
  assert.equal(bare.runtimeVersion, "1.0 build");
});

// Go: internal/services/branch_surfing_test.go -- the
// listSurfableBranches filtering cases: pattern match, the mapped
// branch excluded, total counting every match while the page caps,
// and surfing-off answering the same 404 as an unknown channel.
test("stage10: listSurfableBranches filters, excludes mapped, caps page", async () => {
  initConfig({ JWT_SECRET: "s", DB_URL: "postgres://localhost/db" });
  resetCacheForTest();
  initCache({ version: "test" });
  const candidates = [
    "main",
    ...Array.from({ length: 12 }, (_, i) => `pr-${i}`),
    "release/1.0",
    "hotfix",
  ].map((name) => new SurfableBranch({ name }));
  let surfing: BranchSurfing | null = new BranchSurfing({
    enabled: true,
    pattern: "pr-*",
  });
  const channelRepo = {
    async getBranchSurfing() {
      return surfing;
    },
    async getChannelBranchMapping() {
      return new ChannelResolution({ branchName: "pr-0" });
    },
  } as never;
  const branchRepo = {
    async getSurfableBranches() {
      return candidates;
    },
  } as never;
  const service = new ChannelService(branchRepo, channelRepo);
  const ctx = backgroundContext();

  const page = await service.listSurfableBranches(
    ctx,
    "app",
    "qa",
    "1.0.0",
    "ios",
    false,
  );
  // pr-1..pr-11 match (11), pr-0 is the mapped branch and is left
  // out, main/release/hotfix do not match the pattern.
  assert.equal(page.total, 11n);
  assert.equal(page.branches?.length, 10);
  assert.equal(page.branches?.[0]?.name, "pr-1");

  const all = await service.listSurfableBranches(
    ctx,
    "app",
    "qa",
    "1.0.0",
    "ios",
    true,
  );
  assert.equal(all.total, 11n);
  assert.equal(all.branches?.length, 11);

  surfing = new BranchSurfing({ enabled: false, pattern: "pr-*" });
  resetCacheForTest();
  initCache({ version: "test" });
  await assert.rejects(
    service.listSurfableBranches(ctx, "app", "qa", "1.0.0", "ios", false),
    (err: unknown) =>
      err instanceof Error &&
      err.message === "Branch surfing is not enabled for this channel",
  );
});

// Go: test/dashboard_path_traversal_test.go -- traversal cases
// against the dashboard asset handler, plus the stage-10 security
// headers on the SPA index (frame protection for the consent
// screen, no-referrer, nosniff).
test("stage10: dashboard assets refuse traversal, index is unframeable", async () => {
  initConfig({ JWT_SECRET: "s", BASE_URL: "https://ota.example.com" });
  const readPaths: string[] = [];
  const router = new MuxRouter();
  router.skipClean(true);
  registerDashboardAssets(router, {
    dashboardAssets: {
      enabled: true,
      dashboardPath: "/srv/dashboard",
      readFile: async (path: string) => {
        readPaths.push(path);
        return new TextEncoder().encode("<head></head>app");
      },
    },
  } as unknown as AppContainer);

  const serve = async (rawTarget: string): Promise<Response> => {
    const request = new Request("http://test" + rawTarget);
    const { path, rawQuery } = decodeRawTargetPath(request, rawTarget);
    return router.serve(
      request,
      scope({ path, rawQuery, rawTarget, getenv: () => "" }),
    );
  };

  for (const target of [
    "/dashboard/../secret.js",
    "/dashboard/%2e%2e/secret.js",
    "/dashboard/assets/../../secret.js",
    "/dashboard/..%5csecret.js",
    "/dashboard/%2e%2e%5csecret.js",
  ]) {
    const response = await serve(target);
    assert.ok(
      response.status === 403 || response.status === 404,
      `${target} -> ${response.status}`,
    );
    assert.ok(
      !readPaths.some((p) => p.includes("secret")),
      `${target} reached the reader: ${readPaths.join(",")}`,
    );
  }

  const index = await serve("/dashboard/");
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("x-frame-options"), "DENY");
  assert.equal(
    index.headers.get("content-security-policy"),
    "frame-ancestors 'none'",
  );
  assert.equal(index.headers.get("referrer-policy"), "no-referrer");
  assert.equal(index.headers.get("x-content-type-options"), "nosniff");

  const envJs = await serve("/dashboard/env.js");
  assert.equal(envJs.status, 200);
  assert.equal(envJs.headers.get("x-content-type-options"), "nosniff");
  assert.match(await envJs.text(), /^window\.env = \{/);
});
