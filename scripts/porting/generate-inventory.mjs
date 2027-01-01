// Deterministic stage-0 inventory generator for the Go -> TypeScript port.
//
// Reads only: tracked file paths, line counts, MIT-side import statements,
// route string literals, environment-variable keys, and app package metadata.
// Enterprise-edition (ee) source content is never inspected: ee files are
// classified by path only, and ee dependency points are collected from the
// MIT files that import ee packages.
//
// Outputs (all deterministic, sorted, no timestamps):
//   MAPPING.tsv
//   docs/porting/inventory.json
//   docs/porting/inventory.md
//   docs/porting/license-inventory.md
//
// Usage: node scripts/porting/generate-inventory.mjs [--check]
//   --check  regenerate in memory and fail if committed outputs differ.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
String.prototype.codeCompare = function (other) { return this < other ? -1 : this > other ? 1 : 0; };
const PIN = "6c8db842db761fffe1c755247623b8df1b59048c";

// Files created by the port itself (no upstream counterpart).
// cmd/api/main.ts is absent on purpose: it is the TS counterpart of
// cmd/api/main.go and already has that row. Every other stage-4
// skeleton file (gostd, entry points, shared error/clock contracts,
// platform layout) is registered here so its MAPPING row survives
// regeneration; adding a gostd or entry file means adding it here in
// the same change.
const TS_ONLY = [
  "UPSTREAM.md",
  "SYNC_LEDGER.tsv",
  "MAPPING.tsv",
  "docs/porting/compatibility.md",
  "docs/porting/inventory.json",
  "docs/porting/inventory.md",
  "docs/porting/license-inventory.md",
  "scripts/porting/generate-inventory.mjs",
  "scripts/porting/check-ee-boundary.mjs",
  "scripts/porting/check-token-ledger.mjs",
  "docs/porting/ledger-stage4.tsv",
  "docs/porting/ledger-stage5.tsv",
  "docs/porting/stage5.md",
  "scripts/porting/ee-import-baseline.tsv",
  ".github/workflows/porting-boundary.yml",
  // internal/gostd: Go stdlib emulation home (D-20), files mirror Go
  // package names (stage4-freeze.md section 1).
  "internal/gostd/crypto_md5.test.ts",
  "internal/gostd/crypto_md5.ts",
  "internal/gostd/crypto_sha256.test.ts",
  "internal/gostd/crypto_sha256.ts",
  "internal/gostd/encoding_base64.test.ts",
  "internal/gostd/encoding_base64.ts",
  "internal/gostd/encoding_json.test.ts",
  "internal/gostd/encoding_json.ts",
  "internal/gostd/fmt.test.ts",
  "internal/gostd/fmt.ts",
  "internal/gostd/net_url.test.ts",
  "internal/gostd/net_url.ts",
  "internal/gostd/strconv.test.ts",
  "internal/gostd/strconv.ts",
  "internal/gostd/strings.test.ts",
  "internal/gostd/strings.ts",
  "internal/gostd/time.test.ts",
  "internal/gostd/time.ts",
  "internal/gostd/unicode.test.ts",
  "internal/gostd/unicode.ts",
  "internal/gostd/bytes.test.ts",
  "internal/gostd/bytes.ts",
  "internal/gostd/crypto_sha512.test.ts",
  "internal/gostd/crypto_sha512.ts",
  "internal/gostd/encoding_hex.test.ts",
  "internal/gostd/encoding_hex.ts",
  "internal/gostd/math.test.ts",
  "internal/gostd/math.ts",
  "internal/gostd/net_netip.test.ts",
  "internal/gostd/net_netip.ts",
  "internal/gostd/path.test.ts",
  "internal/gostd/path.ts",
  "internal/gostd/path_filepath.test.ts",
  "internal/gostd/path_filepath.ts",
  "internal/gostd/regexp.test.ts",
  "internal/gostd/regexp.ts",
  "internal/gostd/sort.test.ts",
  "internal/gostd/sort.ts",
  // Shared contracts with no single Go file counterpart (D-1, sec. 8).
  "internal/crypto/bcrypt.test.ts",
  "internal/crypto/bcrypt.ts",
  "internal/crypto/unicode15.ts",
  "internal/crypto/x509.test.ts",
  "internal/crypto/x509.ts",
  "internal/types/clock.ts",
  "internal/types/errors.ts",
  // Entry points and the shared boot/probe state machine.
  "cmd/api/boot.ts",
  "cmd/api/boot.test.ts",
  "cmd/api/compose.test.ts",
  "cmd/api/compose.ts",
  "cmd/api/bun.ts",
  "cmd/api/supabase-edge.ts",
  "cmd/api/vercel.ts",
  "cmd/api/vercel.test.ts",
  "cmd/api/workers.ts",
  "cmd/api/workers.test.ts",
  "platform/README.md",
  // D-21 marshal generator and generated pairs (stage-5 T1).
  "scripts/porting/generate-marshal.mjs",
  "scripts/porting/generate-marshal.test.mjs",
  "scripts/porting/fixtures/generate-marshal.golden.txt",
  "internal/types/types.marshal.ts",
  "internal/types/types.marshal.test.ts",
  "internal/types/update_feed_cursor.marshal.ts",
  "config/apps.marshal.ts",
  "config/apps.marshal.test.ts",
  "internal/bsdiff/bzip2.test.ts",
  "internal/bucketmigration/bucketmigration.test.ts",
  "internal/bucketmigrations/migrations.test.ts",
  "scripts/porting/generate-pgdb.mjs",
  "scripts/porting/generate-pgdb.test.mjs",
  "internal/database/postgres/pgdb/runtime.ts",
  "internal/database/postgres/pgdb/runtime.test.ts",
  "internal/database/postgres/pgdb/queries.ts",
  "internal/repository/test_helpers.ts",
  // Stage-5 wave-2 port-only artifacts.
  "internal/cache/redisWire.test.ts",
  "internal/cache/redisWire.ts",
  "internal/gostd/crypto_sha1.test.ts",
  "internal/gostd/crypto_sha1.ts",
  "internal/handlers/dashboard/bundle_patches_handler.marshal.ts",
  "internal/handlers/dashboard/settings_handler.marshal.ts",
  "internal/handlers/dashboard/updates_handler.marshal.ts",
  "internal/handlers/dashboard/users_handler.marshal.ts",
  "internal/handlers/republish_handler.marshal.ts",
  "internal/handlers/upload_handler.marshal.ts",
  "internal/objectstore/store.marshal.ts",
  "internal/providers/aws/aws_dataplane.test.ts",
  "internal/providers/azure/azure_dataplane.test.ts",
  "internal/providers/expo/history.marshal.ts",
  "internal/providers/expo/import.marshal.ts",
  "internal/providers/gcp/gcp_dataplane.test.ts",
  "internal/services/deployment_service.marshal.ts",
  "platform/bun/localFs.ts",
  "platform/bun/migrations.ts",
  "platform/bun/postgres.ts",
  "platform/bun/redisSocket.test.ts",
  "platform/bun/redisSocket.ts",
  "platform/node/localFs.ts",
  "platform/node/migrations.test.ts",
  "platform/node/migrations.ts",
  "platform/node/pgtest.ts",
  "platform/node/postgres.ts",
  "platform/node/redisSocket.test.ts",
  "platform/node/redisSocket.ts",
  "platform/node-compat/localFs.ts",
  "platform/node-compat/migrations.ts",
  "platform/node-compat/redisSocket.ts",
  "platform/node-compat/redisTestServer.ts",
  "platform/postgres/pg-executor.test.ts",
  "platform/postgres/pg-executor.ts",
  "platform/supabase-edge/deno.json",
  "platform/supabase-edge/jsr-postgres.d.ts",
  "platform/supabase-edge/postgres.test.ts",
  "platform/supabase-edge/postgres.ts",
  "platform/supabase-edge/redisSocket.ts",
  "platform/vercel/postgres.ts",
  "platform/vercel/redisSocket.ts",
  "platform/workers/cloudflare-sockets.d.ts",
  "platform/workers/postgres.ts",
  "platform/workers/redisSocket.ts",
  "scripts/porting/async-inventory.tsv",
  "scripts/porting/check-async-inventory.mjs",
  "scripts/porting/check-async-inventory.test.mjs",
  "test/expo_multipart_parser.test.ts",
  // Stage-6 conformance harnesses (black-box; no upstream counterpart).
  ".github/workflows/conformance.yml",
  "scripts/conformance/README.md",
  "scripts/conformance/eoas-e2e.mjs",
  "scripts/conformance/lib.mjs",
  "scripts/conformance/mixed.mjs",
  "scripts/conformance/periodic.ts",
  "scripts/conformance/redis.ts",
  "scripts/conformance/runtime.mjs",
  "scripts/conformance/streaming-worker.ts",
  "scripts/conformance/streaming-workers.mjs",
  "scripts/conformance/streaming.ts",
  "scripts/conformance/suite.mjs",
  "scripts/conformance/vercel-shim.mjs",
  // Stage-10 gate-16 staged-upload cleanup job (audit A-1):
  // TS-only production behaviour, no upstream counterpart.
  "internal/jobs/staged_upload_cleanup.test.ts",
  "internal/jobs/staged_upload_cleanup.ts",
  // Stage-11 reverse-completeness registration: every tracked file
  // not already mapped above is a port-only artifact and is listed
  // here so scripts/porting/check-mapping.mjs can gate orphans.
  // Consolidated test suites that Go test rows point at via
  // TS_PATH_OVERRIDES below are mapped by those rows instead.
  // CI workflows added by the port.
  ".github/workflows/docker.yml",
  ".github/workflows/eoas-e2e.yml",
  ".github/workflows/judge.yml",
  ".github/workflows/postgres-contract.yml",
  ".github/workflows/release-control-center.yml",
  ".github/workflows/release-dry-run.yml",
  ".github/workflows/release-eoas.yml",
  ".github/workflows/ui-e2e.yml",
  ".github/workflows/upstream-sync.yml",
  // port-only root/app configuration.
  "PORTING.md",
  "apps/eoas/vitest.config.mjs",
  "tsconfig.json",
  // porting stage reports and ledgers.
  "docs/porting/difficulty-regrade.md",
  "docs/porting/gap-inventory.md",
  "docs/porting/clean-room-provenance.md",
  "docs/porting/legal-review-checklist.md",
  "docs/porting/publish-namespace-options.md",
  // stage-12 legal shard: license notices (legal item 3).
  "THIRD_PARTY_NOTICES.md",
  "apps/eoas/LICENSE",
  "apps/control-center/LICENSE",
  "apps/dashboard/public/THIRD_PARTY_NOTICES.txt",
  "helm/LICENSE.md",
  "docs/porting/mit-parity-residual.md",
  "docs/porting/stage1-judge.md",
  "docs/porting/stage10-ci-residuals.md",
  "docs/porting/stage10-gate16.md",
  "docs/porting/stage10-mixed-race.md",
  "docs/porting/stage10-residual-audit.md",
  "docs/porting/stage10-review-residuals.md",
  "docs/porting/stage10-ui-e2e.md",
  "docs/porting/stage11-review-fixes.md",
  "docs/porting/stage2.md",
  "docs/porting/stage3-pilot-selection.md",
  "docs/porting/stage3.md",
  "docs/porting/stage4-freeze.md",
  "docs/porting/stage4-slice.md",
  "docs/porting/stage6-hosting.md",
  "docs/porting/stage6-security-review.md",
  "docs/porting/stage6.md",
  "docs/porting/stage7-distribution.md",
  "docs/porting/stage7-gates.md",
  "docs/porting/stage7.md",
  "docs/porting/stage8-ledger-disposition.md",
  "docs/porting/stage8.md",
  "docs/porting/stage9-dashboard-ledger.md",
  "docs/porting/stage9-deploy-ledger.md",
  "docs/porting/stage9-eoas-ledger.md",
  "docs/porting/stage9-gotest-audit.md",
  "docs/porting/stage9-ledger-dashboard.tsv",
  "docs/porting/stage9-ledger-deploy.tsv",
  "docs/porting/stage9-ledger-eoas.tsv",
  "docs/porting/stage9-ledger-gotests.tsv",
  "docs/porting/stage9.md",
  "docs/porting/token-ledger.md",
  "docs/porting/upstream-check-20270101.md",
  "docs/porting/upstream-sync.md",
  "docs/porting/version-compatibility.md",
  // pilot ledgers and notes (stage-3 evidence).
  "docs/porting/pilot/double-d2.md",
  "docs/porting/pilot/double-d3.md",
  "docs/porting/pilot/ledger-d1.tsv",
  "docs/porting/pilot/ledger-d2.tsv",
  "docs/porting/pilot/ledger-d3.tsv",
  "docs/porting/pilot/ledger-integration.tsv",
  "docs/porting/pilot/ledger-prereq.tsv",
  "docs/porting/pilot/ledger-probes.tsv",
  "docs/porting/pilot/notes-d1.md",
  "docs/porting/pilot/probes.md",
  // runtime spike reports.
  "docs/porting/spikes/db-connection.md",
  "docs/porting/spikes/signing.md",
  "docs/porting/spikes/streaming-bounded-memory.md",
  "docs/porting/spikes/streaming.md",
  // consolidated TS test suites and port-only internal helpers.
  "internal/assets/assets.test.ts",
  "internal/auditlog/auditlog.test.ts",
  "internal/compression/compression.test.ts",
  "internal/crypto/jwt.test.ts",
  "internal/dashboard/dashboard.test.ts",
  "internal/database/database.test.ts",
  "internal/database/postgres/advisory_lock.test.ts",
  "internal/handlers/stage10_review_residuals.test.ts",
  "internal/helpers/string.test.ts",
  "internal/helpers/time.test.ts",
  "internal/helpers/url.test.ts",
  "internal/jobs/client.test.ts",
  "internal/mcp/service.test.ts",
  "internal/mcptools/get_server_config.test.ts",
  "internal/mcptools/test_helpers.ts",
  "internal/middleware/http.ts",
  "internal/providers/expo/expo.test.ts",
  "internal/providers/expo/history.test.ts",
  "internal/providers/expo/import.test.ts",
  "internal/providers/gcp/gcp.test.ts",
  "internal/repository/errors.test.ts",
  "internal/repository/pgtypes.test.ts",
  "internal/router/credential_limits.test.ts",
  "internal/router/routes_dashboard_assets.test.ts",
  "internal/router/test_helpers.ts",
  "internal/router/wire.test.ts",
  "internal/services/protocol.test.ts",
  "internal/version/version.test.ts",
  // D-21 generated marshal pairs (stage-5 fan-out).
  "internal/bucket/blobs.marshal.ts",
  "internal/bucket/bucket.marshal.ts",
  "internal/bucket/instance.marshal.ts",
  "internal/bucket/patches.marshal.ts",
  "internal/bucket/updates.marshal.ts",
  "internal/handlers/dashboard/responses.marshal.ts",
  "internal/handlers/errors.marshal.ts",
  "internal/mcptools/get_apps.marshal.ts",
  "internal/mcptools/get_branches.marshal.ts",
  "internal/mcptools/get_certificate.marshal.ts",
  "internal/mcptools/get_channels.marshal.ts",
  "internal/mcptools/get_server_config.marshal.ts",
  "internal/mcptools/get_update_patches.marshal.ts",
  "internal/mcptools/get_update_rollout.marshal.ts",
  "internal/mcptools/get_updates.marshal.ts",
  "internal/mcptools/manage_branches.marshal.ts",
  "internal/mcptools/manage_channels.marshal.ts",
  "internal/mcptools/publish_updates.marshal.ts",
  "internal/mcptools/register.marshal.ts",
  "internal/mcptools/whoami.marshal.ts",
  // platform deployment templates and runbooks.
  "platform/node/README-deploy.md",
  "platform/postgres/README-deploy.md",
  "platform/supabase-edge/config.toml.example",
  "platform/vercel/vercel.json.example",
  "platform/workers/wrangler.toml.example",
  // conformance harnesses (stage-6/10).
  "scripts/conformance/d17-limits.mjs",
  "scripts/conformance/d17-restrictions.mjs",
  "scripts/conformance/eoas-publish.mjs",
  "scripts/conformance/load-sanity.mjs",
  "scripts/conformance/mixed-race.mjs",
  "scripts/conformance/pty-drive.py",
  "scripts/conformance/recovery.mjs",
  "scripts/conformance/shadow.mjs",
  // judge toolkit (black-box/stateful/live; Go seed/stateful tools included).
  "scripts/judge/README.md",
  "scripts/judge/blackbox-selftest.mjs",
  "scripts/judge/blackbox.mjs",
  "scripts/judge/fixtures/blackbox-cases.json",
  "scripts/judge/fixtures/go-json.json",
  "scripts/judge/fixtures/rollout.json",
  "scripts/judge/fixtures/signing.json",
  "scripts/judge/fuzz.mjs",
  "scripts/judge/generate-fixtures.mjs",
  "scripts/judge/gocheck/judge_golden_test.go",
  "scripts/judge/lib/fixture-integrity.mjs",
  "scripts/judge/lib/fuzz.mjs",
  "scripts/judge/lib/golden.mjs",
  "scripts/judge/lib/mutations.mjs",
  "scripts/judge/lib/ported.mjs",
  "scripts/judge/lib/reference.mjs",
  "scripts/judge/lib/source-mutations.mjs",
  "scripts/judge/live.mjs",
  "scripts/judge/livekit/livekit.go",
  "scripts/judge/livekit/livekit_test.go",
  "scripts/judge/run.mjs",
  "scripts/judge/seed/main.go",
  "scripts/judge/source-mutations.mjs",
  "scripts/judge/stateful/stateful_test.go",
  // porting tooling.
  "scripts/porting/check-db-contract.mjs",
  "scripts/porting/check-mapping.mjs",
  "scripts/porting/check-mapping.test.mjs",
  "scripts/porting/check-floating-promises.mjs",
  "scripts/porting/check-floating-promises.test.mjs",
  "scripts/porting/check-rulebook-lint.mjs",
  "scripts/porting/check-rulebook-lint.test.mjs",
  "scripts/porting/regrade-difficulty.mjs",
  "scripts/porting/rulebook-lint-baseline.tsv",
  "scripts/porting/spike-bounded-hash.mjs",
  "scripts/porting/spike-signing.mjs",
  "scripts/porting/spike-streaming.mjs",
  "scripts/porting/prepare-upstream-sync.mjs",
  "scripts/porting/prepare-upstream-sync.test.mjs",
  "scripts/porting/upstream-diff.mjs",
  "scripts/porting/upstream-diff.test.mjs",
  // pilot throwaway translations (PORTING.md section 12: exempt, evidence only).
  "scripts/porting/pilot/README.md",
  "scripts/porting/pilot/idiomatic/internal/cache/localCache.ts",
  "scripts/porting/pilot/idiomatic/internal/crypto/crypto.ts",
  "scripts/porting/pilot/idiomatic/internal/handlers/manifest_handler.ts",
  "scripts/porting/pilot/idiomatic/internal/repository/rollout_postgres.ts",
  "scripts/porting/pilot/idiomatic/internal/rollout/bucketing.ts",
  "scripts/porting/pilot/idiomatic/internal/router/router.ts",
  "scripts/porting/pilot/idiomatic/internal/update/updates.ts",
  "scripts/porting/pilot/integration.test.ts",
  "scripts/porting/pilot/judge-d3.mjs",
  "scripts/porting/pilot/probe-bsdiff.mjs",
  "scripts/porting/pilot/probe-pg-pooler.sh",
  "scripts/porting/pilot/probe-signed-multipart.mjs",
  "scripts/porting/pilot/src/config/config.ts",
  "scripts/porting/pilot/src/internal/cache/localCache.ts",
  "scripts/porting/pilot/src/internal/crypto/crypto.ts",
  "scripts/porting/pilot/src/internal/handlers/branch_list_handler.ts",
  "scripts/porting/pilot/src/internal/handlers/manifest_handler.ts",
  "scripts/porting/pilot/src/internal/helpers/string.ts",
  "scripts/porting/pilot/src/internal/helpers/time.ts",
  "scripts/porting/pilot/src/internal/helpers/url.ts",
  "scripts/porting/pilot/src/internal/jobs/client.ts",
  "scripts/porting/pilot/src/internal/metrics/metrics.ts",
  "scripts/porting/pilot/src/internal/middleware/logging_middleware.ts",
  "scripts/porting/pilot/src/internal/objectstore/s3.ts",
  "scripts/porting/pilot/src/internal/repository/channel_postgres.ts",
  "scripts/porting/pilot/src/internal/repository/rollout_postgres.ts",
  "scripts/porting/pilot/src/internal/rollout/bucketing.ts",
  "scripts/porting/pilot/src/internal/router/router.ts",
  "scripts/porting/pilot/src/internal/types/errors.ts",
  "scripts/porting/pilot/src/internal/types/types.ts",
  "scripts/porting/pilot/src/internal/types/update_feed_cursor.ts",
  "scripts/porting/pilot/src/internal/update/updates.ts",
  "scripts/porting/pilot/src/internal/validation/validation.ts",
  "scripts/porting/pilot/src/internal/version/version.ts",
  "scripts/porting/pilot/src/stubs/cache_config.ts",
  "scripts/porting/pilot/src/stubs/go_stdlib.ts",
  "scripts/porting/pilot/src/stubs/prometheus.ts",
  "scripts/porting/pilot/test/asset_mapping.test.ts",
  "scripts/porting/pilot/test/branch_list_handler.test.ts",
  "scripts/porting/pilot/test/channel_postgres.test.ts",
  "scripts/porting/pilot/test/config.test.ts",
  "scripts/porting/pilot/test/idiomatic_double.test.ts",
  "scripts/porting/pilot/test/jobs_client.test.ts",
  "scripts/porting/pilot/test/judge_d1.test.ts",
  "scripts/porting/pilot/test/localCache.test.ts",
  "scripts/porting/pilot/test/logging_middleware.test.ts",
  "scripts/porting/pilot/test/router.test.ts",
  "scripts/porting/pilot/test/s3.test.ts",
  "scripts/porting/pilot/test/update_feed_cursor.test.ts",
  // postgres contract harness.
  "scripts/porting/postgres-contract/.gitignore",
  "scripts/porting/postgres-contract/catalog-snapshot.json",
  "scripts/porting/postgres-contract/lib.mjs",
  "scripts/porting/postgres-contract/migrate/main.go",
  "scripts/porting/postgres-contract/package-lock.json",
  "scripts/porting/postgres-contract/package.json",
  "scripts/porting/postgres-contract/run.mjs",
  "scripts/porting/postgres-contract/selftest.mjs",
  "scripts/porting/postgres-contract/start-pgbouncer.sh",
  // release tooling.
  "scripts/release/README.md",
  "scripts/release/dry-run.mjs",
  "scripts/release/package-release.mjs",
  "scripts/release/package-release.test.mjs",
  // dashboard UI e2e harness.
  "tests/e2e-ui/.gitignore",
  "tests/e2e-ui/README.md",
  "tests/e2e-ui/package-lock.json",
  "tests/e2e-ui/package.json",
  "tests/e2e-ui/run.mjs",
];

function tsOnlyNotes(path) {
  if (path.startsWith("internal/gostd/")) {
    return "stage-4 gostd stdlib emulation (D-20); no upstream file counterpart";
  }
  if (path === "internal/types/errors.ts") {
    return "stage-4 shared error convention home (D-1); no single upstream file counterpart";
  }
  if (path === "internal/types/clock.ts") {
    return "stage-4 injected clock contract (PORTING.md section 8); no upstream file counterpart";
  }
  if (path === "cmd/api/vercel.test.ts") {
    return "stage-6 PR #27 review round: Vercel cron fail-closed without CRON_SECRET, constant-time bearer comparison";
  }
  if (path === "cmd/api/workers.test.ts") {
    return "Workers entry boot wiring: composition registered with ctx.waitUntil so /ready can flip (local runtime measurement 2027-01-01)";
  }
  if (path.startsWith("cmd/api/")) {
    return "stage-4 entry-point skeleton; boot/probe state machine in cmd/api/boot.ts";
  }
  if (path.includes(".marshal.") || path.includes("generate-marshal")) {
    return "stage-5 D-21 generated marshal/decode pair or generator; regenerate, do not hand-edit";
  }
  if (path.startsWith("scripts/conformance/") || path === ".github/workflows/conformance.yml") {
    return "stage-6 conformance harness; black-box gate, no upstream file counterpart";
  }
  if (path.startsWith("internal/jobs/staged_upload_cleanup")) {
    return "stage-10 gate-16 staged-upload cleanup job + retention tests (audit A-1); TS-only production behaviour, no upstream counterpart";
  }
  if (path.startsWith("platform/")) {
    return "stage-4 platform layout and isolation rules; implementations land per runtime";
  }
  if (path.startsWith("scripts/porting/pilot/") || path.startsWith("docs/porting/pilot/")) {
    return "stage-3 pilot throwaway evidence; exempt per PORTING.md section 12, not production code";
  }
  if (path.startsWith("scripts/judge/")) {
    return "judge toolkit (black-box/stateful/live verification); no upstream counterpart";
  }
  if (path.startsWith("scripts/conformance/")) {
    return "stage-6/10 conformance harness; black-box gate, no upstream file counterpart";
  }
  if (path.startsWith("scripts/porting/postgres-contract/")) {
    return "postgres contract harness; no upstream counterpart";
  }
  if (path.startsWith("scripts/release/")) {
    return "release packaging tooling; no upstream counterpart";
  }
  if (path.startsWith("scripts/porting/")) {
    return "porting tooling; no upstream counterpart";
  }
  if (path.startsWith("tests/e2e-ui/")) {
    return "dashboard UI e2e harness; no upstream counterpart";
  }
  if (path.startsWith(".github/workflows/")) {
    return "port CI workflow; no upstream counterpart";
  }
  if (path.startsWith("docs/porting/")) {
    return "porting stage report/ledger; no upstream counterpart";
  }
  if (path.startsWith("internal/") && path.endsWith(".test.ts")) {
    return "consolidated TS test suite; Go test files covered here map to it per-row (TS_PATH_OVERRIDES), no single upstream test file counterpart";
  }
  if (path.startsWith("internal/")) {
    return "port-only internal module; no single upstream file counterpart";
  }
  return "stage-11 reverse-completeness registration; port-only artifact, no upstream counterpart";
}
const GENERATED_OUTPUTS = new Set([
  "MAPPING.tsv",
  "docs/porting/inventory.json",
  "docs/porting/inventory.md",
  "docs/porting/license-inventory.md",
]);

const ASSET_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".avif",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".zip",
  ".gz", ".tgz", ".bin", ".pem", ".crt", ".key", ".der", ".wasm",
]);
const D3_PACKAGES = new Set([
  "bucket", "crypto", "rollout", "update", "bsdiff", "keyStore",
]);
const D1_PACKAGES = new Set([
  "types", "helpers", "validation", "version", "metrics",
]);
const D3_NAME = /(sign|bucket|rollout|manifest|publish|rollback|auth|token|client_ip|multipart|presign|cas_|seal)/i;

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function trackedFiles() {
  // Files tracked at the pin, plus stage-0 additions already in the tree.
  const atPin = git(["ls-tree", "-r", "--name-only", PIN])
    .split("\n").filter(Boolean);
  return [...new Set(atPin)].sort();
}

function isEe(path) {
  return path.split("/").includes("ee");
}
function ext(path) {
  const base = path.split("/").pop();
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i).toLowerCase();
}
function lineCount(path) {
  // Count newline bytes only; content is not retained or emitted.
  try {
    const buf = readFileSync(join(root, path));
    let n = 0;
    for (const b of buf) if (b === 10) n++;
    return buf.length && buf[buf.length - 1] !== 10 ? n + 1 : n;
  } catch {
    return 0;
  }
}
function readText(path) {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
}

function licenseOf(path) {
  if (isEe(path)) return "ee";
  if (ASSET_EXT.has(ext(path))) return "asset";
  if (path.includes("/testdata/") || path.startsWith("test/keys/")) return "asset";
  if (path.startsWith("test/sample-exports/") || path.startsWith("test/test-updates/")) return "asset";
  if (path.startsWith("test/load/results/")) return "asset";
  if (path.endsWith(".lock") || path.endsWith("package-lock.json")) return "asset";
  return "mit";
}

function tsPathOf(path, license) {
  if (path === "go.mod") return "package.json";
  if (path === "go.sum") return "package-lock.json";
  if (path.endsWith("_test.go")) return path.slice(0, -"_test.go".length) + ".test.ts";
  if (path.endsWith(".go")) return path.slice(0, -3) + ".ts";
  return path;
}

function statusOf(path, license) {
  if (license === "ee") return "excluded";
  if (path.includes("/pgdb/")) return "generated";
  if (path === "go.mod" || path === "go.sum") return "excluded";
  return "pending";
}

function difficultyOf(path, license) {
  if (license === "ee") return "D0"; // excluded; stub interfaces are D4 work at MIT call sites
  const e = ext(path);
  if (license === "asset") return "D0";
  if ([".sql", ".json", ".yaml", ".yml", ".toml", ".md", ".sum", ".mod"].includes(e)) return "D0";
  if (path.includes("/pgdb/")) return "D0";
  if (path.startsWith("helm/") || path.startsWith("grafana/")) return "D0";
  const pkg = path.startsWith("internal/") ? path.split("/")[1] : "";
  const base = path.split("/").pop();
  if (base === "LICENSE" || base.startsWith(".git") || base === ".keep") return "D0";
  if (path.startsWith("apps/")) return "D1"; // already TypeScript: maintain/integrate
  if (path === "cmd/api/main.go") return "D3"; // wiring incl. ee interface points
  if (path.endsWith("_test.go")) {
    return D3_PACKAGES.has(pkg) || path.startsWith("test/") ? "D2" : "D1";
  }
  if (D3_NAME.test(base) && (path.startsWith("internal/") || path.startsWith("config/"))) return "D3";
  if (D3_PACKAGES.has(pkg)) return "D3";
  if (D1_PACKAGES.has(pkg)) return "D1";
  if (e === ".go" || e === ".ts" || e === ".tsx" || e === ".js" || e === ".mjs") return "D2";
  return "D1";
}

function notesOf(path, license, status) {
  const notes = [];
  if (license === "ee") notes.push("ee: not ported; ts_path is the clean-room stub candidate path, stubs only at interface points");
  if (status === "generated") notes.push("sqlc-generated; regenerate from queries/*.sql, do not hand-port");
  if (path.endsWith("_test.go")) notes.push("port-or-judge decision in stage 1; exclusion needs recorded reason");
  if (path.endsWith(".sql")) notes.push("keep as-is: SQL text unchanged");
  if (path.includes("/migrations/") && path.endsWith(".sql")) notes.push("keep as-is: migration unchanged");
  if (path.includes("/migrations/") && path.endsWith(".go") && !path.endsWith("_test.go")) notes.push("Go migration: port logic, migration unit unchanged");
  if (/\.(ts|tsx)$/.test(path) && license === "mit") notes.push("already TypeScript; keep path and structure");
  if (path === "go.mod" || path === "go.sum") notes.push("replaced by package.json/tsconfig.json");
  if (path === "Dockerfile" || path === "Dockerfile-dev") notes.push("deployment asset: Node/Bun image counterpart in stage 8");
  return notes.join("; ");
}

// ---- collect -------------------------------------------------------------
const files = trackedFiles();
const rows = files.map((path) => {
  const license = licenseOf(path);
  const status = statusOf(path, license);
  return {
    go_path: path,
    ts_path: tsPathOf(path, license),
    status,
    license,
    difficulty: difficultyOf(path, license),
    divergence: license === "ee" ? "ee excluded from parity guarantee" : "",
    last_synced_sha: PIN,
    notes: notesOf(path, license, status),
    loc: license === "ee" ? 0 : lineCount(path), // ee bytes never read
  };
});
for (const path of TS_ONLY) {
  rows.push({
    go_path: "",
    ts_path: path,
    status: "ts-only",
    license: "mit",
    difficulty: "D0",
    divergence: "port-only artifact; no upstream counterpart",
    last_synced_sha: PIN,
    notes: tsOnlyNotes(path),
    loc: existsSync(join(root, path)) ? lineCount(path) : 0,
  });
}
// Preserve manual ledger edits: status ported/stub, and any divergence,
// notes, difficulty, or last_synced_sha that differs from the computed
// value, survive regeneration unless --refresh-classification is passed.
if (!process.argv.includes("--refresh-classification") && existsSync(join(root, "MAPPING.tsv"))) {
  const prev = new Map();
  const lines = readText("MAPPING.tsv").trimEnd().split("\n");
  const header = lines[0].split("\t");
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  for (const line of lines.slice(1)) {
    const c = line.split("\t");
    prev.set(c[idx.go_path] || c[idx.ts_path], c);
  }
  for (const r of rows) {
    const c = prev.get(r.go_path || r.ts_path);
    if (!c) continue;
    if (["ported", "stub", "excluded"].includes(c[idx.status])) r.status = c[idx.status];
    for (const col of ["divergence", "notes", "difficulty", "last_synced_sha"]) {
      if (c[idx[col]] && c[idx[col]] !== r[col]) r[col] = c[idx[col]];
    }
  }
}

// Consolidated test counterparts (stage-9 audit, stage-11 ledger fix):
// these Go test files are covered by a consolidated TS suite, not by
// the mechanical foo.test.ts path tsPathOf computes -- that file does
// not exist, and claiming it did made the ledger lie about coverage.
// The override points ts_path at the real suite (several Go test rows
// may share one suite) and the divergence column records why there is
// no 1:1 test file. scripts/porting/check-mapping.mjs enforces that
// every non-excluded ts_path exists and that shared ts_path values
// are exactly these consolidated rows.
const TS_PATH_OVERRIDES = {
  "internal/branch/empty_pattern_test.go": "internal/branch/pattern.test.ts",
  "internal/bucket/sourcemaps_test.go": "internal/bucket/bucket.test.ts",
  "internal/bucket/staging_test.go": "internal/bucket/bucket.test.ts",
  "internal/bucket/stores_test.go": "internal/bucket/bucket.test.ts",
  "internal/bucket/upload_test.go": "internal/bucket/bucket.test.ts",
  "internal/bucket/v2_migration_test.go": "internal/bucket/bucket.test.ts",
  "internal/database/postgres/migrations/seal_legacy_keys_test.go": "internal/database/postgres/migrations/migrate_infra_to_db.test.ts",
  "internal/expoimport/history_test.go": "internal/expoimport/expoimport.test.ts",
  "internal/expoimport/service_test.go": "internal/expoimport/expoimport.test.ts",
  "internal/handlers/dashboard/apps_handler_test.go": "internal/handlers/dashboard/dashboard_handlers.test.ts",
  "internal/handlers/dashboard/channels_branch_surfing_test.go": "internal/handlers/dashboard/dashboard_handlers.test.ts",
  "internal/handlers/dashboard/password_change_handler_test.go": "internal/handlers/dashboard/dashboard_handlers.test.ts",
  "internal/handlers/dashboard/password_reset_handler_test.go": "internal/handlers/dashboard/dashboard_handlers.test.ts",
  "internal/handlers/dashboard/publish_handler_test.go": "internal/handlers/handlers.test.ts",
  "internal/handlers/errors_test.go": "internal/handlers/handlers.test.ts",
  "internal/handlers/manifest_params_test.go": "internal/handlers/handlers.test.ts",
  "internal/handlers/publish_group_params_test.go": "internal/handlers/handlers.test.ts",
  "internal/oauth/authorize_test.go": "internal/oauth/oauth.test.ts",
  "internal/oauth/handler_test.go": "internal/oauth/oauth.test.ts",
  "internal/oauth/token_test.go": "internal/oauth/oauth.test.ts",
  "internal/providers/aws/signing_keys_test.go": "internal/services/signingkeytest/signingkeytest.test.ts",
  "internal/providers/gcp/signing_keys_test.go": "internal/services/signingkeytest/signingkeytest.test.ts",
  "internal/repository/asset_mapping_postgres_test.go": "internal/repository/update_postgres.test.ts",
  "internal/repository/branch_postgres_test.go": "internal/repository/postgres.test.ts",
  "internal/repository/bundle_patch_postgres_test.go": "internal/repository/postgres.test.ts",
  "internal/repository/channel_branch_surfing_postgres_test.go": "internal/repository/postgres.test.ts",
  "internal/repository/publish_group_postgres_test.go": "internal/repository/update_postgres.test.ts",
  "internal/repository/refresh_token_postgres_test.go": "internal/repository/postgres.test.ts",
  "internal/repository/rollout_activation_test.go": "internal/services/services.test.ts",
  "internal/repository/server_instance_bucket_test.go": "internal/repository/bucket.test.ts",
  "internal/repository/signing_keys_postgres_test.go": "internal/repository/postgres.test.ts",
  "internal/repository/sourcemap_hash_postgres_test.go": "internal/repository/update_postgres.test.ts",
  "internal/repository/user_postgres_test.go": "internal/repository/postgres.test.ts",
  "internal/services/app_service_test.go": "internal/crypto/crypto.test.ts",
  "internal/services/asset_branch_guard_test.go": "internal/services/stage9_p0_gaps.test.ts",
  "internal/services/branch_surf_block_test.go": "internal/services/stage9_p0_gaps.test.ts",
  "internal/services/branch_surf_rule_test.go": "internal/services/services.test.ts",
  "internal/services/branch_surfing_cache_test.go": "internal/services/stage9_p0_gaps.test.ts",
  "internal/services/branch_surfing_test.go": "internal/services/services.test.ts",
  "internal/services/bsdiff_protocol_test.go": "internal/cdn/patch_redirect.test.ts",
  "internal/services/bsdiff_route_test.go": "internal/handlers/handlers.test.ts",
  "internal/services/bsdiff_service_test.go": "internal/services/auth.test.ts",
  "internal/services/cli_auth_service_test.go": "internal/services/auth.test.ts",
  "internal/services/dashboard_auth_service_test.go": "internal/services/auth.test.ts",
  "internal/services/deployment_dedup_test.go": "internal/bucket/bucket.test.ts",
  "internal/services/deployment_identical_test.go": "internal/update/updates.test.ts",
  "internal/services/header_dictionary_test.go": "internal/services/services.test.ts",
  "internal/services/patch_cache_test.go": "internal/services/services.test.ts",
  "internal/services/protocol_cache_test.go": "internal/services/stage9_p0_gaps.test.ts",
  "internal/services/publish_group_test.go": "internal/handlers/handlers.test.ts",
  "internal/services/session_revocation_test.go": "internal/services/auth.test.ts",
  "internal/services/sourcemap_upload_test.go": "internal/bucket/bucket.test.ts",
  "internal/services/user_password_reset_test.go": "internal/handlers/dashboard/dashboard_handlers.test.ts",
  "internal/services/user_service_test.go": "internal/services/auth.test.ts",
  "internal/update/identical_test.go": "internal/update/updates.test.ts",
  "internal/update/verify_test.go": "internal/update/updates.test.ts",
  "test/assets_test.go": "internal/handlers/handlers.test.ts",
  "test/body_limit_test.go": "internal/middleware/body_limit_middleware.test.ts",
  "test/cache_keys_test.go": "internal/services/stage9_p0_gaps.test.ts",
  "test/channel_mapping_cache_test.go": "internal/services/stage9_p0_gaps.test.ts",
  "test/cli_token_reach_test.go": "internal/router/access_app.test.ts",
  "test/dashboard_path_traversal_test.go": "internal/router/router.test.ts",
  "test/dashboard_test.go": "internal/handlers/dashboard/dashboard_handlers.test.ts",
  "test/expo_auth_test.go": "internal/providers/expo/auth.test.ts",
  "test/legacy_storage_test.go": "internal/bucketmigration/bucketmigration.test.ts",
  "test/metadata_missing_test.go": "internal/update/updates.test.ts",
  "test/migrations_test.go": "internal/database/postgres/migrations.test.ts",
  "test/public_path_test.go": "internal/router/public_path.test.ts",
  "test/republish_cas_test.go": "internal/bucket/bucket.test.ts",
  "test/republish_test.go": "internal/handlers/handlers.test.ts",
  "test/requestUpload_test.go": "internal/handlers/handlers.test.ts",
  "test/rollback_test.go": "internal/handlers/handlers.test.ts",
  "test/rollout_stateless_test.go": "internal/handlers/handlers.test.ts",
  "test/trailing_slash_test.go": "internal/router/router.test.ts",
  "test/uploaded_content_headers_test.go": "internal/handlers/handlers.test.ts",
  "test/url_encoding_test.go": "internal/gostd/net_url.test.ts",
};

for (const r of rows) {
  const override = TS_PATH_OVERRIDES[r.go_path];
  if (override) {
    r.ts_path = override;
    if (!r.divergence) {
      r.divergence = `test consolidated into ${override}; no 1:1 test file`;
    }
  }
  // Excluded files that were never translated have no TS counterpart:
  // an empty ts_path plus the recorded divergence reason is the truthful
  // ledger entry. A fictional would-be path reads as coverage that does
  // not exist. Keep-as-is excluded files (example app, go.mod ->
  // package.json) keep their existing ts_path.
  if (r.status === "excluded" && r.license !== "ee" && r.ts_path &&
      !existsSync(join(root, r.ts_path))) {
    r.ts_path = "";
  }
  // Divergence column completeness: every status except a faithful
  // "ported" row must say how it differs from upstream. Reasons already
  // recorded in notes are promoted into the column deterministically.
  if (!r.divergence && r.status === "generated") {
    r.divergence = "generated counterpart; regenerate, do not hand-edit";
  } else if (!r.divergence && r.status === "pending") {
    r.divergence = "pending decision; retained as-is, see notes";
  } else if (!r.divergence && r.status === "excluded") {
    r.divergence = r.notes.includes("P2 reference client")
      ? "excluded from parity guarantee: P2 reference client, out of server parity"
      : r.notes.includes("P2 placeholder")
        ? "excluded from parity guarantee: P2 placeholder"
        : r.go_path === "go.mod" || r.go_path === "go.sum"
          ? "replaced by package.json/package-lock.json; no Go module in the port"
          : "excluded from parity guarantee; see notes";
  }
}
rows.sort((a, b) =>
  (a.go_path || a.ts_path).codeCompare(b.go_path || b.ts_path));

// MIT-side ee dependency points + Go package graph + env keys + routes.
const eeDeps = []; // {file, line, ee_package}
const goEdges = new Map(); // pkg -> Set(pkg)
const envKeys = new Map(); // key -> Set(file)
const routes = new Map(); // route -> Set(file)
const goImportRe = /^\s*(?:\w+\s+)?"(xprem\/[^"]+)"/;
const envRe = /(?:GetEnv|os\.Getenv|os\.LookupEnv)\("([A-Z0-9_]+)"\)/g;
const envTagRe = /env:"([A-Z0-9_]+)(?:,[^"]*)?"/g;
const routeRe = /"(\/[A-Za-z0-9_\-.\/{}:*]*)"/g;

for (const path of files) {
  if (isEe(path)) continue; // never inspect ee content
  if (!path.endsWith(".go")) continue;
  const text = readText(path);
  const pkg = path.split("/").slice(0, -1).join("/") || ".";
  text.split("\n").forEach((line, i) => {
    const m = line.match(goImportRe);
    if (m) {
      const target = m[1].replace(/^xprem\//, "");
      if (target.startsWith("ee/") || target === "ee") {
        eeDeps.push({ file: path, line: i + 1, ee_package: target });
      } else if (!path.endsWith("_test.go") && target !== pkg) {
        if (!goEdges.has(pkg)) goEdges.set(pkg, new Set());
        goEdges.get(pkg).add(target);
      }
    }
  });
  for (const re of [envRe, envTagRe]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (!envKeys.has(m[1])) envKeys.set(m[1], new Set());
      envKeys.get(m[1]).add(path);
    }
  }
  if ((path.startsWith("internal/router/") || path.startsWith("internal/handlers/") ||
       path === "cmd/api/main.go") && !path.endsWith("_test.go")) {
    routeRe.lastIndex = 0;
    let m;
    while ((m = routeRe.exec(text))) {
      if (m[1].length < 2) continue;
      if (!routes.has(m[1])) routes.set(m[1], new Set());
      routes.get(m[1]).add(path);
    }
  }
}
// Dashboard MIT -> ee imports (path-level only).
const tsEeDeps = [];
for (const path of files) {
  if (isEe(path) || !/\.(ts|tsx)$/.test(path)) continue;
  const text = readText(path);
  text.split("\n").forEach((line, i) => {
    if (/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*(?:^|\/)ee\/[^"']*["']/.test(line)) {
      tsEeDeps.push({ file: path, line: i + 1, import: line.trim().slice(0, 160) });
    }
  });
}

// Env keys referenced outside GetEnv literals: helm values, compose,
// app bundles, and map-literal bucket names in MIT Go code.
for (const path of files) {
  if (isEe(path)) continue;
  const isHelm = path.startsWith("helm/");
  const isCompose = path === "docker-compose.yml";
  const isApp = path.startsWith("apps/") && /\.(ts|tsx|js|json|yaml|yml)$/.test(path);
  const isGoMap = path.endsWith(".go") && !path.endsWith("_test.go");
  if (!isHelm && !isCompose && !isApp && !isGoMap) continue;
  const text = readText(path);
  const patterns = [];
  if (isHelm || isCompose) patterns.push(/\b([A-Z][A-Z0-9_]{2,})\s*[:=]/g);
  if (isApp) patterns.push(/\b((?:VITE|EXPO_PUBLIC|XPREM)_[A-Z0-9_]+)\b/g);
  if (isGoMap) patterns.push(/"([A-Z][A-Z0-9_]*_(?:NAME|PATH|URL|KEY|SECRET|TOKEN|MODE|ENABLED|DISABLED))"/g);
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      if (!envKeys.has(m[1])) envKeys.set(m[1], new Set());
      envKeys.get(m[1]).add(path);
    }
  }
}

// DefaultEnvValues map in config/config.go: literal defaults only;
// computed defaults (resolveDefaultBaseUrl) are recorded as "<computed>".
const envDefaults = {};
{
  const cfg = readText("config/config.go");
  const block = cfg.match(/var DefaultEnvValues = map\[string\]string\{([\s\S]*?)\n\}/);
  if (block) {
    for (const m of block[1].matchAll(/"([A-Z0-9_]+)":\s*(?:"([^"]*)"|(\w+\(\)))/g)) {
      envDefaults[m[1]] = m[2] !== undefined ? m[2] : "<computed>";
    }
  }
}

function summarize(keyFn) {
  const out = {};
  for (const r of rows) {
    if (!r.go_path) continue;
    const k = keyFn(r);
    out[k] = out[k] || { files: 0, loc: 0 };
    out[k].files++;
    out[k].loc += r.loc;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.codeCompare(b)));
}

const byLicense = summarize((r) => r.license);
const byDifficulty = summarize((r) => r.difficulty);
const byTopDir = summarize((r) => r.go_path.split("/")[0]);
const byStatus = summarize((r) => r.status);

const packages = {};
for (const r of rows) {
  if (!r.go_path) continue;
  const dir = r.go_path.split("/").slice(0, -1).join("/") || ".";
  packages[dir] = packages[dir] || { files: 0, loc: 0, license: r.license, deps: [] };
  packages[dir].files++;
  packages[dir].loc += r.loc;
  if (packages[dir].license !== r.license) packages[dir].license = "mixed";
}
for (const [pkg, deps] of [...goEdges.entries()].sort()) {
  if (packages[pkg]) packages[pkg].deps = [...deps].sort();
}

const sqlFiles = files.filter((f) => f.endsWith(".sql"));
const inventory = {
  pin: PIN,
  generated_by: "scripts/porting/generate-inventory.mjs",
  totals: { tracked_files: files.length, mapping_rows: rows.length },
  by_license: byLicense,
  by_difficulty: byDifficulty,
  by_top_dir: byTopDir,
  by_status: byStatus,
  packages: Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a.codeCompare(b))),
  ee_dependency_points: eeDeps.sort((a, b) =>
    a.file.codeCompare(b.file) || a.line - b.line),
  dashboard_ee_imports: tsEeDeps.sort((a, b) =>
    a.file.codeCompare(b.file) || a.line - b.line),
  env_keys: Object.fromEntries(
    [...new Set([...envKeys.keys(), ...Object.keys(envDefaults)])]
      .sort((a, b) => a.codeCompare(b))
      .map((k) => [k, {
        default: envDefaults[k] ?? null,
        files: [...(envKeys.get(k) || [])].sort(),
      }])),
  routes: Object.fromEntries(
    [...routes.entries()].sort(([a], [b]) => a.codeCompare(b))
      .map(([k, v]) => [k, [...v].sort()])),
  sql: {
    files: sqlFiles,
    postgres_sql_migrations: sqlFiles.filter((f) => f.includes("database/postgres/migrations/")).length,
    postgres_go_migrations: files.filter((f) =>
      f.includes("database/postgres/migrations/") && f.endsWith(".go") &&
      !f.endsWith("_test.go") && !f.endsWith("engine.go")),
    migration_dir_files: files.filter((f) => f.includes("database/postgres/migrations/")).length,
    clickhouse_migrations: sqlFiles.filter((f) => f.includes("clickhouse")).length,
    query_files: sqlFiles.filter((f) => f.includes("/queries/")),
    sqlc_named_queries: sqlFiles.filter((f) => f.includes("/queries/"))
      .reduce((n, f) => n + (readText(f).match(/^-- name:/gm) || []).length, 0),
    create_table_statements: sqlFiles
      .filter((f) => f.includes("database/postgres/migrations/"))
      .reduce((n, f) => n + (readText(f).match(/create table/gi) || []).length, 0),
  },
  tests: {
    go_test_files: files.filter((f) => f.endsWith("_test.go")).length,
    by_top_dir: summarize((r) => r.go_path.endsWith("_test.go") ? r.go_path.split("/")[0] : "(non-test)"),
  },
  deployment_assets: files.filter((f) =>
    /^(Dockerfile|docker-compose|prometheus\.yml|mcp\.json|Makefile|\.dockerignore|sqlc\.yaml|helm\/|grafana\/|scripts\/|\.github\/workflows\/)/.test(f) ||
    /^apps\/[^/]+\/(package\.json|vite\.config\.[tj]s|app\.json|metro\.config\.js)$/.test(f)),
  apps: Object.fromEntries(
    ["dashboard", "eoas", "example-app", "control-center", "updates-debugger"].map((app) => {
      const appFiles = rows.filter((r) => r.go_path.startsWith(`apps/${app}/`));
      const pkgJson = readText(`apps/${app}/package.json`);
      let name = "", version = "";
      try {
        const parsed = JSON.parse(pkgJson);
        name = parsed.name || "";
        version = parsed.version || "";
      } catch { /* no package.json */ }
      return [app, {
        files: appFiles.length,
        loc: appFiles.reduce((s, r) => s + r.loc, 0),
        ee_files: appFiles.filter((r) => r.license === "ee").length,
        package_name: name,
        package_version: version,
      }];
    })),
};

// ---- render --------------------------------------------------------------
const tsvHeader = ["go_path", "ts_path", "status", "license", "difficulty",
  "divergence", "last_synced_sha", "notes"].join("\t");
const mappingTsv = [tsvHeader, ...rows.map((r) =>
  [r.go_path, r.ts_path, r.status, r.license, r.difficulty,
   r.divergence, r.last_synced_sha, r.notes].join("\t"))].join("\n") + "\n";

function table(obj, cols) {
  const head = `| ${cols.join(" | ")} |`;
  const sep = `| ${cols.map(() => "---").join(" | ")} |`;
  const body = Object.entries(obj).map(([k, v]) =>
    `| ${[k, ...cols.slice(1).map((c) => v[c.toLowerCase()])].join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

const eePkgs = [...new Set(eeDeps.map((d) => d.ee_package))].sort();
const inventoryMd = `# Stage-0 inventory

Generated by \`scripts/porting/generate-inventory.mjs\` from upstream pin
\`${PIN}\`. Do not edit by hand; regenerate instead. Machine-readable form:
\`inventory.json\` in this directory. Per-file mapping: \`MAPPING.tsv\` at the
repository root.

## Totals

- Tracked files at pin: ${files.length}
- Mapping rows (including port-only artifacts): ${rows.length}
- Go test files: ${inventory.tests.go_test_files}
- SQL files: ${sqlFiles.length} (Postgres SQL migrations ${inventory.sql.postgres_sql_migrations}, Go migrations ${inventory.sql.postgres_go_migrations.length}, ClickHouse migrations ${inventory.sql.clickhouse_migrations}, sqlc named queries ${inventory.sql.sqlc_named_queries})
- Environment/config keys inventoried: ${Object.keys(inventory.env_keys).length} (defaults in inventory.json)
- Route literals found in router/handlers: ${routes.size}
- LOC for asset files (lockfiles, fixtures, binaries) is a newline count, not source size.

## By license

${table(byLicense, ["License", "Files", "LOC"])}

## By difficulty (draft)

${table(byDifficulty, ["Difficulty", "Files", "LOC"])}

## By top-level directory

${table(byTopDir, ["Directory", "Files", "LOC"])}

## By mapping status

${table(byStatus, ["Status", "Files", "LOC"])}

## Apps

| App | Files | LOC | ee files | Package | Version |
| --- | --- | --- | --- | --- | --- |
${Object.entries(inventory.apps).map(([k, v]) =>
  `| ${k} | ${v.files} | ${v.loc} | ${v.ee_files} | ${v.package_name} | ${v.package_version} |`).join("\n")}

## ee dependency points (MIT Go code importing ee)

${eeDeps.length} import sites in ${new Set(eeDeps.map((d) => d.file)).size} MIT files,
covering ${eePkgs.length} ee packages: ${eePkgs.map((p) => `\`${p}\``).join(", ")}.
Dashboard MIT code importing ee paths: ${tsEeDeps.length} sites.
Full list with line numbers: \`inventory.json\` (\`ee_dependency_points\`,
\`dashboard_ee_imports\`). Fallback replacements are specified in
\`license-inventory.md\` and \`compatibility.md\`.

## Reconciliation with planning estimates

- Migrations: planning said 57. Measured: the Postgres migrations
  directory holds ${inventory.sql.migration_dir_files} files =
  ${inventory.sql.postgres_sql_migrations} SQL migrations +
  ${inventory.sql.postgres_go_migrations.length} Go migrations + engine +
  tests. Migration units are SQL + Go migrations; all are kept unchanged
  as units, Go migration logic is ported.
- sqlc: ${inventory.sql.sqlc_named_queries} named queries in
  ${inventory.sql.query_files.length} query files;
  ${inventory.sql.create_table_statements} CREATE TABLE statements.
- ee files at the pin: ${byLicense.ee.files}. In this tree they are
  clean-room stubs (stage 8); \`check-ee-boundary.mjs --distribution\`
  passes with 0 ee originals. Public distribution remains gated on
  \`legal-review-checklist.md\`.

## External surface

- Routes: see \`inventory.json\` \`routes\` (literals from \`internal/router\`
  and \`internal/handlers\`; registration semantics are verified by the
  stage-1 judge, not by this inventory).
- SQL: Postgres migrations and query files are kept byte-identical;
  ClickHouse migrations are retained in-tree, implementation excluded.
- Storage/signing/bucketing packages: \`internal/objectstore\`,
  \`internal/crypto\`, \`internal/keyStore\`, \`internal/bucket\`,
  \`internal/rollout\` (see \`packages\` in \`inventory.json\` for the
  dependency graph).
- Deployment assets: ${inventory.deployment_assets.length} files
  (Docker, compose, helm, grafana, CI workflows; list in \`inventory.json\`).
`;

const licenseMd = `# License inventory and distribution allowlist

Generated by \`scripts/porting/generate-inventory.mjs\` from upstream pin
\`${PIN}\`. Per-file classification is in \`MAPPING.tsv\` (column
\`license\`). This document is an engineering inventory, not legal advice;
the clean-room procedure requires separate legal review before public
distribution.

## License boundary

- In the upstream tree, every directory named \`ee/\` at any depth (for
  example \`ee/\` and \`apps/dashboard/src/ee/\`) is under the Mercure
  Technologies Enterprise Edition License; everything else is MIT. This
  distribution is MIT-only (see \`LICENSE.md\`): ee paths here contain
  clean-room stubs, enterprise features are not included, and no
  commercial license is granted. Third-party material keeps its own
  license (see \`THIRD_PARTY_NOTICES.md\`).
- Classification rule used by the generator: a file is \`ee\` if any path
  segment is exactly \`ee\`; binary/test-fixture/lockfile files outside
  \`ee/\` are \`asset\`; all other files are \`mit\`. Third-party material
  inside the MIT tree keeps its own license (for example
  \`internal/bsdiff/LICENSE\`, test fixture licenses, fonts, logos, and npm
  dependencies; inventory in \`THIRD_PARTY_NOTICES.md\`). Test
  private keys under \`test/keys/\` and example-app certs are fixtures and
  are never distributed.
- The ee license allows free production use of some features (for example
  Observe) but that permission does not extend to a build that adds or
  substitutes for a license-key feature (SSO, RBAC, audit, API token
  restrictions, and similar). The port does not interpret the free-use
  permission as permission to reimplement or distribute ee features; the
  community fallbacks below need legal review before public distribution
  precisely because of the substitution clause.

${table(byLicense, ["License", "Files", "LOC"])}

## Distribution allowlist

- Distributable in the TypeScript port: \`mit\` files (ported or kept) and
  \`asset\` files that are not derived from ee code, subject to their own
  notices (for example \`internal/bsdiff/LICENSE\`).
- Never distributable from this port: any \`ee\` file content, in source,
  bundle, source map, or CI artifact form. ee paths in the port contain
  only clean-room stubs written from MIT-side interface signatures and the
  community-mode behavior specification; stub authors must not read ee
  source.
- Enforcement: \`scripts/porting/check-ee-boundary.mjs\` (CI workflow
  \`.github/workflows/porting-boundary.yml\`) fails on new ee imports from
  MIT code (upstream dashboard sites are frozen in
  \`scripts/porting/ee-import-baseline.tsv\`), on mapping/license
  inconsistencies, on unmarked ee stubs, and on artifact trees whose paths
  or text content reference ee code. MIT and third-party license notices
  must ship inside every distribution artifact (Docker image, npm package,
  templates).
- Current state: ee originals were replaced by clean-room stubs in
  stage 8 and \`check-ee-boundary.mjs --distribution\` passes with 0 ee
  originals. Public distribution is still gated on the legal review
  in \`legal-review-checklist.md\` (substitution clause, provenance
  sufficiency, namespace/trademark), not on stub replacement.

## ee dependency points and community fallback

MIT Go code imports ee packages at ${eeDeps.length} sites in
${new Set(eeDeps.map((d) => d.file)).size} files (all under
\`internal/router\`); dashboard MIT code imports ee paths at
${tsEeDeps.length} sites. Exact sites: \`inventory.json\`.

| ee package | Community fallback in the port | Direction |
| --- | --- | --- |
| \`ee/rbac\` | Admin/member roles only; finer permission checks deny | fail-closed |
| \`ee/apikeyrestrictions\` | Operations governed by a restricted key are rejected when the restriction cannot be enforced; recording the restriction never substitutes for refusal (PORTING.md section 12) | fail-closed |
| \`ee/geoip\` | No GeoIP enrichment; a location-dependent restriction that cannot be evaluated denies the governed request | fail-closed |
| \`ee/branchprotection\` | Operations governed by branch protection are rejected when the protection cannot be enforced; recording the configuration never substitutes for refusal (PORTING.md section 12) | fail-closed |
| \`ee/audit\` | No audit log writes | n/a |
| \`ee/identity\` | No device check-in recording | n/a |
| \`ee/observe\` | Ingest endpoints ack-and-drop after auth and rate limits; no ClickHouse writes | n/a |
| \`ee/sso\` | Local accounts only; SSO-only accounts cannot sign in | fail-closed |
| \`ee/licensing\` | No license key checks; license status routes report community mode | n/a |
| \`ee/mcptools\` | MIT MCP tools only; ee tool calls return an unsupported error | fail-closed |
| \`ee/symbolication\` | No symbolication; source-map upload follows the MIT upload path | n/a |
| \`ee/telemetry\` | No telemetry reporting | n/a |
| custom attributes (license-listed, no MIT import site) | Not implemented | fail-closed |

Dashboard ee screens (permissions, SSO, license, Observe navigation) are
removed or replaced by inactive stubs in the dashboard stage; the frozen
import baseline must only shrink.

Fallback behavior is an intentional divergence from the Go original and is
recorded in \`compatibility.md\`. There are no fail-open rows: every
unsupported permission feature fails closed, and a future fail-open
exception would be a security-relevant divergence requiring a
PORTING.md section 12 amendment first.
`;

const outputs = new Map([
  ["MAPPING.tsv", mappingTsv],
  ["docs/porting/inventory.json", JSON.stringify(inventory, null, 2) + "\n"],
  ["docs/porting/inventory.md", inventoryMd],
  ["docs/porting/license-inventory.md", licenseMd],
]);

if (process.argv.includes("--check")) {
  let failed = false;
  for (const [path, content] of outputs) {
    const current = existsSync(join(root, path)) ? readText(path) : "";
    if (current !== content) {
      console.error(`stale: ${path} (regenerate with node scripts/porting/generate-inventory.mjs)`);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}
for (const [path, content] of outputs) {
  writeFileSync(join(root, path), content);
  console.log(`wrote ${path} (${content.length} bytes)`);
}
console.log(`tracked=${files.length} rows=${rows.length} ee_deps=${eeDeps.length} env_keys=${envKeys.size} routes=${routes.size}`);
