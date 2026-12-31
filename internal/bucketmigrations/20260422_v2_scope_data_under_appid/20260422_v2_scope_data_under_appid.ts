// Port of
// internal/bucketmigrations/20260422_v2_scope_data_under_appid/20260422_v2_scope_data_under_appid.go.
// Go's init() registration becomes an explicit register call from the
// composition root (PORTING.md section 1 init rule). The direct
// os.Getenv read maps to config getenv (no default; PORTING.md
// section 14 preserves which reads have defaults).

import { configLogger, getenv } from "../../../config/config.ts";
import { errorf } from "../../gostd/fmt.ts";
import { unix } from "../../gostd/time.ts";
import { BaseMigration } from "../../bucketmigration/base.ts";
import { backgroundSignal, type Bucket } from "../../bucketmigration/migration.ts";
import { register } from "../../bucketmigration/registry.ts";

// 20260422_v2_scope_data_under_appid moves v1 bucket data into the v2
// {appId}-scoped layout exactly once on boot. v1 stored updates under
// {prefix}/{branch}/{runtimeVersion}/{updateId}/…; v2 requires
// {prefix}/{appId}/{branch}/…. Without this migration, a v1 deploy that
// upgrades in place loses visibility of every previously published
// update.
//
// Only runs on the single-app flat-env path (EXPO_APP_ID set). A
// control-plane deploy (DB mode) sets no EXPO_APP_ID, so this no-ops
// there, fresh v2 installs have no v1 root-level data to re-path.
//
// There is no opt-out: upgrading to v2 means accepting the re-path. The
// move is idempotent, so a run interrupted anywhere converges on retry.
export function register20260422V2ScopeDataUnderAppid(): void {
  register(
    new BaseMigration({
      idInternal: "20260422_v2_scope_data_under_appid",
      // time.Date(2026, 4, 22, 0, 0, 0, 0, time.UTC)
      time: unix(1776816000n, 0n),
      upFunc: up,
      downFunc: async () => {},
    }),
  );
}

export async function up(b: Bucket): Promise<void> {
  const appId = getenv("EXPO_APP_ID");
  if (appId === "") {
    return;
  }
  configLogger().printf("🧱 v1→v2 bucket re-path: moving root entries under %q …", appId);
  try {
    await b.moveRootEntriesUnder(backgroundSignal(), appId);
  } catch (err) {
    throw errorf("bucket re-path: %w", err);
  }
  configLogger().printf("✅ v1→v2 bucket re-path complete.");
}
