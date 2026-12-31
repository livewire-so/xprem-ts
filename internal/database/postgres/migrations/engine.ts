// Port of internal/database/postgres/migrations/engine.go.

import type { Engine } from "../../database.ts";

// dbEngine is the shared database engine used by Go-based
// migrations. It is set once from the composition root (via
// setEngine) before migrations run, and read by any migration that
// needs to execute queries against the live engine (e.g. the
// infra→DB data migration).
//
// It lives here, rather than inside a dated migration file, so the
// injection point is discoverable and every migration file stays
// self-contained. New Go migrations can reference dbEngine without
// hunting for where it's declared.
export let dbEngine: Engine | null = null;

// setEngine injects the shared database engine. Called from the
// composition root before the migrations run; null clears it
// (tests that run migrations without an engine).
export function setEngine(engine: Engine | null): void {
  dbEngine = engine;
}
