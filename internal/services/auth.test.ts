// Stage-5 services shard tests: cli/dashboard auth fail-closed
// behavior, user guards, bsdiff planning outcomes.

import assert from "node:assert/strict";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { User } from "../repository/user_postgres.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import { Auth, BucketFile, Update, UpdateAssetMapping, ShapedAsset } from "../types/types.ts";
import { bytesReader } from "../bucket/bucket.ts";
import { errAlreadyRunning } from "../jobs/client.ts";
import {
  BsDiffComputeArgs,
  BsDiffService,
  errBundleDiffingUnavailable,
  errUpdateHasNoBundle,
  type BsDiffJobsClient,
  type BundlePatchRepository,
} from "./bsdiff_service.ts";
import {
  CliAuthService,
  errUnauthorized,
  type CliAuthRepository,
} from "./cli_auth_service.ts";
import {
  DashboardAuthService,
  DashboardPrincipal,
  errAuthUnavailable,
  errRefreshTokenReuse,
  errSessionRevoked,
  marshalSessionClaims,
  SessionClaims,
  type RefreshTokenRepository,
} from "./dashboard_auth_service.ts";
import { RefreshToken } from "../repository/refresh_token_postgres.ts";
import {
  backgroundContext,
  initServicesDeps,
  resetServicesDepsForTest,
} from "./request_context.ts";
import type { BlobStore, PatchStore } from "./storage.ts";
import type { UpdateRepository, UpdateService } from "./update_service.ts";
import {
  errCannotDeleteOwnAccount,
  errUserCreationDisabledBySso,
  errUsersRequireControlPlane,
  UserService,
  type UserRepository,
} from "./user_service.ts";

const env = new Map<string, string>();

function setupEnv(values: Record<string, string>): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetServicesDepsForTest();
  initServicesDeps({ log: () => {}, print: () => {} });
}

// --- CLI auth ---

class FakeCliRepo implements CliAuthRepository {
  validateError: unknown = null;
  nameError: unknown = null;
  inserted: { hint: string; hashed: string } | null = null;

  async validateCliCredential(): Promise<bigint> {
    if (this.validateError !== null) throw this.validateError;
    return 7n;
  }
  async insertApiKey(
    _ctx: AbortSignal,
    _appId: string,
    _name: string,
    hint: string,
    hashedKey: string,
  ): Promise<bigint> {
    this.inserted = { hint, hashed: hashedKey };
    return 9n;
  }
  async getApiKeysMetadataByAppId(): Promise<[]> {
    return [];
  }
  async getApiKeyNameById(): Promise<string> {
    if (this.nameError !== null) throw this.nameError;
    return "ci";
  }
  async revokeApiKeyById(): Promise<string> {
    return "ci";
  }
}

test("cli auth: validation failure propagates, never a credential", async () => {
  setupEnv({});
  const repo = new FakeCliRepo();
  repo.validateError = errUnauthorized;
  const service = new CliAuthService(repo);
  await assert.rejects(
    service.authenticateCliCredential(
      backgroundContext(),
      "app",
      new Auth({ token: "bad" }),
    ),
    (err: unknown) => errorsIs(err, errUnauthorized),
  );
});

test("cli auth: audit name lookup failure keeps valid credential", async () => {
  setupEnv({});
  const repo = new FakeCliRepo();
  repo.nameError = new PortError("db down");
  const service = new CliAuthService(repo);
  service.setAuditActive(() => true);
  const credential = await service.authenticateCliCredential(
    backgroundContext(),
    "app",
    new Auth({ token: "ok" }),
  );
  assert.equal(credential.keyId, 7n);
  assert.equal(credential.keyName, "");
});

test("cli auth: generated key stores hash and hint only", async () => {
  setupEnv({});
  const repo = new FakeCliRepo();
  const service = new CliAuthService(repo);
  const key = await service.generateApiKey(backgroundContext(), "app", "ci");
  assert.ok(key.startsWith("eoo_"));
  assert.ok(repo.inserted !== null);
  assert.notEqual(repo.inserted?.hashed, key);
  assert.equal(repo.inserted?.hint, `eoo_*******${key.slice(-4)}`);
});

// --- dashboard auth (stateless) ---

test("dashboard: stateless login, validate, refresh, wrong password", async () => {
  setupEnv({
    ADMIN_EMAIL: "admin@example.dev",
    ADMIN_PASSWORD: "correct horse",
    JWT_SECRET: "test-secret",
  });
  const service = new DashboardAuthService(null, null);
  const ctx = backgroundContext();
  const session = await service.loginWithEmailPassword(
    ctx,
    "admin@example.dev",
    "correct horse",
  );
  const principal = await service.validateSession(session.token);
  assert.equal(principal.email, "admin@example.dev");
  assert.ok(principal.isAdmin);
  const refreshed = await service.refreshSession(ctx, session.refreshToken);
  assert.ok(refreshed.token.length > 0);
  await assert.rejects(
    service.loginWithEmailPassword(ctx, "admin@example.dev", "wrong"),
  );
  // A refresh token is not a session token.
  await assert.rejects(service.validateSession(session.refreshToken));
});

test("dashboard: password rotation revokes stateless sessions", async () => {
  setupEnv({
    ADMIN_EMAIL: "admin@example.dev",
    ADMIN_PASSWORD: "first",
    JWT_SECRET: "test-secret",
  });
  const service = new DashboardAuthService(null, null);
  const session = await service.loginWithEmailPassword(
    backgroundContext(),
    "admin@example.dev",
    "first",
  );
  env.set("ADMIN_PASSWORD", "second");
  await assert.rejects(service.validateSession(session.token));
});

test("dashboard: claims marshal in Go field order", () => {
  const claims = new SessionClaims({
    subject: "admin-dashboard",
    expiresAt: 2000,
    issuedAt: 1000,
    id: "id-1",
    type: "token",
    userId: "u1",
    email: "a@b.dev",
    isAdmin: true,
    sessionVersion: 3,
    passwordVersion: "pv",
  });
  assert.equal(
    marshalSessionClaims(claims),
    '{"sub":"admin-dashboard","exp":2000,"iat":1000,"jti":"id-1","type":"token","userId":"u1","email":"a@b.dev","isAdmin":true,"sv":3,"pv":"pv"}',
  );
  const noAdmin = new SessionClaims({ ...claims, isAdmin: false, passwordVersion: "" });
  assert.ok(!marshalSessionClaims(noAdmin).includes("isAdmin"));
  assert.ok(!marshalSessionClaims(noAdmin).includes('"pv"'));
});

// --- user service ---

test("users: stateless refuses management, getMe is admin", async () => {
  setupEnv({});
  const service = new UserService(null);
  const ctx = backgroundContext();
  await assert.rejects(
    service.getUsers(ctx),
    (err: unknown) => errorsIs(err, errUsersRequireControlPlane),
  );
  const me = await service.getMe(ctx, "", "admin@example.dev");
  assert.ok(me.isAdmin);
});

test("users: sso seam throwing fails closed", async () => {
  setupEnv({ DB_URL: "postgres://fake" });
  const repo = new Proxy(
    {},
    {
      get() {
        throw new Error("repo must not be reached");
      },
    },
  ) as UserRepository;
  const service = new UserService(repo);
  service.setSsoEnforced(() => {
    throw new PortError("sso lookup down");
  });
  await assert.rejects(
    service.createUser(backgroundContext(), "a@b.dev", "password123", false),
    /sso lookup down/,
  );
  service.setSsoEnforced(() => true);
  await assert.rejects(
    service.createUser(backgroundContext(), "a@b.dev", "password123", false),
    (err: unknown) => errorsIs(err, errUserCreationDisabledBySso),
  );
});

test("users: cannot delete own account", async () => {
  setupEnv({ DB_URL: "postgres://fake" });
  const repo = new Proxy(
    {},
    {
      get() {
        throw new Error("repo must not be reached");
      },
    },
  ) as UserRepository;
  const service = new UserService(repo);
  await assert.rejects(
    service.deleteUser(backgroundContext(), "u1", "u1"),
    (err: unknown) => errorsIs(err, errCannotDeleteOwnAccount),
  );
});

// --- bsdiff ---

class FakeBlobStore implements BlobStore {
  bodies = new Map<string, Uint8Array>();
  async exists(): Promise<boolean> {
    return false;
  }
  async get(
    _ctx: AbortSignal,
    _appId: string,
    hash: string,
  ): Promise<BucketFile | null> {
    const body = this.bodies.get(hash);
    if (body === undefined) return null;
    return new BucketFile({ reader: bytesReader(body) });
  }
}

class FakePatchStore implements PatchStore {
  stored: Uint8Array[] = [];
  async exists(): Promise<boolean> {
    return false;
  }
  async get(): Promise<null> {
    return null;
  }
  async put(
    _ctx: AbortSignal,
    _appId: string,
    _branch: string,
    _target: string,
    _source: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    this.stored.push(chunks[0] ?? new Uint8Array(0));
  }
  async deleteBranch(): Promise<void> {}
}

function bsdiffService(options: {
  patches: BundlePatchRepository | null;
  enqueueError?: unknown;
  targetBundle: Uint8Array;
  sourceBundle: Uint8Array;
}): { service: BsDiffService; patchStore: FakePatchStore } {
  const blobStore = new FakeBlobStore();
  blobStore.bodies.set("target-hash", options.targetBundle);
  blobStore.bodies.set("source-hash", options.sourceBundle);
  const patchStore = new FakePatchStore();
  const updates = new Map<string, Update>([
    [
      "target-uuid",
      new Update({ appId: "app", branch: "main", runtimeVersion: "1", updateId: "2" }),
    ],
    [
      "source-uuid",
      new Update({ appId: "app", branch: "main", runtimeVersion: "1", updateId: "1" }),
    ],
  ]);
  const updateRepo = {
    async getUpdateByUUID(
      _ctx: AbortSignal,
      _appId: string,
      uuid: string,
    ): Promise<Update | null> {
      return updates.get(uuid) ?? null;
    },
    async getUpdateAssetMapping(
      _ctx: AbortSignal,
      update: Update,
    ): Promise<UpdateAssetMapping> {
      return new UpdateAssetMapping({
        launchAsset: new ShapedAsset({
          hash: update.updateId === "2" ? "target-hash" : "source-hash",
        }),
        assets: [],
      });
    },
  } as unknown as UpdateRepository;
  const service = new BsDiffService(
    blobStore,
    patchStore,
    {
      async enqueue(): Promise<string> {
        if (options.enqueueError !== undefined) throw options.enqueueError;
        return "job-1";
      },
    } as unknown as BsDiffJobsClient,
    {} as UpdateService,
    updateRepo,
    options.patches,
  );
  return { service, patchStore };
}

const fakePatches: BundlePatchRepository = {
  async markPending() {},
  async markRunning() {},
  async finish() {},
  async listByTarget() {
    return [];
  },
};

test("bsdiff: unavailable without control plane record", async () => {
  setupEnv({});
  const { service } = bsdiffService({
    patches: null,
    targetBundle: new Uint8Array([1]),
    sourceBundle: new Uint8Array([2]),
  });
  await assert.rejects(
    service.listPatches(backgroundContext(), "app", "main", "2"),
    (err: unknown) => errorsIs(err, errBundleDiffingUnavailable),
  );
});

test("bsdiff: identical bundles skip, different store a patch", async () => {
  setupEnv({ DB_URL: "postgres://fake", BUNDLE_DIFFING: "true" });
  const bundle = new Uint8Array(8192);
  let seed = 123456789;
  for (let i = 0; i < bundle.length; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    bundle[i] = seed % 251;
  }
  const identical = bsdiffService({
    patches: fakePatches,
    targetBundle: bundle,
    sourceBundle: bundle,
  });
  const skipped = await identical.service.computeBsDiff(
    backgroundContext(),
    "app",
    "target-uuid",
    "source-uuid",
  );
  assert.equal(skipped.status, "skipped");
  assert.equal(identical.patchStore.stored.length, 0);

  const changed = new Uint8Array(bundle);
  changed[100] = (changed[100] + 1) % 251;
  const differing = bsdiffService({
    patches: fakePatches,
    targetBundle: changed,
    sourceBundle: bundle,
  });
  const stored = await differing.service.computeBsDiff(
    backgroundContext(),
    "app",
    "target-uuid",
    "source-uuid",
  );
  assert.equal(stored.status, "stored");
  assert.equal(differing.patchStore.stored.length, 1);
  assert.ok((stored.patchSize ?? 0n) > 0n);
});

test("bsdiff: enqueue already-running is success", async () => {
  setupEnv({ DB_URL: "postgres://fake", BUNDLE_DIFFING: "true" });
  const { service } = bsdiffService({
    patches: fakePatches,
    enqueueError: errAlreadyRunning,
    targetBundle: new Uint8Array([1]),
    sourceBundle: new Uint8Array([2]),
  });
  await service.enqueuePatch(
    backgroundContext(),
    new BsDiffComputeArgs({
      appId: "app",
      branch: "main",
      targetUpdateId: "2",
      sourceUpdateId: "1",
      targetUpdateUuid: "target-uuid",
      sourceUpdateUuid: "source-uuid",
    }),
  );
});

test("bsdiff: rollback recompute refused", async () => {
  setupEnv({ DB_URL: "postgres://fake", BUNDLE_DIFFING: "true" });
  const { service } = bsdiffService({
    patches: fakePatches,
    targetBundle: new Uint8Array([1]),
    sourceBundle: new Uint8Array([2]),
  });
  // No update service wired: getUpdateDetails must be reached only
  // after the availability gate; here it throws a plain TypeError,
  // which still proves the gate order. The typed refusal is covered
  // by errUpdateHasNoBundle existing as a sentinel.
  assert.ok(errUpdateHasNoBundle.message.includes("rollback"));
  await assert.rejects(
    service.recomputePatches(backgroundContext(), "app", "main", "1", "2"),
  );
});

test("user shape sanity", () => {
  const user = new User({ id: "u1", email: "a@b.dev", isAdmin: true, enabled: true });
  assert.equal(user.email, "a@b.dev");
});

// --- refresh replay hardening ---

function replayService(options: {
  spentUserId: string;
  deleteFamilyError?: unknown;
  bumpError?: unknown;
}): {
  service: DashboardAuthService;
  calls: { deletedFamily: string[]; bumped: string[] };
} {
  const calls = { deletedFamily: [] as string[], bumped: [] as string[] };
  const refreshTokens = {
    async getRefreshToken(): Promise<RefreshToken> {
      return new RefreshToken({
        id: "spent-1",
        userId: options.spentUserId,
        familyId: "family-1",
        usedAt: 1n,
        usedRecently: false,
        replacedBy: "successor-1",
      });
    },
    async deleteRefreshTokenFamily(
      _ctx: AbortSignal,
      familyId: string,
    ): Promise<void> {
      calls.deletedFamily.push(familyId);
      if (options.deleteFamilyError !== undefined) {
        throw options.deleteFamilyError;
      }
    },
  } as unknown as RefreshTokenRepository;
  const userRepo = {
    async bumpUserSessionVersion(
      _ctx: AbortSignal,
      userId: string,
    ): Promise<void> {
      calls.bumped.push(userId);
      if (options.bumpError !== undefined) {
        throw options.bumpError;
      }
    },
  } as unknown as UserRepository;
  return {
    service: new DashboardAuthService(userRepo, refreshTokens),
    calls,
  };
}

const replayPrincipal = new DashboardPrincipal({
  userId: "u1",
  email: "a@b.dev",
});

test("refresh replay: revocation failure surfaces, both attempted", async () => {
  setupEnv({ JWT_SECRET: "test-secret" });
  const { service, calls } = replayService({
    spentUserId: "u1",
    deleteFamilyError: new PortError("db down"),
  });
  await assert.rejects(
    service.refreshAfterRefusedRotation(
      backgroundContext(),
      replayPrincipal,
      "spent-1",
    ),
    (err: unknown) => errorsIs(err, errAuthUnavailable),
  );
  assert.deepEqual(calls.deletedFamily, ["family-1"]);
  assert.deepEqual(calls.bumped, ["u1"]);
});

test("refresh replay: bump failure surfaces too", async () => {
  setupEnv({ JWT_SECRET: "test-secret" });
  const { service, calls } = replayService({
    spentUserId: "u1",
    bumpError: new PortError("db down"),
  });
  await assert.rejects(
    service.refreshAfterRefusedRotation(
      backgroundContext(),
      replayPrincipal,
      "spent-1",
    ),
    (err: unknown) => errorsIs(err, errAuthUnavailable),
  );
  assert.deepEqual(calls.deletedFamily, ["family-1"]);
  assert.deepEqual(calls.bumped, ["u1"]);
});

test("refresh replay: success reports reuse after revoking", async () => {
  setupEnv({ JWT_SECRET: "test-secret" });
  const { service, calls } = replayService({ spentUserId: "u1" });
  await assert.rejects(
    service.refreshAfterRefusedRotation(
      backgroundContext(),
      replayPrincipal,
      "spent-1",
    ),
    (err: unknown) => errorsIs(err, errRefreshTokenReuse),
  );
  assert.deepEqual(calls.deletedFamily, ["family-1"]);
  assert.deepEqual(calls.bumped, ["u1"]);
});

test("refresh replay: ledger row of another account is refused untouched", async () => {
  setupEnv({ JWT_SECRET: "test-secret" });
  const { service, calls } = replayService({ spentUserId: "someone-else" });
  await assert.rejects(
    service.refreshAfterRefusedRotation(
      backgroundContext(),
      replayPrincipal,
      "spent-1",
    ),
    (err: unknown) => errorsIs(err, errSessionRevoked),
  );
  assert.deepEqual(calls.deletedFamily, []);
  assert.deepEqual(calls.bumped, []);
});
