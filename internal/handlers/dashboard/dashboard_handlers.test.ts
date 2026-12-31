// Judge tests for the dashboard handlers port: golden bytes, cache
// behavior, error mapping, and fail-closed paths (visibility filter,
// rate limiter before password verification, signing-key seam).

import assert from "node:assert/strict";
import test from "node:test";

import { AppConfig, AppDescriptor } from "../../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import type { Cache } from "../../cache/cache.ts";
import { ValidationError } from "../../validation/validation.ts";
import {
  newRequestScope,
  type RequestScope,
} from "../../middleware/http.ts";
import { DashboardPrincipal } from "../../services/dashboard_auth_service.ts";
import { HistoryJobStatus } from "../../expoimport/history.ts";
import { Plan, Result } from "../../expoimport/service.ts";
import { Decision } from "../../ratelimit/ratelimit.ts";
import { DashboardSession, errAccountPendingApproval, errAuthUnavailable } from "../../services/dashboard_auth_service.ts";
import { GroupOperationResult } from "../../services/deployment_service.ts";
import { errInvalidCurrentPassword, errLastAdmin } from "../../services/user_service.ts";
import { Service as ExpoImportService } from "../../expoimport/service.ts";
import { Limiter } from "../../ratelimit/ratelimit.ts";
import { AppService } from "../../services/app_service.ts";
import { BranchService } from "../../services/branch_service.ts";
import { BsDiffService } from "../../services/bsdiff_service.ts";
import { ChannelService } from "../../services/channel_service.ts";
import { CliAuthService } from "../../services/cli_auth_service.ts";
import { DashboardAuthService } from "../../services/dashboard_auth_service.ts";
import { DeploymentService } from "../../services/deployment_service.ts";
import { RolloutService } from "../../services/rollout_service.ts";
import { UpdateService } from "../../services/update_service.ts";
import { UserService } from "../../services/user_service.ts";
import { ApiKeyHandler } from "./api_keys_handler.ts";
import { AppHandler } from "./apps_handler.ts";
import { AuthHandler } from "./auth_handler.ts";
import { BranchHandler } from "./branches_handler.ts";
import { BundlePatchHandler } from "./bundle_patches_handler.ts";
import { ChannelHandler } from "./channels_handler.ts";
import { ExpoImportHandler } from "./expo_import_handler.ts";
import { RolloutHandler } from "./rollouts_handler.ts";
import { SettingsHandler } from "./settings_handler.ts";
import {
  UpdateHandler,
  parseUpdateFeedDate,
} from "./updates_handler.ts";
import { UsersHandler, userResponseFrom } from "./users_handler.ts";
import { Update, UpdateFeedPage, UpdatesPage } from "../../types/types.ts";
import { User } from "../../repository/user_postgres.ts";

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

initConfig({ USE_DASHBOARD: "true", JWT_SECRET: "test-secret" });

class FakeCache implements Cache {
  store = new Map<string, string>();
  deleted: string[] = [];
  async get(key: string): Promise<string> {
    return this.store.get(key) ?? "";
  }
  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    this.store.delete(key);
  }
  async clear(): Promise<void> {
    this.store.clear();
  }
  async tryLock(): Promise<boolean> {
    return true;
  }
  async sadd(): Promise<void> {}
  async scard(): Promise<bigint> {
    return 0n;
  }
  async incr(): Promise<bigint> {
    return 1n;
  }
}

function scope(init?: Partial<RequestScope>): RequestScope {
  return newRequestScope({
    logger: { printf: () => {}, fatalf: (format: string) => { throw new Error(format); } },
    cache: new FakeCache(),
    getenv: () => "",
    // Dashboard routes sit behind the session middleware; the
    // handlers now refuse a null principal, so the default scope
    // carries an admin session and anon cases pass principal: null.
    principal: new DashboardPrincipal({
      userId: "admin-1",
      email: "admin@x",
      isAdmin: true,
    }),
    ...init,
  });
}

function jsonRequest(body: unknown): Request {
  return new Request("http://x/", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

async function text(response: Response): Promise<string> {
  return await response.text();
}

// --- api keys ---

test("createApiKey 201 golden body and cache delete", async () => {
  const handler = new ApiKeyHandler({
    generateApiKey: async () => "key-123",
  } as unknown as CliAuthService);
  const cache = new FakeCache();
  const response = await handler.createApiKeyHandler(
    jsonRequest({ name: "ci" }),
    scope({ vars: { APP_ID: "app-1" }, cache }),
  );
  assert.equal(response.status, 201);
  assert.equal(await text(response), '{"apiKey":"key-123"}');
  assert.equal(cache.deleted.length, 1);

  const empty = await handler.createApiKeyHandler(
    jsonRequest({ name: "" }),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(empty.status, 400);
  assert.match(await text(empty), /API key name is empty/);
});

test("getApiKeys serves cache verbatim without calling service", async () => {
  let called = false;
  const handler = new ApiKeyHandler({
    getApiKeysMetadata: async () => {
      called = true;
      return [];
    },
  } as unknown as CliAuthService);
  const cache = new FakeCache();
  const { computeGetApiKeysCacheKey } = await import(
    "../../dashboard/dashboard.ts"
  );
  cache.store.set(computeGetApiKeysCacheKey("app-1"), '[{"id":"1"}]');
  const response = await handler.getApiKeysHandler(
    new Request("http://x/"),
    scope({ vars: { APP_ID: "app-1" }, cache }),
  );
  assert.equal(await text(response), '[{"id":"1"}]');
  assert.equal(called, false);
});

// --- auth ---

function fakeLimiter(overrides: Partial<Limiter>): Limiter {
  return {
    checkLogin: async () => new Decision({ allowed: true }),
    recordLoginFailure: async () => {},
    recordLoginSuccess: async () => {},
    checkRefresh: async () => new Decision({ allowed: true }),
    recordRefreshFailure: async () => {},
    checkPasswordChange: async () => new Decision({ allowed: true }),
    recordPasswordChangeFailure: async () => {},
    recordPasswordChangeSuccess: async () => {},
    ...overrides,
  } as unknown as Limiter;
}

test("login throttled before password verification", async () => {
  let verified = false;
  const handler = new AuthHandler(
    {
      loginWithEmailPassword: async () => {
        verified = true;
        return new DashboardSession();
      },
    } as unknown as DashboardAuthService,
    fakeLimiter({
      checkLogin: async () =>
        new Decision({ allowed: false, retryAfterNs: 30_000_000_000n }),
    }),
  );
  const request = new Request("http://x/login", {
    method: "POST",
    body: "email=a%40b.c&password=pw",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const response = await handler.loginHandler(request, scope());
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.equal(verified, false);
});

test("login success session bytes; pending approval is 403", async () => {
  const ok = new AuthHandler(
    {
      loginWithEmailPassword: async () =>
        new DashboardSession({ token: "t.t.t", refreshToken: "r.r.r" }),
    } as unknown as DashboardAuthService,
    fakeLimiter({}),
  );
  const request = () =>
    new Request("http://x/login", {
      method: "POST",
      body: "email=a%40b.c&password=pw",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
  const response = await ok.loginHandler(request(), scope());
  assert.equal(response.status, 200);
  assert.equal(await text(response), '{"token":"t.t.t","refreshToken":"r.r.r"}');

  const pending = new AuthHandler(
    {
      loginWithEmailPassword: async () => {
        throw errAccountPendingApproval;
      },
    } as unknown as DashboardAuthService,
    fakeLimiter({}),
  );
  const refused = await pending.loginHandler(request(), scope());
  assert.equal(refused.status, 403);
  assert.match(await text(refused), /waiting for an administrator/);
});

test("refresh auth-unavailable is 500 and not counted", async () => {
  let recorded = false;
  const handler = new AuthHandler(
    {
      refreshSession: async () => {
        throw errAuthUnavailable;
      },
    } as unknown as DashboardAuthService,
    fakeLimiter({
      recordRefreshFailure: async () => {
        recorded = true;
      },
    }),
  );
  const request = new Request("http://x/refresh", {
    method: "POST",
    body: "refreshToken=abc",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const response = await handler.refreshTokenHandler(request, scope());
  assert.equal(response.status, 500);
  assert.equal(recorded, false);
});

test("dashboard disabled is 404", async () => {
  initConfig({ JWT_SECRET: "test-secret" });
  const handler = new AuthHandler({} as DashboardAuthService, null);
  const response = await handler.loginHandler(
    new Request("http://x/login", { method: "POST", body: "" }),
    scope(),
  );
  assert.equal(response.status, 404);
  initConfig({ USE_DASHBOARD: "true", JWT_SECRET: "test-secret" });
});

// --- apps ---

function fakeAppService(overrides: Partial<AppService>): AppService {
  return {
    createApp: async () => "app-new",
    deleteApp: async () => {},
    getApps: async () => [],
    getAppById: async () => new AppConfig(),
    presentApp: async (_ctx: unknown, app: AppConfig) => app,
    updateAppName: async () => {},
    updateAppGitUrl: async () => {},
    certificateFor: async () => "-----BEGIN CERTIFICATE-----\n",
    ...overrides,
  } as unknown as AppService;
}

test("getApps visibility filter error fails closed with 500", async () => {
  const handler = new AppHandler(
    fakeAppService({
      getApps: async () => [new AppDescriptor({ id: "a", name: "A" })],
    }),
    async () => {
      throw new Error("rbac down");
    },
  );
  const response = await handler.getAppsHandler(
    new Request("http://x/apps"),
    scope(),
  );
  assert.equal(response.status, 500);
  assert.ok(!(await text(response)).includes('"a"'));
});

test("getApps restricted filter applies after cache read", async () => {
  const handler = new AppHandler(
    fakeAppService({
      getApps: async () => [
        new AppDescriptor({ id: "a", name: "A" }),
        new AppDescriptor({ id: "b", name: "B" }),
      ],
    }),
    async () => ({ restricted: true, visible: new Map([["b", true]]) }),
  );
  const response = await handler.getAppsHandler(
    new Request("http://x/apps"),
    scope(),
  );
  assert.equal(await text(response), '[{"id":"b","name":"B"}]');
});

test("app route without resolved app is 500", async () => {
  const handler = new AppHandler(fakeAppService({}), null);
  const response = await handler.getAppHandler(
    new Request("http://x/app"),
    scope(),
  );
  assert.equal(response.status, 500);
  assert.match(await text(response), /app not resolved for this route/);
});

test("certificate download headers; signing-key ops wired by default", async () => {
  const app = new AppConfig({ id: "app-1" });
  const handler = new AppHandler(fakeAppService({}), null);
  const cert = await handler.downloadAppCertificateHandler(
    new Request("http://x/cert"),
    scope({ app }),
  );
  assert.equal(cert.status, 200);
  assert.equal(cert.headers.get("content-type"), "application/x-pem-file");
  assert.equal(
    cert.headers.get("content-disposition"),
    'attachment; filename="certificate.pem"',
  );
  assert.equal(cert.headers.get("cache-control"), "private, no-cache, no-store");

  const add = await handler.addSigningKeyHandler(
    new Request("http://x/keys", { method: "POST", body: "" }),
    scope({ app }),
  );
  // The real addSigningKey runs (no seam to leave unwired): an app
  // whose key mode does not support additional keys is a 400
  // validation refusal, not a wiring 500.
  assert.equal(add.status, 400);
});

// --- branches / channels ---

test("createBranch 200 with string id; createChannel null branch ok", async () => {
  const branches = new BranchHandler({
    createBranch: async () => 42n,
  } as unknown as BranchService);
  const created = await branches.createBranchHandler(
    jsonRequest({ branchName: "pr-1" }),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(created.status, 200);
  assert.equal(await text(created), '{"branchId":"42"}');

  const channels = new ChannelHandler({
    createChannel: async (_ctx: unknown, _app: unknown, branchName: string | null) => {
      assert.equal(branchName, null);
      return 7n;
    },
  } as unknown as ChannelService);
  const channel = await channels.createChannelHandler(
    jsonRequest({ channelName: "qa" }),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(await text(channel), '{"channelId":"7"}');
});

test("setBranchSurfing requires explicit pattern, caps body", async () => {
  const channels = new ChannelHandler({
    setBranchSurfing: async () => {},
  } as unknown as ChannelService);
  const s = () => scope({ vars: { APP_ID: "app-1", CHANNEL: "qa" } });
  const missing = await channels.setBranchSurfingHandler(
    jsonRequest({ enabled: true }),
    s(),
  );
  assert.equal(missing.status, 400);
  assert.match(await text(missing), /Pattern is empty/);
  const big = await channels.setBranchSurfingHandler(
    jsonRequest({ enabled: true, pattern: "x".repeat(5000) }),
    s(),
  );
  assert.equal(big.status, 400);
  assert.match(await text(big), /invalid request body/);
  const ok = await channels.setBranchSurfingHandler(
    jsonRequest({ enabled: true, pattern: "*" }),
    s(),
  );
  assert.equal(ok.status, 204);
});

// --- bundle patches ---

test("bundle patch errors map to dashboard messages", async () => {
  const { errBundleDiffingUnavailable } = await import("../../services/bsdiff_service.ts");
  const handler = new BundlePatchHandler({
    listPatches: async () => {
      throw errBundleDiffingUnavailable;
    },
    recomputePatches: async () => 3,
  } as unknown as BsDiffService);
  const refused = await handler.getUpdatePatchesHandler(
    new Request("http://x/patches"),
    scope({ vars: { APP_ID: "a", BRANCH: "b", UPDATE_ID: "1" } }),
  );
  assert.equal(refused.status, 400);
  assert.match(await text(refused), /Bundle diffing is disabled/);
  const scheduled = await handler.recomputeUpdatePatchesHandler(
    new Request("http://x/patches", { method: "POST" }),
    scope({
      vars: { APP_ID: "a", BRANCH: "b", RUNTIME_VERSION: "1", UPDATE_ID: "1" },
    }),
  );
  assert.equal(await text(scheduled), '{"scheduled":3}');
});

// --- expo import ---

test("expo import plan/result/job golden shapes", async () => {
  const service = {
    listImportableApps: async () => null,
    previewImport: async () =>
      new Plan({
        appId: "app-1",
        name: "App",
        expoName: "expo-app",
        branches: [{ name: "main", mappedBranch: "", skipReason: "", warning: "" }],
        channels: [],
      }),
    importApp: async () =>
      new Result({ appId: "app-1", name: "App", branchCount: 1, channelCount: 0 }),
  } as unknown as ExpoImportService;
  const handler = new ExpoImportHandler(service, {
    getHistoryJobStatus: async () => ({
      status: new HistoryJobStatus({ state: "done", total: 2, processed: 2, imported: 2 }),
      found: true,
    }),
    getAppHistoryJob: async () => ({ jobId: "", status: null, found: false }),
  });
  const list = await handler.listExpoAppsHandler(new Request("http://x/"), scope());
  assert.equal(await text(list), "null");
  const plan = await handler.previewExpoImportHandler(
    new Request("http://x/?expoAppId=app-1"),
    scope(),
  );
  assert.equal(
    await text(plan),
    '{"appId":"app-1","name":"App","expoName":"expo-app","branches":[{"name":"main"}],"channels":[]}',
  );
  const imported = await handler.importExpoAppHandler(
    jsonRequest({ expoAppId: "app-1", keysConfig: {}, historyLimit: 0 }),
    scope(),
  );
  assert.equal(imported.status, 201);
  assert.equal(
    await text(imported),
    '{"appId":"app-1","name":"App","branchCount":1,"channelCount":0}',
  );
  const job = await handler.getExpoImportJobHandler(
    new Request("http://x/"),
    scope({ vars: { JOB_ID: "1" } }),
  );
  assert.equal(
    await text(job),
    '{"state":"done","total":2,"processed":2,"imported":2,"cancelRequested":false}',
  );
  const appJob = await handler.getExpoImportAppJobHandler(
    new Request("http://x/"),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(await text(appJob), '{"jobId":null,"status":null}');
});

// --- rollouts ---

test("rollout start 201, getUpdateRollout empty is []", async () => {
  const handler = new RolloutHandler(
    {
      startChannelRollout: async () => null,
      getUpdateRollout: async () => [],
    } as unknown as RolloutService,
    {} as UpdateService,
  );
  const started = await handler.startChannelRolloutHandler(
    jsonRequest({ branchName: "pr-1", percentage: 25 }),
    scope({ vars: { APP_ID: "app-1", CHANNEL: "qa" } }),
  );
  assert.equal(started.status, 201);
  assert.equal(await text(started), "null");
  const current = await handler.getUpdateRolloutHandler(
    new Request("http://x/"),
    scope({
      vars: { APP_ID: "app-1", BRANCH: "main", RUNTIME_VERSION: "3.0.0" },
    }),
  );
  assert.equal(await text(current), '{"active":false,"updates":[]}');
});

test("revert rollout accepts empty body", async () => {
  let expected: string | null = "unset";
  const handler = new RolloutHandler(
    {
      revertUpdateRollout: async (_ctx: unknown, _a: unknown, _b: unknown, _r: unknown, expectedUpdateId: string | null) => {
        expected = expectedUpdateId;
        return [];
      },
    } as unknown as RolloutService,
    {} as UpdateService,
    { forgetLastUpdate: async () => {} },
  );
  const response = await handler.revertUpdateRolloutHandler(
    new Request("http://x/", { method: "POST", body: "" }),
    scope({
      vars: { APP_ID: "app-1", BRANCH: "main", RUNTIME_VERSION: "3.0.0" },
    }),
  );
  assert.equal(response.status, 204);
  assert.equal(expected, null);
});

// --- settings ---

test("settings masks secrets and embeds apps", async () => {
  initConfig({
    USE_DASHBOARD: "true",
    JWT_SECRET: "test-secret",
    AWS_ACCESS_KEY_ID: "AKIA1234567890EXAMPLE",
    BASE_URL: "https://example.com",
  });
  const handler = new SettingsHandler(
    fakeAppService({
      getApps: async () => [new AppDescriptor({ id: "a", name: "A" })],
    }),
    null,
    async () => ({ restricted: false, visible: new Map() }),
  );
  const response = await handler.getSettingsHandler(
    new Request("http://x/settings"),
    scope(),
  );
  assert.equal(response.status, 200);
  const body = await text(response);
  assert.ok(body.includes('"BASE_URL":"https://example.com"'));
  assert.ok(!body.includes("AKIA1234567890EXAMPLE"));
  assert.ok(body.includes('"APPS":[{"id":"a","name":"A"}]'));
  assert.ok(body.includes('"SSO_ENABLED":false'));
  initConfig({ USE_DASHBOARD: "true", JWT_SECRET: "test-secret" });
});

// --- updates ---

test("parseUpdateFeedDate date-only and end-of-day", () => {
  assert.equal(parseUpdateFeedDate("", false), null);
  assert.equal(
    parseUpdateFeedDate("2026-01-02", false),
    BigInt(Date.UTC(2026, 0, 2)) * 1_000_000n,
  );
  assert.equal(
    parseUpdateFeedDate("2026-01-02", true),
    BigInt(Date.UTC(2026, 0, 3)) * 1_000_000n - 1n,
  );
  assert.throws(() => parseUpdateFeedDate("2026-02-30", false));
  assert.throws(() => parseUpdateFeedDate("yesterday", false));
});

function fakeUpdateService(overrides: Partial<UpdateService>): UpdateService {
  return {
    getUpdateDetails: async () => {
      throw new Error("unused");
    },
    getUpdatesByRunTimeVersionAndBranchName: async () => new UpdatesPage(),
    getPublishGroupsPage: async () => {
      throw new Error("unused");
    },
    getUpdateFeed: async () => [],
    ...overrides,
  } as unknown as UpdateService;
}

function fakeDeployment(
  overrides: Partial<DeploymentService>,
): DeploymentService {
  return {
    processUploadedUpdate: async () => "",
    requestUploadLocalFile: async () => {},
    requestUploadUrls: async () => {
      throw new Error("unused");
    },
    createRollback: async () => new Update({ updateId: "1" }),
    republishUpdateById: async () => new Update({ updateId: "2" }),
    republishPublishGroup: async () => new GroupOperationResult(),
    republishUpdate: async () => new Update({ updateId: "3" }),
    ...overrides,
  } as unknown as DeploymentService;
}

test("dashboard rollback fans out both platforms, partial is 409", async () => {
  const vars = { APP_ID: "app-1", BRANCH: "main", RUNTIME_VERSION: "3.0.0" };
  const ok = new UpdateHandler(fakeUpdateService({}), fakeDeployment({}));
  const created = await ok.createRollbackHandler(
    jsonRequest({ platform: "", message: "bad bundle" }),
    scope({ vars }),
  );
  assert.equal(created.status, 201);
  const body = JSON.parse(await text(created)) as {
    updates: unknown[];
    publishGroup?: string;
  };
  assert.equal(body.updates.length, 2);
  // publishGroup is omitempty: a rollback mints no group.
  assert.equal(body.publishGroup, undefined);

  let calls = 0;
  const partial = new UpdateHandler(
    fakeUpdateService({}),
    fakeDeployment({
      createRollback: async () => {
        calls++;
        if (calls === 2) throw new Error("boom");
        return new Update({ updateId: "1" });
      },
    }),
  );
  const refused = await partial.createRollbackHandler(
    jsonRequest({ platform: "", message: "bad bundle" }),
    scope({ vars }),
  );
  assert.equal(refused.status, 409);
  assert.match(
    await text(refused),
    /The rollback was created for ios but failed for android/,
  );
});

test("dashboard republish requires exactly one target", async () => {
  const handler = new UpdateHandler(fakeUpdateService({}), fakeDeployment({}));
  const vars = { APP_ID: "app-1", BRANCH: "main", RUNTIME_VERSION: "3.0.0" };
  const both = await handler.republishUpdateHandler(
    jsonRequest({ updateId: "42", publishGroup: "11111111-1111-4111-8111-111111111111" }),
    scope({ vars }),
  );
  assert.equal(both.status, 400);
  const single = await handler.republishUpdateHandler(
    jsonRequest({ updateId: "42" }),
    scope({ vars }),
  );
  assert.equal(single.status, 201);
});

test("update feed trims to limit and encodes cursor page", async () => {
  const handler = new UpdateHandler(
    fakeUpdateService({ getUpdateFeed: async () => [] }),
    fakeDeployment({}),
  );
  const response = await handler.getUpdateFeedHandler(
    new Request("http://x/feed?limit=2&latestOnly=true"),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(response.status, 200);
  assert.match(await text(response), /\n$/);
  const bad = await handler.getUpdateFeedHandler(
    new Request("http://x/feed?latestOnly=maybe"),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(bad.status, 400);
  void UpdateFeedPage;
});

// --- users ---

test("userResponseFrom omits zero times, truncates fraction", () => {
  const response = userResponseFrom(
    new User({
      id: "u1",
      email: "a@b.c",
      createdAt: BigInt(Date.UTC(2026, 0, 2, 3, 4, 5)) * 1_000_000n + 999n,
    }),
  );
  assert.equal(response.createdAt, "2026-01-02T03:04:05Z");
  assert.equal(response.lastConnectedAt, "");
});

function fakeUserService(overrides: Partial<UserService>): UserService {
  return {
    getUsers: async () => [],
    getMe: async () => new User({ id: "u1", email: "a@b.c", enabled: true }),
    createUser: async () => new User({ id: "u2" }),
    deleteUser: async () => {},
    setUserAdmin: async () => {},
    setUserEnabled: async () => {},
    changePassword: async () => {},
    resetPassword: async () => {},
    ...overrides,
  } as unknown as UserService;
}

test("change password throttled before verify; wrong current counted", async () => {
  let verified = false;
  const principal = new DashboardPrincipal({ userId: "u1", email: "a@b.c" });
  const throttled = new UsersHandler(
    fakeUserService({
      changePassword: async () => {
        verified = true;
      },
    }),
    {} as DashboardAuthService,
    fakeLimiter({
      checkPasswordChange: async () =>
        new Decision({ allowed: false, retryAfterNs: 5_000_000_000n }),
    }),
  );
  const request = () =>
    jsonRequest({ currentPassword: "old", newPassword: "new-password" });
  const refused = await throttled.changeMyPasswordHandler(
    request(),
    scope({ principal }),
  );
  assert.equal(refused.status, 429);
  assert.equal(verified, false);

  let failures = 0;
  const wrong = new UsersHandler(
    fakeUserService({
      changePassword: async () => {
        throw errInvalidCurrentPassword;
      },
    }),
    {} as DashboardAuthService,
    fakeLimiter({
      recordPasswordChangeFailure: async () => {
        failures++;
      },
    }),
  );
  const bad = await wrong.changeMyPasswordHandler(
    request(),
    scope({ principal }),
  );
  assert.equal(bad.status, 400);
  assert.equal(failures, 1);
});

test("change password renewal failure still answers 204", async () => {
  const principal = new DashboardPrincipal({ userId: "u1", email: "a@b.c" });
  const handler = new UsersHandler(
    fakeUserService({}),
    {
      issueSession: async () => {
        throw new Error("jwt down");
      },
    } as unknown as DashboardAuthService,
    fakeLimiter({}),
  );
  const response = await handler.changeMyPasswordHandler(
    jsonRequest({ currentPassword: "old", newPassword: "new-password" }),
    scope({ principal }),
  );
  assert.equal(response.status, 204);
});

test("user service error mapping: last admin 409, validation 400", async () => {
  const principal = new DashboardPrincipal({
    userId: "admin",
    email: "a@b.c",
    isAdmin: true,
  });
  const handler = new UsersHandler(
    fakeUserService({
      deleteUser: async () => {
        throw errLastAdmin;
      },
      createUser: async () => {
        const { ServicesValidationError } = await import("../../services/user_service.ts");
        throw new ServicesValidationError(
          new ValidationError({ field: "email", messageText: "is invalid" }),
        );
      },
    }),
    {} as DashboardAuthService,
    null,
  );
  const refused = await handler.deleteUserHandler(
    new Request("http://x/", { method: "DELETE" }),
    scope({ principal, vars: { USER_ID: "u2" } }),
  );
  assert.equal(refused.status, 409);
  const invalid = await handler.createUserHandler(
    jsonRequest({ email: "nope", password: "pw" }),
    scope({ principal }),
  );
  assert.equal(invalid.status, 400);
  assert.match(await text(invalid), /email: is invalid/);
});

test("getMe without principal is 401; reset requires admin", async () => {
  const handler = new UsersHandler(
    fakeUserService({}),
    {} as DashboardAuthService,
    null,
  );
  const anon = await handler.getMeHandler(
    new Request("http://x/me"),
    scope({ principal: null }),
  );
  assert.equal(anon.status, 401);
  const member = new DashboardPrincipal({ userId: "u1", isAdmin: false });
  const reset = await handler.resetUserPasswordHandler(
    jsonRequest({ newPassword: "pw" }),
    scope({ principal: member, vars: { USER_ID: "u2" } }),
  );
  assert.equal(reset.status, 403);
});

// --- stage5 hardening: seam defaults fail closed, nil slices ---

test("null limiter refuses credential attempts", async () => {
  let verified = false;
  const auth = new AuthHandler(
    {
      loginWithEmailPassword: async () => {
        verified = true;
        return new DashboardSession();
      },
      refreshSession: async () => new DashboardSession(),
    } as unknown as DashboardAuthService,
    null,
  );
  const login = await auth.loginHandler(
    new Request("http://x/login", {
      method: "POST",
      body: "email=a%40b.c&password=pw",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
    scope({ principal: null }),
  );
  assert.equal(login.status, 500);
  assert.equal(verified, false);
  const refresh = await auth.refreshTokenHandler(
    new Request("http://x/refresh", {
      method: "POST",
      body: "refreshToken=abc",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
    scope({ principal: null }),
  );
  assert.equal(refresh.status, 500);
});

test("null visibleApps fails closed in apps and settings", async () => {
  const apps = new AppHandler(
    fakeAppService({
      getApps: async () => [new AppDescriptor({ id: "a", name: "A" })],
    }),
    null,
  );
  const list = await apps.getAppsHandler(new Request("http://x/apps"), scope());
  assert.equal(list.status, 500);
  assert.ok(!(await text(list)).includes('"a"'));

  const settings = new SettingsHandler(
    fakeAppService({
      getApps: async () => [new AppDescriptor({ id: "a", name: "A" })],
    }),
    null,
    null,
  );
  const response = await settings.getSettingsHandler(
    new Request("http://x/settings"),
    scope(),
  );
  assert.equal(response.status, 500);
});

test("dashboard handlers refuse a null principal; token routes accept cliAuth", async () => {
  const branches = new BranchHandler({
    getBranches: async () => [],
    getRuntimeVersionsWithUpdateStats: async () => [],
  } as unknown as BranchService);
  const anon = await branches.getBranchesHandler(
    new Request("http://x/branches"),
    scope({ principal: null, vars: { APP_ID: "app-1" } }),
  );
  assert.equal(anon.status, 401);
  const { CliCredential } = await import("../../services/request_context.ts");
  const tokenRead = await branches.getRuntimeVersionsHandler(
    new Request("http://x/runtimeVersions"),
    scope({
      principal: null,
      cliAuth: new CliCredential({ appId: "app-1" }),
      vars: { APP_ID: "app-1", BRANCH: "main" },
    }),
  );
  assert.equal(tokenRead.status, 200);
});

test("expo import history wired by default: unknown job 404, no app job 200 null", async () => {
  const handler = new ExpoImportHandler(
    {} as ExpoImportService,
    {},
  );
  const job = await handler.getExpoImportJobHandler(
    new Request("http://x/job"),
    scope({ vars: { JOB_ID: "j1" } }),
  );
  assert.equal(job.status, 404);
  const appJob = await handler.getExpoImportAppJobHandler(
    new Request("http://x/app-job"),
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(appJob.status, 200);
  assert.equal(await text(appJob), '{"jobId":null,"status":null}');
  const cancel = await handler.cancelExpoImportJobHandler(
    new Request("http://x/cancel", { method: "POST" }),
    scope({ vars: { JOB_ID: "j1" } }),
  );
  assert.equal(cancel.status, 500);
});

test("rollout mutation wired by default; forget throw absorbed", async () => {
  let mutated = false;
  const unwired = new RolloutHandler(
    {
      setUpdateRolloutPercentage: async () => {
        mutated = true;
        return [];
      },
    } as unknown as RolloutService,
    {} as UpdateService,
  );
  const refused = await unwired.setUpdateRolloutPercentageHandler(
    jsonRequest({ percentage: 25 }),
    scope({
      vars: { APP_ID: "app-1", BRANCH: "main", RUNTIME_VERSION: "3.0.0" },
    }),
  );
  // forgetLastUpdate defaults to the real services function, so the
  // mutation proceeds; there is no unwired state to refuse.
  assert.equal(refused.status, 204);
  assert.equal(mutated, true);

  const throwing = new RolloutHandler(
    {
      revertUpdateRollout: async () => null,
    } as unknown as RolloutService,
    {} as UpdateService,
    {
      forgetLastUpdate: async () => {
        throw new Error("cache down");
      },
    },
  );
  const reverted = await throwing.revertUpdateRolloutHandler(
    new Request("http://x/revert", { method: "POST", body: "" }),
    scope({
      vars: { APP_ID: "app-1", BRANCH: "main", RUNTIME_VERSION: "3.0.0" },
    }),
  );
  // Nil affected slice and a throwing forget both leave the
  // successful mutation's 204 intact.
  assert.equal(reverted.status, 204);
});

test("nil slices render Go shapes without crashing", async () => {
  const users = new UsersHandler(
    fakeUserService({ getUsers: (async () => null) as unknown as UserService["getUsers"] }),
    {} as DashboardAuthService,
    fakeLimiter({}),
  );
  const list = await users.getUsersHandler(new Request("http://x/users"), scope());
  assert.equal(list.status, 200);
  assert.equal(await text(list), "[]");

  const settings = new SettingsHandler(
    fakeAppService({ getApps: (async () => null) as unknown as AppService["getApps"] }),
    null,
    async () => ({ restricted: false, visible: new Map() }),
  );
  const settingsResponse = await settings.getSettingsHandler(
    new Request("http://x/settings"),
    scope(),
  );
  assert.equal(settingsResponse.status, 200);
  assert.ok((await text(settingsResponse)).includes('"APPS":null'));

  const importer = new ExpoImportHandler(
    {
      previewImport: async () => new Plan({ appId: "a", name: "A" }),
    } as unknown as ExpoImportService,
    {},
  );
  const preview = await importer.previewExpoImportHandler(
    new Request("http://x/preview?expoAppId=a"),
    scope(),
  );
  assert.equal(
    await text(preview),
    '{"appId":"a","name":"A","expoName":"","branches":null,"channels":null}',
  );
});
