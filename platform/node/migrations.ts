// Node entry wiring for the shared Node-API migration runner
// (platform/node-compat/migrations.ts).
export {
  loadMigrationUnits,
  runNodeDbMigrations,
  unwireMigrationDeps,
  wireMigrationDeps,
} from "../node-compat/migrations.ts";
