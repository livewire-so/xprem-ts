// Port of internal/bucketmigration/registry.go. Registration is
// explicit: Go's init() functions in internal/bucketmigrations become
// register calls from the composition root (PORTING.md section 1 init
// rule), never import side effects. The Go mutex only guards
// synchronous state, so the critical sections here stay synchronous
// with no lock (PORTING.md section 6).

import { sortSliceStable } from "../gostd/sort.ts";
import { timeBefore } from "../gostd/time.ts";
import type { Migration } from "./migration.ts";

let migrations: Migration[] = [];

export function register(m: Migration): void {
  migrations.push(m);
}

export function clearRegisteredMigrations(): void {
  migrations = [];
}

// all returns the registered migrations sorted stable by timestamp.
// Like Go's slice return, the array aliases the registry: later
// registrations and the in-place sort are visible through it.
export function all(): Migration[] {
  sortSliceStable(migrations, (a, b) => timeBefore(a.timestamp(), b.timestamp()));
  return migrations;
}
