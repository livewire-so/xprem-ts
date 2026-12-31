// Port of internal/bucketmigrations/migrations.go. Go blank-imports
// the migration packages so their init() functions register them; here
// registration is an explicit call from the composition root, in the
// same order (PORTING.md section 1 init rule).
//
// The call is idempotent: Go's blank imports run once no matter how
// many entrypoints import the package, so a second
// registerBucketMigrations call is a no-op rather than a duplicate
// registration. The completion flag is set only after every migration
// is registered, and ensureMigrations refuses to run before that, so
// a composition root that forgets this call fails closed at boot
// instead of serving from a half-migrated bucket.
// clearRegisteredMigrations resets the flag with the registry, so
// tests can register afresh.

import {
  isRegistrationComplete,
  markRegistrationComplete,
} from "../bucketmigration/registry.ts";
import { register20250417PersistUuid } from "./20250417_persist_uuid/20250417_persist_uuid.ts";
import { register20260422V2ScopeDataUnderAppid } from "./20260422_v2_scope_data_under_appid/20260422_v2_scope_data_under_appid.ts";

export function registerBucketMigrations(): void {
  if (isRegistrationComplete()) {
    return;
  }
  register20250417PersistUuid();
  register20260422V2ScopeDataUnderAppid();
  markRegistrationComplete();
}
