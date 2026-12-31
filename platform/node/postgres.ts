import {
  initPostgresDriver,
  type PostgresDriverFactory,
} from "../../internal/database/database.ts";
import { createPgDriverFactory, type PgExecutorOptions } from "../postgres/pg-executor.ts";

type Defaults = Omit<PgExecutorOptions, "connectionString">;

// Direct pool. Named statements require explicit deployment opt-in.
export function createNodePostgresDriverFactory(
  defaults: Defaults = {},
): PostgresDriverFactory {
  return createPgDriverFactory({ preparedStatements: false, ...defaults });
}

export function initNodePostgresDriver(
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createNodePostgresDriverFactory(defaults);
  initPostgresDriver(factory);
  return factory;
}
