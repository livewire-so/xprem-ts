// Port of internal/bucketmigrations/migrations.go. Go blank-imports
// the migration packages so their init() functions register them; here
// registration is an explicit call from the composition root, in the
// same order (PORTING.md section 1 init rule). Calling it twice
// registers twice, as importing twice cannot happen in Go but a double
// composition-root call is a programming error the registry does not
// dedupe, matching registry.go.

import { register20250417PersistUuid } from "./20250417_persist_uuid/20250417_persist_uuid.ts";
import { register20260422V2ScopeDataUnderAppid } from "./20260422_v2_scope_data_under_appid/20260422_v2_scope_data_under_appid.ts";

export function registerBucketMigrations(): void {
  register20250417PersistUuid();
  register20260422V2ScopeDataUnderAppid();
}
