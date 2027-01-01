# Upstream diff: 61d8373..6c8db84 (refs/remotes/upstream/release)

- From (last synchronized): `61d837359c7fe6fc6f40d3f960ca18df753aec4e`
- To (refs/remotes/upstream/release): `6c8db842db761fffe1c755247623b8df1b59048c`
- New commits: 2 (security-flagged: 0)
- Changed files: 15 (ee: 0, non-ee: 15, must-apply candidates: 5)

## Commits

- `b70d1c3` 2026-12-29 fix: stale manifest after a publish (#340)
- `6c8db84` 2026-12-29 fix: answer 404 when finishing a publish on a deleted branch (#342)

## Changed files (non-ee)

| change | upstream path | +/− | TS counterpart | status | classification |
|---|---|---|---|---|---|
| M | `internal/expoimport/history.go` | 4/6 | `internal/expoimport/history.ts` | ported | manual (classify per commit) |
| M | `internal/handlers/dashboard/rollouts_handler.go` | 2/3 | `internal/handlers/dashboard/rollouts_handler.ts` | ported | must-apply candidate (protocol/signing/security) |
| M | `internal/handlers/upload_handler.go` | 6/0 | `internal/handlers/upload_handler.ts` | ported | manual (classify per commit) |
| M | `internal/repository/rollout_postgres_test.go` | 11/0 | — | excluded | must-apply candidate (protocol/signing/security) |
| M | `internal/repository/update_postgres.go` | 1/2 | `internal/repository/update_postgres.ts` | ported | manual (classify per commit) |
| M | `internal/services/branch_service.go` | 1/2 | `internal/services/branch_service.ts` | ported | manual (classify per commit) |
| M | `internal/services/deployment_dedup_test.go` | 51/0 | `internal/bucket/bucket.test.ts` | ported | manual (classify per commit) |
| M | `internal/services/deployment_service.go` | 23/5 | `internal/services/deployment_service.ts` | ported | manual (classify per commit) |
| M | `internal/services/protocol_cache.go` | 19/2 | `internal/services/protocol_cache.ts` | ported | must-apply candidate (protocol/signing/security) |
| M | `internal/services/protocol_cache_test.go` | 41/0 | `internal/services/stage9_p0_gaps.test.ts` | ported | must-apply candidate (protocol/signing/security) |
| M | `internal/services/update_service.go` | 3/1 | `internal/services/update_service.ts` | ported | manual (classify per commit) |
| M | `internal/update/updates.go` | 2/2 | `internal/update/updates.ts` | ported | manual (classify per commit) |
| M | `test/cache_keys_test.go` | 1/1 | `internal/services/stage9_p0_gaps.test.ts` | ported | manual (classify per commit) |
| M | `test/manifest_test.go` | 2/2 | — | excluded | must-apply candidate (protocol/signing/security) |
| M | `test/requestUpload_test.go` | 1/1 | `internal/handlers/handlers.test.ts` | ported | manual (classify per commit) |

## Impact expansion

### `internal/expoimport/history.go`
- Changed functions: `invalidateHistoryServingCaches`
- TS references to `invalidateHistoryServingCaches` (as `invalidateHistoryServingCaches`): only in the TS counterpart

### `internal/handlers/dashboard/rollouts_handler.go`
- Changed functions: `invalidateUpdateRolloutCaches`
- TS references to `invalidateUpdateRolloutCaches` (as `invalidateUpdateRolloutCaches`): only in the TS counterpart

### `internal/handlers/upload_handler.go`
- Changed functions: `MarkUpdateAsUploadedHandler`
- TS references to `MarkUpdateAsUploadedHandler` (as `markUpdateAsUploadedHandler`): `internal/handlers/handlers.test.ts`, `internal/router/routes_publish.ts`, `internal/router/test_helpers.ts`
- Related tests: `internal/handlers/handlers.test.ts`

### `internal/repository/update_postgres.go`
- Changed functions: `MarkUpdateAsChecked`
- TS references to `MarkUpdateAsChecked` (as `markUpdateAsChecked`): `internal/database/postgres/pgdb/db.ts`, `internal/database/postgres/pgdb/queries.sql.ts`, `internal/repository/errors.ts`, `internal/repository/update_bucket.test.ts`, `internal/repository/update_bucket.ts`, `internal/repository/update_postgres.test.ts`, `internal/services/deployment_service.ts`, `internal/services/prewarm.ts`, `internal/services/update_service.ts`
- Related tests: `internal/repository/update_bucket.test.ts`, `internal/repository/update_postgres.test.ts`

### `internal/services/branch_service.go`
- Changed functions: `DeleteBranch`
- TS references to `DeleteBranch` (as `deleteBranch`): `apps/dashboard/src/lib/api.ts`, `apps/dashboard/src/pages/Updates/components/BranchesTable/index.tsx`, `internal/bucket/bucket.test.ts`, `internal/bucket/patches.ts`, `internal/handlers/dashboard/branches_handler.ts`, `internal/mcptools/manage_branches.ts`, `internal/mcptools/register.ts`, `internal/mcptools/test_helpers.ts`, `internal/mcptools/write_tools.test.ts`, `internal/services/auth.test.ts`, `internal/services/services.test.ts`, `internal/services/storage.ts`
- Related tests: `internal/bucket/bucket.test.ts`, `internal/mcptools/write_tools.test.ts`, `internal/services/auth.test.ts`, `internal/services/services.test.ts`

### `internal/services/deployment_dedup_test.go`
- Related tests: `internal/bucket/bucket.test.ts`

### `internal/services/deployment_service.go`
- Changed functions: `MarkUpdateAsChecked`, `ProcessUploadedUpdate`, `verifyAndPublishUploadedUpdate`
- TS references to `MarkUpdateAsChecked` (as `markUpdateAsChecked`): `internal/database/postgres/pgdb/db.ts`, `internal/database/postgres/pgdb/queries.sql.ts`, `internal/repository/errors.ts`, `internal/repository/update_bucket.test.ts`, `internal/repository/update_bucket.ts`, `internal/repository/update_postgres.test.ts`, `internal/repository/update_postgres.ts`, `internal/services/prewarm.ts`, `internal/services/update_service.ts`
- TS references to `ProcessUploadedUpdate` (as `processUploadedUpdate`): `internal/handlers/dashboard/dashboard_handlers.test.ts`, `internal/handlers/handlers.test.ts`, `internal/handlers/upload_handler.ts`
- TS references to `verifyAndPublishUploadedUpdate` (as `verifyAndPublishUploadedUpdate`): only in the TS counterpart
- Related tests: `internal/handlers/dashboard/dashboard_handlers.test.ts`, `internal/handlers/handlers.test.ts`, `internal/repository/update_bucket.test.ts`, `internal/repository/update_postgres.test.ts`

### `internal/services/protocol_cache.go`
- Changed functions: `ForgetLastUpdate`, `forgetAppConfig`, `lastUpdateGenerationCacheKey`
- TS references to `ForgetLastUpdate` (as `forgetLastUpdate`): `internal/expoimport/history.ts`, `internal/handlers/dashboard/dashboard_handlers.test.ts`, `internal/handlers/dashboard/rollouts_handler.ts`, `internal/services/branch_service.ts`, `internal/services/deployment_service.ts`, `internal/services/update_service.ts`
- TS references to `forgetAppConfig` (as `forgetAppConfig`): `internal/services/signing_keys.ts`
- TS references to `lastUpdateGenerationCacheKey` (as `lastUpdateGenerationCacheKey`): `internal/services/update_service.ts`
- Related tests: `internal/handlers/dashboard/dashboard_handlers.test.ts`

### `internal/services/protocol_cache_test.go`
- Related tests: `internal/services/stage9_p0_gaps.test.ts`

### `internal/services/update_service.go`
- Changed functions: `getLatestUpdateEnvelope`
- TS references to `getLatestUpdateEnvelope` (as `getLatestUpdateEnvelope`): `internal/services/prewarm.ts`

### `internal/update/updates.go`
- Changed functions: `ComputeLastUpdateCacheKey`
- TS references to `ComputeLastUpdateCacheKey` (as `computeLastUpdateCacheKey`): `internal/services/protocol_cache.ts`, `internal/services/update_service.ts`, `internal/update/updates.test.ts`, `scripts/porting/pilot/idiomatic/internal/update/updates.ts`, `scripts/porting/pilot/src/internal/update/updates.ts`
- Related tests: `internal/update/updates.test.ts`

### `test/cache_keys_test.go`
- Related tests: `internal/services/stage9_p0_gaps.test.ts`

### `test/requestUpload_test.go`
- Related tests: `internal/handlers/handlers.test.ts`

## Manual review required

- internal/handlers/dashboard/rollouts_handler.go: recorded divergence ("async handlers/router over web Request/Response; seams deleted, home-package wir…") — re-check the intentional difference still holds
- internal/handlers/upload_handler.go: recorded divergence ("async handlers/router over web Request/Response; seams deleted, home-package wir…") — re-check the intentional difference still holds
- internal/repository/rollout_postgres_test.go: recorded divergence ("covered by black-box/stateful judge, not file-ported…") — re-check the intentional difference still holds
- internal/repository/update_postgres.go: recorded divergence ("D-4 executor seam closed by platform postgres adapters (pg/deno); D-5 xact advis…") — re-check the intentional difference still holds
- internal/services/deployment_dedup_test.go: recorded divergence ("test consolidated into internal/bucket/bucket.test.ts; no 1:1 test file…") — re-check the intentional difference still holds
- internal/services/protocol_cache_test.go: recorded divergence ("test consolidated into internal/services/stage9_p0_gaps.test.ts; no 1:1 test fil…") — re-check the intentional difference still holds
- internal/update/updates.go: recorded divergence ("async AbortSignal; fail-closed store resolution; hash-verified promote/sourcemap…") — re-check the intentional difference still holds
- test/cache_keys_test.go: recorded divergence ("test consolidated into internal/services/stage9_p0_gaps.test.ts; no 1:1 test fil…") — re-check the intentional difference still holds
- test/manifest_test.go: recorded divergence ("covered by black-box/stateful judge, not file-ported…") — re-check the intentional difference still holds
- test/requestUpload_test.go: recorded divergence ("test consolidated into internal/handlers/handlers.test.ts; no 1:1 test file…") — re-check the intentional difference still holds
