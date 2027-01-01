// Bun entry wiring for the shared Node-API migration runner
// (platform/node-compat/migrations.ts), used through Bun's
// Node compatibility surface; Bun code never imports
// platform/node/ directly (PORTING.md section 12).
export {
  loadMigrationUnits,
  runNodeDbMigrations,
  unwireMigrationDeps,
  wireMigrationDeps,
} from "../node-compat/migrations.ts";
