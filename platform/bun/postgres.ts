import {
  initPostgresDriver,
  type PostgresDriverFactory,
} from "../../internal/database/database.ts";
import { createPgDriverFactory, type PgExecutorOptions } from "../postgres/pg-executor.ts";

type Defaults = Omit<PgExecutorOptions, "connectionString">;

// Bun runs pg through Node compatibility, subject to stage 6 conformance.
export function createBunPostgresDriverFactory(
  defaults: Defaults = {},
): PostgresDriverFactory {
  return createPgDriverFactory({ preparedStatements: false, ...defaults });
}

export function initBunPostgresDriver(
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createBunPostgresDriverFactory(defaults);
  initPostgresDriver(factory);
  return factory;
}
