// Port of internal/bucketmigration/registry.go. Registration is
// explicit: Go's init() functions in internal/bucketmigrations become
// register calls from the composition root (PORTING.md section 1 init
// rule), never import side effects. The Go mutex only guards
// synchronous state, so the critical sections here stay synchronous
// with no lock (PORTING.md section 6).
//
// Go's init() registration cannot be forgotten: importing the package
// registers everything before main runs. The explicit TS seam can be
// forgotten, and an empty registry would make ensureMigrations a
// silent no-op over a half-migrated bucket, so registration carries a
// completion flag: registerBucketMigrations sets it when the full set
// is registered, and ensureMigrations refuses to run until it is set
// (fail-closed divergence from Go, where the state is unreachable).

import { sortSliceStable } from "../gostd/sort.ts";
import { timeBefore } from "../gostd/time.ts";
import type { Migration } from "./migration.ts";

let migrations: Migration[] = [];
let registrationComplete = false;

export function register(m: Migration): void {
  migrations.push(m);
}

// markRegistrationComplete records that the composition root has
// registered the full migration set. Called by
// registerBucketMigrations after registering every migration; manual
// register() calls alone do not set it.
export function markRegistrationComplete(): void {
  registrationComplete = true;
}

export function isRegistrationComplete(): boolean {
  return registrationComplete;
}

export function clearRegisteredMigrations(): void {
  migrations = [];
  // Clearing returns the registry to its pre-registration state, flag
  // included, so a later registerBucketMigrations registers afresh
  // instead of no-oping over an empty registry.
  registrationComplete = false;
}

// all returns the registered migrations sorted stable by timestamp.
// Like Go's slice return, the array aliases the registry: later
// registrations and the in-place sort are visible through it.
export function all(): Migration[] {
  sortSliceStable(migrations, (a, b) => timeBefore(a.timestamp(), b.timestamp()));
  return migrations;
}
