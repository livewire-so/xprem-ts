# Stage 9 shard C: Go test audit (151 pending test rows)

Base `5404ccf`. Decision (stage8-ledger-disposition.md section 5):
no full translation of the 94 counterpart-less Go tests; judge
replacement + P0 gaps only. This shard does not modify
`MAPPING.tsv`; dispositions are in
`docs/porting/stage9-ledger-gotests.tsv` (151 rows, all terminal:
ported 133, excluded 18, pending 0).

## 1. The 57 with a `.test.ts` counterpart: gate result 57 pass, 0 fail

Method (not full re-read of 8,481 LOC):

1. Per file, extract Go `Test*` function names, `t.Run` subtests and
   table-case names, and TS `test()/it()/describe()` titles; compare
   counts and assertion counts (Go assert/require/t.Error vs TS
   assert/expect). Totals: 339 Go test functions vs 522 TS titles,
   930 vs 1,548 assertion call sites, no `skip`/`todo` in any of
   the 57 TS files.
2. Token check: for each Go test function, split the name into words
   and flag functions whose distinctive words are absent from the TS
   file body. Only 7 functions in 3 files flagged; all sample-read:
   - `config/apps_test.go`: too-long id, concurrency, whitespace trim
     are all asserted under differently worded titles
     (`validateApp id length bounds`, `lookup under repeated
     concurrent reads`, `legacyFallbackAppId` padded-id case).
   - `internal/bsdiff/bsdiff_test.go`: `TestMain` is harness;
     determinism is asserted serially (concurrency has no TS
     analogue); `TestLargeBundles` is env-gated and skipped in Go
     itself, not ported.
   - `internal/middleware/logging_middleware_test.go`:
     `TestLoggingMiddlewarePreservesFlush` has no TS surface; the
     Fetch-shape streaming divergence is already recorded in
     `logging_middleware.ts`.
3. Inclusion in the test run: 53 of 57 were in the explicit Node
   list in `.github/workflows/judge.yml`. The 4 missing were
   `internal/bsdiff/{bsdiff,scenarios,sparse}.test.ts` and
   `internal/database/postgres/pgtest/pgtest.test.ts`
   (`scenarios.test.ts` is a helper with no tests of its own,
   imported by `bsdiff.test.ts`/`bspatch.test.ts`). Stage 9 adds
   `bsdiff.test.ts`, `sparse.test.ts` and `pgtest/*.test.ts` to
   the judge.yml Node list, so all 57 now run in CI.
4. Execution: `node --test` over all 57 files: 616 tests,
   616 pass, 0 fail/skip/todo (105s, dominated by bsdiff).

| Go test | Go funcs | TS titles | Go asserts | TS asserts | CI before stage 9 |
|---|---:|---:|---:|---:|---|
| `config/apps_test.go` | 32 | 22 | 76 | 58 | yes |
| `config/config_test.go` | 23 | 24 | 41 | 112 | yes |
| `internal/branch/branch_test.go` | 1 | 1 | 1 | 1 | yes |
| `internal/branch/pattern_test.go` | 2 | 5 | 6 | 4 | yes |
| `internal/bsdiff/bsdiff_test.go` | 14 | 12 | 48 | 29 | no, added |
| `internal/bsdiff/bspatch_test.go` | 6 | 10 | 19 | 13 | yes |
| `internal/bsdiff/scenarios_test.go` | 0 | 0 | 0 | 0 | no, added |
| `internal/bsdiff/sparse_test.go` | 5 | 5 | 11 | 11 | no, added |
| `internal/bucket/keys_test.go` | 6 | 7 | 37 | 35 | yes |
| `internal/bucketmigrations/20260422_v2_scope_data_under_appid/20260422_v2_scope_data_under_appid_test.go` | 2 | 3 | 6 | 6 | yes |
| `internal/cache/cache_test.go` | 6 | 21 | 12 | 101 | yes |
| `internal/cache/local_cache_incr_test.go` | 7 | 8 | 24 | 12 | yes |
| `internal/cache/local_cache_sweep_test.go` | 5 | 6 | 20 | 14 | yes |
| `internal/cdn/cdn_test.go` | 19 | 24 | 34 | 37 | yes |
| `internal/cdn/cloudfront_secret_test.go` | 1 | 1 | 9 | 4 | yes |
| `internal/cdn/patch_redirect_test.go` | 3 | 3 | 6 | 5 | yes |
| `internal/crypto/crypto_test.go` | 11 | 16 | 39 | 112 | yes |
| `internal/crypto/password_test.go` | 4 | 7 | 15 | 23 | yes |
| `internal/database/postgres/migrations/backfill_update_asset_mapping_test.go` | 1 | 4 | 28 | 9 | yes |
| `internal/database/postgres/migrations/migrate_infra_to_db_test.go` | 2 | 13 | 2 | 25 | yes |
| `internal/database/postgres/migrations/seed_first_admin_user_test.go` | 5 | 9 | 9 | 15 | yes |
| `internal/database/postgres/pgtest/pgtest_test.go` | 4 | 7 | 6 | 12 | no, added |
| `internal/helpers/auth_test.go` | 3 | 7 | 7 | 23 | yes |
| `internal/helpers/client_ip_test.go` | 1 | 1 | 2 | 2 | yes |
| `internal/keyStore/keyStore_test.go` | 12 | 9 | 28 | 61 | yes |
| `internal/mcptools/get_apps_test.go` | 2 | 4 | 5 | 8 | yes |
| `internal/mcptools/tools_test.go` | 7 | 17 | 19 | 58 | yes |
| `internal/mcptools/whoami_test.go` | 3 | 7 | 10 | 18 | yes |
| `internal/mcptools/write_tools_test.go` | 12 | 15 | 41 | 40 | yes |
| `internal/metrics/metrics_test.go` | 11 | 15 | 23 | 45 | yes |
| `internal/middleware/auth_middleware_test.go` | 2 | 9 | 11 | 21 | yes |
| `internal/middleware/cors_middleware_test.go` | 3 | 5 | 6 | 10 | yes |
| `internal/middleware/dashboard_only_middleware_test.go` | 4 | 4 | 4 | 4 | yes |
| `internal/middleware/logging_middleware_test.go` | 5 | 7 | 13 | 19 | yes |
| `internal/middleware/oauth_middleware_test.go` | 6 | 6 | 18 | 17 | yes |
| `internal/middleware/read_deadline_middleware_test.go` | 3 | 5 | 9 | 9 | yes |
| `internal/middleware/request_meta_middleware_test.go` | 2 | 3 | 3 | 5 | yes |
| `internal/objectstore/s3_test.go` | 1 | 19 | 2 | 57 | yes |
| `internal/objectstore/store_test.go` | 9 | 34 | 48 | 143 | yes |
| `internal/providers/aws/aws_test.go` | 10 | 14 | 22 | 32 | yes |
| `internal/providers/azure/azure_test.go` | 4 | 10 | 12 | 27 | yes |
| `internal/providers/expo/auth_test.go` | 1 | 1 | 4 | 4 | yes |
| `internal/providers/expo/expo_cache_test.go` | 1 | 2 | 1 | 7 | yes |
| `internal/providers/gcp/secretmanager_test.go` | 8 | 11 | 24 | 34 | yes |
| `internal/ratelimit/ratelimit_test.go` | 19 | 25 | 40 | 46 | yes |
| `internal/repository/update_bucket_test.go` | 1 | 11 | 2 | 41 | yes |
| `internal/rollout/bucketing_test.go` | 5 | 10 | 7 | 18 | yes |
| `internal/router/access_app_test.go` | 7 | 10 | 15 | 26 | yes |
| `internal/router/public_path_test.go` | 1 | 2 | 10 | 11 | yes |
| `internal/router/routes_mcp_test.go` | 1 | 2 | 7 | 8 | yes |
| `internal/router/routes_publish_test.go` | 4 | 4 | 14 | 15 | yes |
| `internal/secretcache/secretcache_test.go` | 15 | 22 | 32 | 48 | yes |
| `internal/types/asset_mapping_test.go` | 1 | 1 | 5 | 5 | yes |
| `internal/types/update_feed_cursor_test.go` | 3 | 3 | 7 | 9 | yes |
| `internal/update/asset_content_type_test.go` | 1 | 1 | 1 | 1 | yes |
| `internal/update/failed_ids_test.go` | 1 | 4 | 2 | 12 | yes |
| `internal/validation/validation_test.go` | 11 | 14 | 27 | 26 | yes |

All 57 -> `ported`.

## 2. The 94 without a counterpart: classification and disposition

P0 = protocol / bucketing / signing / publishing core; P1 = feature,
management, audit, harness. Exactly one disposition per file:
(a) judge case id(s) replace it, (b) consolidated TS test already
covers it, (c) gap. Method: Go function list per file against
consolidated TS suite titles/bodies (`internal/services/{services,
protocol,auth}.test.ts`, `internal/handlers/handlers.test.ts`,
`internal/handlers/dashboard/dashboard_handlers.test.ts`,
`internal/repository/{postgres,update_postgres,bucket}.test.ts`,
`internal/bucket/bucket.test.ts`, `internal/oauth/oauth.test.ts`,
`internal/expoimport/expoimport.test.ts`,
`internal/update/updates.test.ts`, router suites) and the judge
inventory (32 blackbox cases in
`scripts/judge/fixtures/blackbox-cases.json`, golden
rollout/signing/go-json vectors with mutation self-check in
`scripts/judge/run.mjs`, stateful sequences in
`scripts/judge/stateful/stateful_test.go`). Partial coverage is
noted as such in the evidence column; (b) means the main
behaviours are asserted, not that every Go case was re-run.

| Class | (a) judge | (b) consolidated TS | (c) gap | Total |
|---|---:|---:|---:|---:|
| P0 | 5 | 32 | 5 | 42 |
| P1 | 0 | 39 | 13 | 52 |
| Total | 5 | 71 | 18 | 94 |

Ledger outcome: (a) -> `excluded` with judge-replaced note and
divergence `covered by black-box/stateful judge, not file-ported`;
(b) -> `ported`; (c) P0 -> new tests below, then `ported`;
(c) P1 -> `excluded` with reason, not translated.

| Go test | LOC | Funcs | Class | Disp. | Evidence / replacement | Ledger |
|---|---:|---:|---|---|---|---|
| `helm/helm_template_test.go` | 482 | 9 | P1 | (c) | deployment template rendering; TS deployment counterpart is the R5 distribution shard, not translated here | excluded |
| `internal/auditlog/catalog_parity_test.go` | 43 | 1 | P1 | (c) | dashboard catalog parity reads an ee/ path; golden action list pinned in internal/auditlog/auditlog.test.ts, catalog check itself excluded | excluded |
| `internal/branch/empty_pattern_test.go` | 22 | 2 | P0 | (b) | internal/branch/pattern.test.ts (TestEmptyPatternMatchesNothing, TestEmptyPatternMatchesTheEmptyNameEither) | ported |
| `internal/bucket/azure_integration_test.go` | 219 | 5 | P1 | (c) | Azurite emulator integration; wire behaviour in internal/providers/azure/azure_dataplane.test.ts | excluded |
| `internal/bucket/sourcemaps_test.go` | 156 | 7 | P1 | (b) | internal/bucket/bucket.test.ts (sourcemap store titles) | ported |
| `internal/bucket/staging_test.go` | 313 | 8 | P0 | (b) | internal/bucket/bucket.test.ts (promote hash-verified, already-stored shortcut); copy-deadline cases not separately asserted | ported |
| `internal/bucket/stores_test.go` | 230 | 8 | P0 | (b) | internal/bucket/bucket.test.ts (update/patch/instance stores) | ported |
| `internal/bucket/upload_test.go` | 161 | 5 | P0 | (b) | internal/bucket/bucket.test.ts (local presign token pinned, handleUpload hash-verifies) | ported |
| `internal/bucket/v2_migration_test.go` | 172 | 7 | P1 | (b) | internal/bucket/bucket.test.ts (v2 migration titles) | ported |
| `internal/database/postgres/migrations/seal_legacy_keys_test.go` | 299 | 9 | P0 | (b) | internal/database/postgres/migrations/migrate_infra_to_db.test.ts (same TestSealLegacyKeys* names) | ported |
| `internal/expoimport/history_test.go` | 637 | 15 | P1 | (b) | internal/expoimport/expoimport.test.ts (copyHistory titles) | ported |
| `internal/expoimport/service_test.go` | 547 | 16 | P1 | (b) | internal/expoimport/expoimport.test.ts (plan/import titles) | ported |
| `internal/handlers/branch_list_handler_test.go` | 352 | 11 | P0 | (a) | judge blackbox branch-lists, branch-lists-all, branch-lists-missing-channel, branch-lists-invalid-platform, branch-lists-surf-blocked-channel; unit: internal/handlers/handlers.test.ts handleBranchList | excluded |
| `internal/handlers/dashboard/apps_handler_test.go` | 279 | 6 | P1 | (b) | internal/handlers/dashboard/dashboard_handlers.test.ts (getApps filter, certificate download) | ported |
| `internal/handlers/dashboard/channels_branch_surfing_test.go` | 114 | 4 | P1 | (b) | internal/handlers/dashboard/dashboard_handlers.test.ts (setBranchSurfing requires explicit pattern) | ported |
| `internal/handlers/dashboard/password_change_handler_test.go` | 176 | 3 | P1 | (b) | internal/handlers/dashboard/dashboard_handlers.test.ts (change password titles) + internal/services/auth.test.ts | ported |
| `internal/handlers/dashboard/password_reset_handler_test.go` | 155 | 8 | P1 | (b) | internal/handlers/dashboard/dashboard_handlers.test.ts (reset requires admin); admin/SSO matrix partial | ported |
| `internal/handlers/dashboard/publish_handler_test.go` | 66 | 2 | P0 | (b) | internal/handlers/handlers.test.ts (rollback/republish error mapping) | ported |
| `internal/handlers/errors_test.go` | 22 | 1 | P1 | (b) | internal/handlers/handlers.test.ts (renderError problem JSON) | ported |
| `internal/handlers/manifest_params_test.go` | 206 | 9 | P0 | (b) | internal/handlers/handlers.test.ts (manifestParams titles, signing key negotiation, requestedBranch bound) | ported |
| `internal/handlers/publish_group_params_test.go` | 86 | 4 | P0 | (b) | internal/handlers/handlers.test.ts (parsePublishGroup ignores stateless, normalizes in DB mode) | ported |
| `internal/oauth/authorize_test.go` | 201 | 6 | P1 | (b) | internal/oauth/oauth.test.ts (authorize/consent titles) | ported |
| `internal/oauth/handler_test.go` | 259 | 7 | P1 | (b) | internal/oauth/oauth.test.ts (metadata and CORS, register titles) | ported |
| `internal/oauth/token_test.go` | 257 | 5 | P1 | (b) | internal/oauth/oauth.test.ts (exchange, refresh, replay titles) | ported |
| `internal/providers/aws/signing_keys_test.go` | 39 | 3 | P0 | (b) | internal/services/signingkeytest/signingkeytest.test.ts (signing keys against fake AWS Secrets Manager) + internal/keyStore/keyStore.test.ts | ported |
| `internal/providers/gcp/app_creation_test.go` | 205 | 4 | P1 | (c) | app-creation refusal when a known secret became unreadable; only secret-read sharing covered in internal/secretcache/secretcache.test.ts | excluded |
| `internal/providers/gcp/export_test.go` | 22 | 0 | P1 | (c) | test helper (fake Secret Manager exporters), no behaviour of its own; TS suites use own fakes | excluded |
| `internal/providers/gcp/signing_keys_test.go` | 33 | 1 | P0 | (b) | internal/services/signingkeytest/signingkeytest.test.ts + internal/providers/gcp/secretmanager.test.ts | ported |
| `internal/repository/asset_mapping_postgres_test.go` | 50 | 2 | P1 | (b) | internal/repository/update_postgres.test.ts + internal/types/asset_mapping.test.ts; real-DB round trip not re-run | ported |
| `internal/repository/branch_postgres_test.go` | 116 | 3 | P1 | (b) | internal/repository/postgres.test.ts (branch delete protected/missing) | ported |
| `internal/repository/bundle_patch_postgres_test.go` | 77 | 1 | P1 | (b) | internal/repository/postgres.test.ts (bundle patch) + dashboard bundle patch errors | ported |
| `internal/repository/channel_branch_surfing_postgres_test.go` | 163 | 6 | P1 | (b) | internal/repository/postgres.test.ts (getSurfableBranches) + internal/repository/bucket.test.ts (getBranchSurfing) | ported |
| `internal/repository/main_test.go` | 15 | 1 | P1 | (c) | TestMain harness only (pgtest serialization); TS equivalent internal/database/postgres/pgtest/pgtest.test.ts | excluded |
| `internal/repository/publish_group_postgres_test.go` | 316 | 7 | P0 | (b) | internal/repository/update_postgres.test.ts (publish groups page, update feed) | ported |
| `internal/repository/refresh_token_postgres_test.go` | 241 | 6 | P1 | (b) | internal/repository/postgres.test.ts (refresh rotate/get) + internal/services/auth.test.ts (replay) | ported |
| `internal/repository/rollout_activation_test.go` | 58 | 1 | P0 | (b) | internal/services/services.test.ts (rollout expectedUpdateId guard, monotonic increase) | ported |
| `internal/repository/rollout_postgres_test.go` | 572 | 12 | P0 | (a) | judge stateful TestChannelRolloutPromotionFailureRollsBack, TestUpdateRolloutFinishFailureRollsBack; unit: internal/repository/update_postgres.test.ts | excluded |
| `internal/repository/server_instance_bucket_test.go` | 38 | 2 | P1 | (b) | internal/repository/bucket.test.ts (instance id adopt/mint titles) | ported |
| `internal/repository/signing_keys_postgres_test.go` | 239 | 3 | P0 | (b) | internal/repository/postgres.test.ts (addSigningKey count guard); concurrent real-DB rotation not re-run | ported |
| `internal/repository/sourcemap_hash_postgres_test.go` | 45 | 2 | P1 | (b) | internal/repository/update_postgres.test.ts (storeUpdateSourcemapHash fails when no row) | ported |
| `internal/repository/user_postgres_test.go` | 198 | 3 | P1 | (b) | internal/repository/postgres.test.ts (user delete last admin) + internal/services/auth.test.ts | ported |
| `internal/services/app_service_test.go` | 91 | 2 | P0 | (b) | internal/crypto/crypto.test.ts + internal/handlers/dashboard/dashboard_handlers.test.ts (certificate download, mismatched key pair) | ported |
| `internal/services/asset_branch_guard_test.go` | 64 | 2 | P0 | (c) | NEW internal/services/stage9_p0_gaps.test.ts (asset branch guard mirrors the manifest) | ported |
| `internal/services/branch_surf_block_test.go` | 340 | 15 | P0 | (c) | NEW internal/services/stage9_p0_gaps.test.ts (collectSurfBlocks) + internal/services/services.test.ts (setSurfBlocked, parseSurfBlockTokens) | ported |
| `internal/services/branch_surf_resolution_test.go` | 104 | 5 | P0 | (a) | judge blackbox manifest-surf-honoured, manifest-surf-refused-token, manifest-surf-refused-failed-update, manifest-surf-blocked-channel; unit: internal/services/services.test.ts branch rules | excluded |
| `internal/services/branch_surf_rule_test.go` | 108 | 6 | P0 | (b) | internal/services/services.test.ts (branch rules titles) | ported |
| `internal/services/branch_surfing_cache_test.go` | 120 | 6 | P1 | (b) | internal/services/stage9_p0_gaps.test.ts (cachedBranchSurfing via asset guard) + internal/cache/cache.test.ts | ported |
| `internal/services/branch_surfing_test.go` | 361 | 15 | P1 | (b) | internal/services/services.test.ts + internal/handlers/dashboard/dashboard_handlers.test.ts (setBranchSurfing); listSurfableBranches filtering partial | ported |
| `internal/services/bsdiff_protocol_test.go` | 303 | 8 | P0 | (b) | internal/cdn/patch_redirect.test.ts + internal/handlers/handlers.test.ts (handleAssets); patch-lookup cache partial | ported |
| `internal/services/bsdiff_route_test.go` | 42 | 1 | P0 | (b) | internal/handlers/handlers.test.ts (setUploadedContentHeaders) + internal/cdn/patch_redirect.test.ts | ported |
| `internal/services/bsdiff_service_test.go` | 295 | 3 | P1 | (b) | internal/services/auth.test.ts (bsdiff identical/different, enqueue, rollback recompute) | ported |
| `internal/services/cli_auth_service_test.go` | 124 | 5 | P1 | (b) | internal/services/auth.test.ts (cli auth titles) | ported |
| `internal/services/dashboard_auth_audit_test.go` | 115 | 4 | P1 | (c) | audit-event emission on login/password change; only generic audit seam covered in internal/services/services.test.ts | excluded |
| `internal/services/dashboard_auth_service_test.go` | 176 | 5 | P1 | (b) | internal/services/auth.test.ts (dashboard login/refresh/claims titles) | ported |
| `internal/services/delivery_audit_test.go` | 122 | 3 | P1 | (c) | audit-event emission on rollout/rollback/republish; not separately asserted in TS | excluded |
| `internal/services/deployment_dedup_test.go` | 240 | 8 | P0 | (b) | internal/bucket/bucket.test.ts (requestUploadUrlsForFileUpdates deduplicates) + internal/handlers/handlers.test.ts; late-upload races partial | ported |
| `internal/services/deployment_identical_test.go` | 116 | 6 | P0 | (b) | internal/update/updates.test.ts (areUpdatesIdentical) + internal/handlers/handlers.test.ts (requestUploadUrl 406 no-changes) + internal/services/services.test.ts (assetMapping launch asset) | ported |
| `internal/services/export_test.go` | 9 | 0 | P1 | (c) | test helper (patch protocol fixture exporter), no behaviour of its own | excluded |
| `internal/services/header_dictionary_test.go` | 113 | 4 | P0 | (b) | internal/services/services.test.ts (header dictionary encodes sorted, escapes, drops unsafe) | ported |
| `internal/services/main_test.go` | 22 | 1 | P1 | (c) | TestMain harness only (local bucket setup); TS suites set up own fixtures | excluded |
| `internal/services/management_audit_test.go` | 246 | 4 | P1 | (c) | audit-event emission on app/channel/branch lifecycle; not separately asserted in TS | excluded |
| `internal/services/patch_cache_test.go` | 109 | 3 | P1 | (b) | internal/services/services.test.ts (patch cache singleflight, LRU, missing not stored) | ported |
| `internal/services/protocol_cache_test.go` | 259 | 6 | P0 | (c) | NEW internal/services/stage9_p0_gaps.test.ts (cache keys embed version, carriesPlaintextSecret, channel mapping nil never cached) | ported |
| `internal/services/publish_group_test.go` | 195 | 3 | P0 | (b) | internal/handlers/handlers.test.ts (republish group mode) + internal/repository/update_postgres.test.ts (publish groups) | ported |
| `internal/services/refresh_token_repo_fake_test.go` | 98 | 0 | P1 | (c) | test fake only, no behaviour of its own; TS auth suite uses own fakes | excluded |
| `internal/services/rollout_resolution_test.go` | 1319 | 10 | P0 | (a) | judge blackbox manifest-channel-rollout-in-boundary, manifest-channel-rollout-out-boundary, manifest-channel-rollout-no-client-id + golden rollout vectors + stateful rollout rollback; unit: internal/services/services.test.ts branch rules/rollout guards. Decision-tree table itself not re-run | excluded |
| `internal/services/session_revocation_test.go` | 412 | 19 | P1 | (b) | internal/services/auth.test.ts (refresh replay revocation titles); disable/demote matrix partial | ported |
| `internal/services/sourcemap_upload_test.go` | 216 | 6 | P1 | (b) | internal/bucket/bucket.test.ts (sourcemap store titles); verify-retry partial | ported |
| `internal/services/user_password_reset_test.go` | 263 | 8 | P1 | (b) | internal/handlers/dashboard/dashboard_handlers.test.ts (reset requires admin) + internal/services/auth.test.ts; refusal matrix partial | ported |
| `internal/services/user_service_audit_test.go` | 138 | 3 | P1 | (c) | audit-event emission on user lifecycle; not separately asserted in TS | excluded |
| `internal/services/user_service_test.go` | 378 | 11 | P1 | (b) | internal/services/auth.test.ts (users titles) + dashboard user error mapping | ported |
| `internal/update/identical_test.go` | 57 | 1 | P0 | (b) | internal/update/updates.test.ts (areUpdatesIdentical counts duplicate hashes and config files) | ported |
| `internal/update/verify_test.go` | 230 | 13 | P0 | (b) | internal/update/updates.test.ts (verifyUploadedUpdate folder/blob titles, getExpoConfig) | ported |
| `test/assets_test.go` | 217 | 11 | P0 | (b) | internal/handlers/handlers.test.ts (handleAssets) + internal/cdn/cdn.test.ts; gzip/brotli variants partial | ported |
| `test/body_limit_test.go` | 38 | 1 | P1 | (b) | internal/middleware/body_limit_middleware.test.ts + internal/handlers/handlers.test.ts (readBodyCapped) | ported |
| `test/cache_keys_test.go` | 36 | 1 | P0 | (c) | NEW internal/services/stage9_p0_gaps.test.ts (payload cache keys embed the release version) | ported |
| `test/channel_mapping_cache_test.go` | 110 | 2 | P0 | (c) | NEW internal/services/stage9_p0_gaps.test.ts (channel mapping cached, nil never cached) | ported |
| `test/cli_token_reach_test.go` | 132 | 3 | P1 | (b) | internal/router/access_app.test.ts + internal/router/routes_publish.test.ts; token-reach matrix partial | ported |
| `test/dashboard_path_traversal_test.go` | 57 | 4 | P1 | (b) | internal/router/router.test.ts (full router, SkipClean) + internal/dashboard/dashboard.test.ts; traversal cases partial | ported |
| `test/dashboard_test.go` | 650 | 34 | P1 | (b) | internal/handlers/dashboard/dashboard_handlers.test.ts + internal/router/router.test.ts; 34-function matrix partial | ported |
| `test/expo_auth_test.go` | 103 | 5 | P0 | (b) | internal/providers/expo/auth.test.ts + internal/providers/expo/expo.test.ts | ported |
| `test/legacy_storage_test.go` | 168 | 1 | P1 | (b) | internal/bucketmigration/bucketmigration.test.ts + internal/bucket/bucket.test.ts (v2 migration, stores) | ported |
| `test/manifest_test.go` | 1053 | 21 | P0 | (a) | judge blackbox manifest-v1-ios, manifest-v1-android, manifest-v0-ios, manifest-v1-no-client-id, manifest-v1-expect-signature, manifest-v1-expect-signature-secondary, manifest-v1-unknown-signing-key, manifest-runtime-mismatch, manifest-runtime-mismatch-v0, manifest-unknown-channel, manifest-missing-channel, manifest-missing-app-id, manifest-invalid-protocol-version, manifest-invalid-platform, manifest-missing-runtime, manifest-platform-runtime-query-fallback + golden signing vectors; unit: internal/services/protocol.test.ts, internal/handlers/handlers.test.ts | excluded |
| `test/metadata_missing_test.go` | 23 | 1 | P1 | (b) | internal/update/updates.test.ts (getMetadata titles) | ported |
| `test/migrations_test.go` | 73 | 2 | P1 | (b) | internal/database/postgres/migrations.test.ts (applyMigrations order, re-run no-op) | ported |
| `test/public_path_test.go` | 107 | 3 | P1 | (b) | internal/router/public_path.test.ts | ported |
| `test/republish_cas_test.go` | 90 | 1 | P0 | (b) | internal/bucket/bucket.test.ts (dedup/already-stored) + internal/handlers/handlers.test.ts (republish); CAS-republish download path partial | ported |
| `test/republish_test.go` | 307 | 7 | P0 | (b) | internal/handlers/handlers.test.ts (republish mapping) + internal/router/routes_publish.test.ts | ported |
| `test/requestUpload_test.go` | 707 | 16 | P0 | (b) | internal/handlers/handlers.test.ts (requestUploadUrl titles) + internal/router/routes_publish.test.ts + internal/providers/expo/auth.test.ts | ported |
| `test/rollback_test.go` | 229 | 4 | P0 | (b) | internal/handlers/handlers.test.ts (handleRollback) + internal/router/routes_publish.test.ts | ported |
| `test/rollout_stateless_test.go` | 163 | 5 | P0 | (b) | internal/handlers/handlers.test.ts (requestUploadUrl rollout refused in stateless) + internal/services/services.test.ts (rollout stateless refuses) | ported |
| `test/trailing_slash_test.go` | 117 | 3 | P1 | (b) | internal/router/router.test.ts (SkipClean semantics, trailing-slash prefix) | ported |
| `test/uploaded_content_headers_test.go` | 136 | 2 | P0 | (b) | internal/handlers/handlers.test.ts (setUploadedContentHeaders, handleManifest CSP) | ported |
| `test/url_encoding_test.go` | 141 | 4 | P0 | (b) | internal/gostd/net_url.test.ts + internal/handlers/handlers.test.ts (manifestParams query fallback); encoded-plus end-to-end partial | ported |

## 3. P0 gaps closed with new tests

All 5 P0 (c) files are covered by the new
`internal/services/stage9_p0_gaps.test.ts` (5 tests; the
`internal/services/*.test.ts` glob already runs it in CI Node and
the Bun list names services files explicitly, so Bun coverage of
this file is not claimed):

| New test | Go source behaviour |
|---|---|
| payload cache keys embed the release version | `test/cache_keys_test.go`, `protocol_cache_test.go` TestPayloadCacheKeysEmbedReleaseVersion; generation key deliberately not release-scoped |
| carriesPlaintextSecret only for token or clear private key | `protocol_cache_test.go` TestAppConfigCarryingAPlaintextSecretIsNeverCached (predicate half) |
| collectSurfBlocks merges echoed verdicts and crashes | `branch_surf_block_test.go` crash-refusal / echoed-verdict / unknown-id skip |
| channel mapping cached, nil mapping never cached | `protocol_cache_test.go` TestChannelBranchMappingNilNeverCached, `test/channel_mapping_cache_test.go` |
| asset branch guard mirrors the manifest | `asset_branch_guard_test.go` both functions, all 7 cases |

Red-check (mutation, method): temporarily (1) dropped the
access-token half of `carriesPlaintextSecret` and (2) removed the
crash-token insertion in `collectSurfBlocks`; the new file went
2 pass / 2 fail (the two corresponding tests red, others green).
Mutations reverted, file green again: Node 5/5, Bun 5/5.

No new judge blackbox cases were added: the blackbox fixture is a
frozen sequence with an integrity contract, and the P0 gaps found
are unit-level cache/guard behaviours that a seeded-server case
cannot observe directly. Judge-replaced (a) files rely on existing
cases, whose mutation sensitivity is already self-checked by
`scripts/judge/run.mjs` (golden + mutations) in CI.

## 4. Regression run

- 57 counterpart files: 616/616 pass (above).
- New file: Node 5/5, Bun 5/5; mutation red-check above.
- Consolidated suites the audit conclusions rest on (services x4
  incl. the new file, handlers x2, repository x3, bucket, oauth,
  expoimport, update, router x2, branch pattern, auditlog):
  297/297 pass, 19s.
- Judge golden + mutations: `node scripts/judge/run.mjs` GREEN,
  mutations 18/18 detected.
- Not re-run: the full judge.yml Node/Bun lists end to end and the
  live/stateful judge (needs seeded Postgres + both servers);
  those remain the CI/coordinator gate. Time bound for this shard
  was the 57-file run (105s) plus the consolidated run above.

## 5. Residuals, stated plainly

- (b) is main-behaviour coverage. Files whose evidence says
  "partial" keep un-asserted Go cases (matrices, races, real-DB
  concurrency); they are closed as ported on the consolidated
  suite, with the partiality recorded per row in the fragment.
- P1 (c) 13 files are excluded, not translated: audit-event
  emission (4), test helpers/harnesses (5: gcp export, services
  export, refresh-token fake, two TestMain), helm template,
  Azurite integration, audit catalog ee parity, GCP app-creation
  refusal. If audit emission or helm rendering enters the parity
  guarantee, those rows need reopening.
- `TestLargeBundles` (bsdiff) and the logging-flush case remain
  unported by design; see section 1.
