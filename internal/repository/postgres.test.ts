import assert from "node:assert/strict";
import { test } from "node:test";

import { KeysConfig, SigningKey } from "../../config/apps.ts";
import { DbError, errNoRows } from "../database/database.ts";
import { Auth } from "../types/types.ts";
import { InsertAppParameters, newPostgresAppRepository } from "./app_postgres.ts";
import { newPostgresAuthRepository } from "./auth_postgres.ts";
import { newPostgresBlobRepository } from "./blob_postgres.ts";
import { newPostgresBranchRepository } from "./branch_postgres.ts";
import { newPostgresBundlePatchRepository } from "./bundle_patch_postgres.ts";
import { newPostgresChannelRepository } from "./channel_postgres.ts";
import {
  ErrBranchProtected,
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errSigningKeysChanged,
  errWouldLeaveNoAdmin,
} from "./errors.ts";
import {
  InsertOAuthClientParameters,
  newPostgresOAuthClientRepository,
} from "./oauth_client_postgres.ts";
import { newPostgresOAuthCodeRepository } from "./oauth_code_postgres.ts";
import { PgUUID } from "./pgtypes.ts";
import {
  RotateRefreshTokenParameters,
  newPostgresRefreshTokenRepository,
} from "./refresh_token_postgres.ts";
import { newPostgresRolloutRepository } from "./rollout_postgres.ts";
import { newPostgresServerInstanceRepository } from "./server_instance_postgres.ts";
import {
  commandTag,
  makeFakeEngine,
  pgTs,
  pgUuid,
  testAppId,
  testCtx,
} from "./test_helpers.ts";
import { newPostgresUserRepository } from "./user_postgres.ts";

const uniqueViolation = new DbError("duplicate key", { sqlState: "23505" });

test("app insert maps a unique violation to already-exists", async () => {
  const { engine } = makeFakeEngine({
    insertApp: () => {
      throw uniqueViolation;
    },
  });
  const repo = newPostgresAppRepository(engine);
  await assert.rejects(repo.insertApp(testCtx, new InsertAppParameters({ id: testAppId, name: "app" })), (err: unknown) =>
    err instanceof ErrResourceAlreadyExists &&
    err.message ===
      `cannot create app: a resource with identifier "${testAppId}" already exists.`,
  );
});

test("app delete of a missing row is not-found", async () => {
  const { engine } = makeFakeEngine({
    deleteAppById: () => commandTag(0n),
  });
  const repo = newPostgresAppRepository(engine);
  await assert.rejects(repo.deleteAppById(testCtx, testAppId), (err: unknown) =>
    err instanceof ErrResourceNotFound,
  );
});

test("addSigningKey marshals the key and guards on the count", async () => {
  const seen: unknown[] = [];
  const { engine } = makeFakeEngine({
    addAppSigningKey: (_ctx, arg) => {
      seen.push(arg);
      return 0n;
    },
  });
  const repo = newPostgresAppRepository(engine);
  const pair = new SigningKey({
    keys: new KeysConfig({ publicB64: "pub", privateB64: "priv" }),
    createdAt: 5n,
  });
  await assert.rejects(
    repo.addSigningKey(testCtx, testAppId, "k1", pair),
    (err: unknown) => err === errSigningKeysChanged,
  );
  const arg = seen[0] as { keyPair: Uint8Array; keyId: string };
  assert.equal(arg.keyId, "k1");
  const text = new TextDecoder().decode(arg.keyPair);
  assert.match(text, /"createdAt":5/);
  assert.match(text, /"publicB64":"pub"/);
});

test("auth validate hashes the key and fails closed on no row", async () => {
  const seen: unknown[] = [];
  const { engine } = makeFakeEngine({
    validateAndTouchAuth: (_ctx, arg) => {
      seen.push(arg);
      throw errNoRows;
    },
  });
  const repo = newPostgresAuthRepository(engine);
  await assert.rejects(
    repo.validateCliCredential(
      testCtx,
      testAppId,
      new Auth({ token: "xprem_secret" }),
    ),
    /invalid API key/,
  );
  const arg = seen[0] as { hashedKey: string };
  assert.match(arg.hashedKey, /^[0-9a-f]{64}$/);
  assert.notEqual(arg.hashedKey, "xprem_secret");
  // No token at all never reaches the query.
  await assert.rejects(
    repo.validateCliCredential(testCtx, testAppId, new Auth()),
    /no token provided in auth/,
  );
  assert.equal(seen.length, 1);
});

test("blob postgres keeps only hashes the query returns", async () => {
  const { engine, calls } = makeFakeEngine({
    getBlobsByHashes: () => [{ hash: "b" }],
  });
  const repo = newPostgresBlobRepository(engine);
  assert.deepEqual(
    await repo.filterExistingHashes(testCtx, testAppId, ["a", "b"]),
    ["b"],
  );
  const arg = calls[0].arg as { appId: PgUUID; hashes: string[] };
  assert.equal(arg.appId.string(), testAppId);
  assert.deepEqual(arg.hashes, ["a", "b"]);
});

test("branch delete refuses a protected branch", async () => {
  const { engine } = makeFakeEngine({
    deleteBranchByName: () => commandTag(0n),
    isBranchProtected: () => true,
  });
  const repo = newPostgresBranchRepository(engine);
  await assert.rejects(
    repo.deleteBranchByName(testCtx, testAppId, "main"),
    (err: unknown) => err instanceof ErrBranchProtected,
  );
});

test("branch delete of a missing branch is not-found", async () => {
  const { engine } = makeFakeEngine({
    deleteBranchByName: () => commandTag(0n),
    isBranchProtected: () => {
      throw errNoRows;
    },
  });
  const repo = newPostgresBranchRepository(engine);
  await assert.rejects(
    repo.deleteBranchByName(testCtx, testAppId, "main"),
    (err: unknown) => err instanceof ErrResourceNotFound && err.resource === "branch",
  );
});

test("channel mapping exposes rollout state; unknown channel is null", async () => {
  const { engine } = makeFakeEngine({
    getChannelBranchMapping: () => ({
      id: 7n,
      branchName: "main",
      rolloutId: pgUuid(testAppId),
      rolloutBranchName: "next",
      rolloutPercentage: 25,
    }),
  });
  const repo = newPostgresChannelRepository(engine);
  const mapping = await repo.getChannelBranchMapping(
    testCtx,
    testAppId,
    "prod",
  );
  assert.equal(mapping?.id, "7");
  assert.equal(mapping?.branchName, "main");
  assert.equal(mapping?.rollout?.branchName, "next");
  assert.equal(mapping?.rollout?.percentage, 25n);

  const missing = makeFakeEngine({
    getChannelBranchMapping: () => {
      throw errNoRows;
    },
  });
  assert.equal(
    await newPostgresChannelRepository(
      missing.engine,
    ).getChannelBranchMapping(testCtx, testAppId, "prod"),
    null,
  );
});

test("bundle patch markPending rejects a non-numeric update id", async () => {
  const { engine, calls } = makeFakeEngine({});
  const repo = newPostgresBundlePatchRepository(engine);
  await assert.rejects(
    repo.markPending(testCtx, testAppId, "main", "abc", "2"),
    /failed to parse target update id: strconv.ParseInt: parsing "abc": invalid syntax/,
  );
  assert.equal(calls.length, 0);
});

test("oauth code consume of a missing code is not-found", async () => {
  const { engine } = makeFakeEngine({
    consumeOAuthAuthorizationCode: () => {
      throw errNoRows;
    },
  });
  const repo = newPostgresOAuthCodeRepository(engine);
  await assert.rejects(
    repo.consumeOAuthAuthorizationCode(testCtx, testAppId),
    (err: unknown) => err instanceof ErrResourceNotFound,
  );
});

test("oauth client insert wraps a unique violation", async () => {
  const { engine } = makeFakeEngine({
    insertOAuthClient: () => {
      throw uniqueViolation;
    },
  });
  const repo = newPostgresOAuthClientRepository(engine);
  await assert.rejects(
    repo.insertOAuthClient(
      testCtx,
      new InsertOAuthClientParameters({
        id: testAppId,
        name: "client",
        redirectUris: ["https://example.com/cb"],
      }),
    ),
    /failed to insert oauth client into database: duplicate key/,
  );
});

test("refresh rotate consumes then inserts inside the transaction", async () => {
  const { engine, calls } = makeFakeEngine({
    consumeRefreshToken: () => ({
      id: pgUuid(testAppId),
      userId: pgUuid(testAppId),
      familyId: pgUuid(testAppId),
      createdAt: pgTs(0n),
      expiresAt: pgTs(10n),
      usedAt: pgTs(5n),
      replacedBy: pgUuid(testAppId),
    }),
    insertRefreshToken: () => {},
  });
  const repo = newPostgresRefreshTokenRepository(engine);
  const rotated = await repo.rotateRefreshToken(
    testCtx,
    new RotateRefreshTokenParameters({
      oldId: testAppId,
      newId: testAppId,
      expiresAt: 20n,
    }),
  );
  assert.equal(rotated.id, testAppId);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["consumeRefreshToken", "insertRefreshToken"],
  );
});

test("refresh get converts the replay grace to microseconds", async () => {
  const seen: unknown[] = [];
  const { engine } = makeFakeEngine({
    getRefreshToken: (_ctx, arg) => {
      seen.push(arg);
      return {
        id: pgUuid(testAppId),
        userId: pgUuid(testAppId),
        familyId: pgUuid(testAppId),
        createdAt: pgTs(0n),
        expiresAt: pgTs(10n),
        usedAt: pgTs(5n),
        replacedBy: pgUuid(testAppId),
        usedRecently: true,
      };
    },
  });
  const repo = newPostgresRefreshTokenRepository(engine);
  const token = await repo.getRefreshToken(testCtx, testAppId, 1_500_999n);
  assert.equal(token.usedRecently, true);
  const arg = seen[0] as { replayGrace: { microseconds: bigint } };
  // Truncation toward zero, as time.Duration.Microseconds does.
  assert.equal(arg.replayGrace.microseconds, 1500n);
});

test("rollout percentage update binds app, channel, and int32 split", async () => {
  const { engine, calls } = makeFakeEngine({
    updateChannelRolloutPercentage: () => 1n,
  });
  const repo = newPostgresRolloutRepository(engine);
  assert.equal(
    await repo.updateChannelRolloutPercentage(testCtx, testAppId, "prod", 50n),
    1n,
  );
  const arg = calls[0].arg as { name: string; percentage: number };
  assert.equal(arg.name, "prod");
  assert.equal(arg.percentage, 50);
});

test("user delete refuses to remove the last admin", async () => {
  const { engine } = makeFakeEngine({
    deleteUserById: () => commandTag(0n),
    getUserById: () => ({
      id: pgUuid(testAppId),
      email: "a@b.c",
      passwordHash: "h",
      isAdmin: true,
      enabled: true,
      sessionVersion: 1n,
      createdAt: pgTs(0n),
      lastConnectedAt: pgTs(0n),
      updatedAt: pgTs(0n),
    }),
  });
  const repo = newPostgresUserRepository(engine);
  await assert.rejects(
    repo.deleteUserById(testCtx, testAppId),
    (err: unknown) => err === errWouldLeaveNoAdmin,
  );
});

test("user email normalization trims and lowercases", async () => {
  const seen: unknown[] = [];
  const { engine } = makeFakeEngine({
    getUserByEmail: (_ctx, arg) => {
      seen.push(arg);
      throw errNoRows;
    },
  });
  const repo = newPostgresUserRepository(engine);
  await assert.rejects(
    repo.getUserByEmail(testCtx, "  A@B.C "),
    (err: unknown) =>
      err instanceof ErrResourceNotFound && err.identifier === "a@b.c",
  );
  assert.equal(seen[0], "a@b.c");
});

test("server instance adopts a valid seed, mints otherwise", async () => {
  const { engine, calls } = makeFakeEngine({
    getServerInstanceId: () => {
      throw errNoRows;
    },
    insertServerInstance: (_ctx, arg) => arg,
  });
  const repo = newPostgresServerInstanceRepository(engine, {
    randomBytes: (length) => new Uint8Array(length).fill(0x22),
  });
  assert.equal(
    await repo.getOrCreateInstanceId(testCtx, testAppId),
    testAppId,
  );
  assert.equal(
    await repo.getOrCreateInstanceId(testCtx, "not-a-uuid"),
    "22222222-2222-4222-a222-222222222222",
  );
  assert.equal(calls.length, 4);
});

test("server instance reads the winner after a lost insert race", async () => {
  let reads = 0;
  const { engine } = makeFakeEngine({
    getServerInstanceId: () => {
      reads++;
      if (reads === 1) {
        throw errNoRows;
      }
      return pgUuid(testAppId);
    },
    insertServerInstance: () => {
      throw errNoRows;
    },
  });
  const repo = newPostgresServerInstanceRepository(engine);
  assert.equal(await repo.getOrCreateInstanceId(testCtx, ""), testAppId);
});
