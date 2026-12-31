// Fake query executor only. These judge cases do not connect to a real database.
import assert from "node:assert/strict";
import test from "node:test";
import {
  insertChannel,
  deleteChannelByName,
  getChannelNamesByBranchName,
  getChannelsByAppId,
  getChannelBranchSurfing,
  updateChannelBranchSurfing,
  getUpdatesByByBranchNameAndRuntimeVersion,
  getChannelBranchMapping,
  newPostgresChannelRepository,
  type ChannelPostgresDependencies,
  type GetChannelsByAppIdRow,
  type GetUpdatesByByBranchNameAndRuntimeVersionRow,
  type QueryExecutor,
  type RequestContext,
} from "../src/internal/repository/channel_postgres.ts";

const golden = {
  insertChannel: `-- name: InsertChannel :one
INSERT INTO channels (app_id, branch_id, name)
VALUES ($1, $2, $3)
RETURNING id
`,
  deleteChannelByName: `-- name: DeleteChannelByName :execresult
DELETE FROM channels
WHERE name = $1 AND app_id = $2
`,
  getChannelNamesByBranchName: `-- name: GetChannelNamesByBranchName :many
SELECT c.name
FROM channels c
INNER JOIN branches b ON c.branch_id = b.id AND b.app_id = c.app_id
WHERE b.name = $1 AND b.app_id = $2
ORDER BY c.created_at ASC
`,
  getChannelsByAppId: `-- name: GetChannelsByAppID :many
WITH latest_runtime AS (
    SELECT DISTINCT ON (u.branch_id)
        u.branch_id,
        u.runtime_version_id,
        rv.version
    FROM updates u
    JOIN branches b ON b.id = u.branch_id
    JOIN runtime_versions rv ON rv.id = u.runtime_version_id
    WHERE b.app_id = $1 AND u.checked_at IS NOT NULL
    ORDER BY u.branch_id, rv.created_at DESC, rv.id DESC
),
current_updates AS (
    SELECT DISTINCT ON (u.branch_id)
        u.branch_id,
        lr.version AS runtime_version,
        u.commit_hash,
        u.created_at,
        u.rollout_percentage
    FROM latest_runtime lr
    JOIN updates u
      ON u.branch_id = lr.branch_id
     AND u.runtime_version_id = lr.runtime_version_id
    WHERE u.checked_at IS NOT NULL
    ORDER BY
        u.branch_id,
        (u.rollout_percentage IS NOT NULL) DESC,
        u.created_at DESC,
        u.id DESC
)
SELECT channels.id, channels.app_id, channels.branch_id, channels.name, channels.created_at, channels.branch_surfing_enabled, channels.branch_surfing_pattern, branches.name as branch_name,
    cr.id AS rollout_id,
    rb.name AS rollout_branch_name,
    cr.percentage AS rollout_percentage,
    cr.created_at AS rollout_created_at,
    cr.updated_at AS rollout_updated_at,
    bcu.runtime_version AS branch_current_runtime_version,
    bcu.commit_hash AS branch_current_commit_hash,
    bcu.created_at AS branch_current_update_created_at,
    bcu.rollout_percentage AS branch_current_rollout_percentage,
    rcu.runtime_version AS rollout_branch_current_runtime_version,
    rcu.commit_hash AS rollout_branch_current_commit_hash,
    rcu.created_at AS rollout_branch_current_update_created_at,
    rcu.rollout_percentage AS rollout_branch_current_rollout_percentage
FROM channels
LEFT JOIN branches ON channels.branch_id = branches.id AND branches.app_id = channels.app_id
LEFT JOIN channel_rollouts cr ON cr.channel_id = channels.id
LEFT JOIN branches rb ON cr.rollout_branch_id = rb.id
LEFT JOIN current_updates bcu ON bcu.branch_id = channels.branch_id
LEFT JOIN current_updates rcu ON rcu.branch_id = cr.rollout_branch_id
WHERE channels.app_id = $1
ORDER BY channels.created_at ASC
`,
  getChannelBranchSurfing: `-- name: GetChannelBranchSurfing :one
SELECT branch_surfing_enabled, branch_surfing_pattern
FROM channels
WHERE app_id = $1 AND name = $2
`,
  updateChannelBranchSurfing: `-- name: UpdateChannelBranchSurfing :execresult
UPDATE channels
SET branch_surfing_enabled = $3, branch_surfing_pattern = $4
WHERE app_id = $1 AND name = $2
`,
  getUpdatesByByBranchNameAndRuntimeVersion: `-- name: GetUpdatesByByBranchNameAndRuntimeVersion :many
SELECT u.id, u.update_uuid, u.update_type, u.created_at, u.commit_hash, u.platform, u.message, u.checked_at, u.rollout_percentage, u.control_update_id, u.publish_group
FROM updates u
JOIN runtime_versions rv ON u.runtime_version_id = rv.id
JOIN branches b ON u.branch_id = b.id
JOIN apps a ON b.app_id = a.id
WHERE a.id = $1\x20
  AND rv.version = $2\x20
  AND b.name = $3
  AND u.checked_at IS NOT NULL
ORDER BY u.created_at DESC
`,
  getChannelBranchMapping: `-- name: GetChannelBranchMapping :one
SELECT c.id, b.name AS branch_name,
    cr.id AS rollout_id,
    rb.name AS rollout_branch_name,
    cr.percentage AS rollout_percentage
FROM channels c
JOIN branches b ON c.branch_id = b.id AND b.app_id = c.app_id
LEFT JOIN channel_rollouts cr ON cr.channel_id = c.id
LEFT JOIN branches rb ON cr.rollout_branch_id = rb.id
WHERE c.app_id = $1 AND c.name = $2
`,
};

const ctx = { signal: new AbortController().signal };
const appId = "AABBCCDD-1111-2222-3333-445566778899";
const pgAppId = "aabbccdd-1111-2222-3333-445566778899";
const rolloutId = "01234567-89ab-4def-8123-456789abcdef";
const noRows = new Error("no rows in result set");

class WrappedError extends Error {
  readonly code = "";
  readonly causes: unknown[];

  constructor(message: string, causes: unknown[]) {
    super(message, { cause: causes[0] });
    this.causes = causes;
  }
}

class PgError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function errorTree(err: unknown): unknown[] {
  return err instanceof WrappedError ? [err, ...err.causes.flatMap(errorTree)] : [err];
}

function fixture(...answers: unknown[]) {
  const queries: [RequestContext, string, readonly unknown[]][] = [];
  const updates: unknown[][] = [];
  const uuidInputs: string[] = [];
  const domainErrors: [string, string, string, Error][] = [];
  const uuidValues = new Map([[appId, pgAppId], ["invalid UUID", null]]);
  const current = { runtimeVersion: "2.0", commitHash: "abc", createdAt: "2026-07-02T03:04:05Z", rolloutPercentage: 0n };
  const rolloutCurrent = { runtimeVersion: "2.1", commitHash: "def", createdAt: "2026-07-03T03:04:05Z", rolloutPercentage: null };
  const engine: QueryExecutor = {
    async execute(context, sql, params) {
      queries.push([context, sql, params]);
      assert.strictEqual(context, ctx);
      assert.ok(answers.length > 0, "unexpected database call");
      const result = answers.shift();
      if (result instanceof Error) {
        throw result;
      }
      // The particular query's result is supplied by each fixture.
      return result as never;
    },
  };
  function domainError<Code extends string>(code: Code, resource: string, identifier: string, message: string) {
    const err = Object.assign(new Error(message), { name: code, code, resource, identifier, causes: [] });
    domainErrors.push([code, resource, identifier, err]);
    return err;
  }
  const deps: ChannelPostgresDependencies = {
    toPgUuid(input) {
      uuidInputs.push(input);
      assert.ok(uuidValues.has(input), "unexpected UUID input");
      return uuidValues.get(input) ?? null;
    },
    isUniqueViolation(err) {
      const pgError = errorTree(err).find((item) => item instanceof PgError);
      return pgError instanceof PgError && pgError.code === "23505";
    },
    errNoRows: noRows,
    errorsIs: (err, target) => errorTree(err).includes(target),
    wrapError: (message, cause) => new WrappedError(message, [cause]),
    errResourceAlreadyExists: (resource, identifier) => domainError(
      "ErrResourceAlreadyExists", resource, identifier,
      'cannot create channel: a resource with identifier "prod (appId: AABBCCDD-1111-2222-3333-445566778899)" already exists.',
    ),
    errResourceNotFound: (resource, identifier) => domainError(
      "ErrResourceNotFound", resource, identifier,
      'channel with identifier "prod (appId: AABBCCDD-1111-2222-3333-445566778899)" not found.',
    ),
    branchUpdateState(...args) {
      updates.push(args);
      return new Map<string, typeof current | typeof rolloutCurrent>([
        ["2.0", current], ["2.1", rolloutCurrent],
      ]).get(args[0] ?? "") ?? null;
    },
  };
  return { repo: newPostgresChannelRepository(engine, deps), queries, updates, uuidInputs, domainErrors };
}

const emptyRow: GetChannelsByAppIdRow = {
  id: 9223372036854775807n,
  appId: pgAppId,
  branchId: null,
  name: "unmapped",
  createdAt: null,
  branchSurfingEnabled: false,
  branchSurfingPattern: "",
  branchName: null,
  rolloutId: null,
  rolloutBranchName: null,
  rolloutPercentage: null,
  rolloutCreatedAt: null,
  rolloutUpdatedAt: null,
  branchCurrentRuntimeVersion: null,
  branchCurrentCommitHash: null,
  branchCurrentUpdateCreatedAt: null,
  branchCurrentRolloutPercentage: null,
  rolloutBranchCurrentRuntimeVersion: null,
  rolloutBranchCurrentCommitHash: null,
  rolloutBranchCurrentUpdateCreatedAt: null,
  rolloutBranchCurrentRolloutPercentage: null,
};

test("all eight executed SQL constants match the sqlc bytes", () => {
  const actual = {
    insertChannel, deleteChannelByName, getChannelNamesByBranchName, getChannelsByAppId,
    getChannelBranchSurfing, updateChannelBranchSurfing, getUpdatesByByBranchNameAndRuntimeVersion,
    getChannelBranchMapping,
  };
  for (const name of Object.keys(golden) as (keyof typeof golden)[]) {
    assert.deepEqual(Buffer.from(actual[name]), Buffer.from(golden[name]), name);
  }
});

test("query calls bind in sqlc placeholder order and preserve nil, UUID and int64", async () => {
  const update: GetUpdatesByByBranchNameAndRuntimeVersionRow = {
    id: 9223372036854775807n,
    updateUuid: rolloutId,
    updateType: 0,
    createdAt: "2026-05-05T06:07:08.000009Z",
    commitHash: "abc",
    platform: "ios",
    message: null,
    checkedAt: "2026-05-05T06:07:09.000001Z",
    rolloutPercentage: 0,
    controlUpdateId: 9007199254740993n,
    publishGroup: null,
  };
  const { repo, queries, uuidInputs } = fixture(
    9007199254740993n, 9223372036854775807n, 1n, ["prod", "beta"], null,
    { branchSurfingEnabled: false, branchSurfingPattern: "release/*" }, 1n,
    [update], { branchName: "main", id: 9007199254740993n, rolloutId, rolloutBranchName: "beta", rolloutPercentage: 0 },
  );
  assert.equal(await repo.insertChannel(ctx, appId, 9007199254740993n, "prod"), 9007199254740993n);
  assert.equal(await repo.insertChannel(ctx, "invalid UUID", null, "beta"), 9223372036854775807n);
  assert.equal(await repo.deleteChannel(ctx, "prod", appId), undefined);
  assert.deepEqual(await repo.getChannelNameByBranchName(ctx, appId, "main"), ["prod", "beta"]);
  assert.deepEqual(await repo.getChannels(ctx, appId), []);
  assert.deepEqual(await repo.getBranchSurfing(ctx, appId, "prod"), { enabled: false, pattern: "release/*" });
  assert.equal(await repo.setBranchSurfing(ctx, appId, "prod", { enabled: true, pattern: "beta/*" }), undefined);
  assert.deepEqual(await repo.getUpdatesByRunTimeVersionAndBranchName(ctx, appId, "2.0", "main"), [update]);
  assert.deepEqual(await repo.getChannelBranchMapping(ctx, appId, "prod"), {
    id: "9007199254740993", branchName: "main",
    rollout: { id: rolloutId, branchName: "beta", percentage: 0n },
  });
  assert.deepEqual(queries, [
    [ctx, golden.insertChannel, [pgAppId, 9007199254740993n, "prod"]],
    [ctx, golden.insertChannel, [null, null, "beta"]],
    [ctx, golden.deleteChannelByName, ["prod", pgAppId]],
    [ctx, golden.getChannelNamesByBranchName, ["main", pgAppId]],
    [ctx, golden.getChannelsByAppId, [pgAppId]],
    [ctx, golden.getChannelBranchSurfing, [pgAppId, "prod"]],
    [ctx, golden.updateChannelBranchSurfing, [pgAppId, "prod", true, "beta/*"]],
    [ctx, golden.getUpdatesByByBranchNameAndRuntimeVersion, [pgAppId, "2.0", "main"]],
    [ctx, golden.getChannelBranchMapping, [pgAppId, "prod"]],
  ]);
  assert.deepEqual(uuidInputs, [appId, "invalid UUID", appId, appId, appId, appId, appId, appId, appId]);
});

test("list mapping preserves nullable fields, offsets, rollout zero and branch update inputs", async () => {
  const row: GetChannelsByAppIdRow = {
    ...emptyRow,
    id: 9007199254740993n,
    branchId: 9223372036854775807n,
    name: "prod",
    createdAt: "2026-07-01T12:01:02.123456789+05:30",
    branchSurfingEnabled: true,
    branchSurfingPattern: "release/*",
    branchName: "main",
    rolloutId,
    rolloutBranchName: "beta",
    rolloutPercentage: 0,
    rolloutCreatedAt: "2026-07-03T12:01:02.123456Z",
    rolloutUpdatedAt: "2026-07-04T12:01:02.000001-04:00",
    branchCurrentRuntimeVersion: "2.0",
    branchCurrentCommitHash: "abc",
    branchCurrentUpdateCreatedAt: "2026-07-02T03:04:05.000001Z",
    branchCurrentRolloutPercentage: 0,
    rolloutBranchCurrentRuntimeVersion: "2.1",
    rolloutBranchCurrentCommitHash: "def",
    rolloutBranchCurrentUpdateCreatedAt: "2026-07-03T03:04:05.123456Z",
  };
  const { repo, updates } = fixture([row, emptyRow]);
  assert.deepEqual(await repo.getChannels(ctx, appId), [{
    releaseChannelName: "prod", releaseChannelId: "9007199254740993",
    branchName: "main", branchId: "9223372036854775807", createdAt: "2026-07-01T12:01:02+05:30",
    branchCurrentUpdate: { runtimeVersion: "2.0", commitHash: "abc", createdAt: "2026-07-02T03:04:05Z", rolloutPercentage: 0n },
    rolloutBranchCurrentUpdate: { runtimeVersion: "2.1", commitHash: "def", createdAt: "2026-07-03T03:04:05Z", rolloutPercentage: null },
    rollout: {
      id: rolloutId, channelName: "prod", defaultBranchName: "main", rolloutBranchName: "beta",
      percentage: 0n, createdAt: "2026-07-03T12:01:02Z", updatedAt: "2026-07-04T12:01:02-04:00",
    },
    branchSurfing: { enabled: true, pattern: "release/*" },
  }, {
    releaseChannelName: "unmapped", releaseChannelId: "9223372036854775807",
    branchName: null, branchId: null, createdAt: null,
    branchCurrentUpdate: null, rolloutBranchCurrentUpdate: null, rollout: null,
    branchSurfing: { enabled: false, pattern: "" },
  }]);
  assert.deepEqual(updates, [
    ["2.0", "abc", "2026-07-02T03:04:05.000001Z", 0],
    ["2.1", "def", "2026-07-03T03:04:05.123456Z", null],
    [null, null, null, null],
    [null, null, null, null],
  ]);
});

test("list rollout requires all four values, but permits empty names and uses zero time for null rollout dates", async () => {
  const row = { ...emptyRow, branchName: "", rolloutId, rolloutBranchName: "", rolloutPercentage: 0 };
  const { repo } = fixture([
    { ...row, rolloutId: null },
    { ...row, branchName: null },
    { ...row, rolloutBranchName: null },
    { ...row, rolloutPercentage: null },
    { ...row, createdAt: "infinity" },
  ]);
  const result = await repo.getChannels(ctx, appId);
  assert.deepEqual(result.map((item) => item.rollout), [null, null, null, null, {
    id: rolloutId, channelName: "unmapped", defaultBranchName: "", rolloutBranchName: "",
    percentage: 0n, createdAt: "0001-01-01T00:00:00Z", updatedAt: "0001-01-01T00:00:00Z",
  }]);
  assert.equal(result[4].createdAt, "0001-01-01T00:00:00Z");
});

test("resolution rollout requires UUID, rollout branch name and percentage", async () => {
  const row = { id: 5n, branchName: "main", rolloutId, rolloutBranchName: "beta", rolloutPercentage: 100 };
  const { repo } = fixture(
    { ...row, rolloutId: null }, { ...row, rolloutBranchName: null }, { ...row, rolloutPercentage: null },
  );
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await repo.getChannelBranchMapping(ctx, appId, "prod"), {
      id: "5", branchName: "main", rollout: null,
    });
  }
});

test("direct query methods preserve nil slices and error identity", async () => {
  const failed = new Error("read failed");
  const { repo } = fixture(null, null, failed, failed);
  assert.equal(await repo.getChannelNameByBranchName(ctx, appId, "main"), null);
  assert.equal(await repo.getUpdatesByRunTimeVersionAndBranchName(ctx, appId, "2.0", "main"), null);
  await assert.rejects(repo.getChannelNameByBranchName(ctx, appId, "main"), (err) => err === failed);
  await assert.rejects(repo.getUpdatesByRunTimeVersionAndBranchName(ctx, appId, "2.0", "main"), (err) => err === failed);
});

test("unique violation maps to ErrResourceAlreadyExists through the domain error seam", async () => {
  const { repo, domainErrors } = fixture(
    new WrappedError("driver: duplicate key", [new PgError("23505", "duplicate key")]),
  );
  await assert.rejects(repo.insertChannel(ctx, appId, null, "prod"), {
    name: "ErrResourceAlreadyExists",
    code: "ErrResourceAlreadyExists",
    message: 'cannot create channel: a resource with identifier "prod (appId: AABBCCDD-1111-2222-3333-445566778899)" already exists.',
    resource: "channel",
    identifier: `prod (appId: ${appId})`,
  });
  assert.deepEqual(domainErrors.map((item) => item.slice(0, 3)), [
    ["ErrResourceAlreadyExists", "channel", `prod (appId: ${appId})`],
  ]);
});

test("zero affected rows map both mutations to fresh ErrResourceNotFound errors", async () => {
  const { repo, domainErrors } = fixture(0n, 0n);
  const expected = {
    name: "ErrResourceNotFound",
    code: "ErrResourceNotFound",
    message: 'channel with identifier "prod (appId: AABBCCDD-1111-2222-3333-445566778899)" not found.',
    resource: "channel",
    identifier: `prod (appId: ${appId})`,
  };
  await assert.rejects(repo.deleteChannel(ctx, "prod", appId), expected);
  await assert.rejects(repo.setBranchSurfing(ctx, appId, "prod", { enabled: false, pattern: "" }), expected);
  assert.equal(domainErrors.length, 2);
  assert.notStrictEqual(domainErrors[0][3], domainErrors[1][3]);
});

test("no rows, including wrapped identity, becomes nil success for both single-row lookups", async () => {
  const { repo } = fixture(noRows, new WrappedError("query failed", [new Error("other"), noRows]));
  assert.equal(await repo.getBranchSurfing(ctx, appId, "prod"), null);
  assert.equal(await repo.getChannelBranchMapping(ctx, appId, "prod"), null);
});

test("ordinary failures keep exact wrapping text and cause at each wrapping method", async () => {
  const cause = new PgError("23503", "no rows in result set");
  const { repo } = fixture(cause, cause, cause, cause, cause, cause);
  const cases: [() => Promise<unknown>, string][] = [
    [() => repo.insertChannel(ctx, appId, null, "prod"), "failed to create channel in database: no rows in result set"],
    [() => repo.deleteChannel(ctx, "prod", appId), "failed to delete channel from database: no rows in result set"],
    [() => repo.getChannels(ctx, appId), "failed to retrieve channels from database: no rows in result set"],
    [() => repo.getBranchSurfing(ctx, appId, "prod"), "failed to retrieve channel branch surfing from database: no rows in result set"],
    [() => repo.setBranchSurfing(ctx, appId, "prod", { enabled: false, pattern: "" }), "failed to update channel branch surfing in database: no rows in result set"],
    [() => repo.getChannelBranchMapping(ctx, appId, "prod"), "failed to retrieve channel mapping from database: no rows in result set"],
  ];
  for (const [run, message] of cases) {
    await assert.rejects(run, (err) => {
      assert.ok(err instanceof WrappedError);
      assert.equal(err.message, message);
      assert.strictEqual(err.cause, cause);
      assert.deepEqual(err.causes, [cause]);
      return true;
    });
  }
});
