import {
  initPostgresDriver,
  type PostgresDriverFactory,
} from "../../internal/database/database.ts";
import { createPgDriverFactory, type PgExecutorOptions } from "../postgres/pg-executor.ts";

type Defaults = Omit<PgExecutorOptions, "connectionString">;

// Only opt into named statements if the transaction pooler tracks them.
export function createVercelPostgresDriverFactory(
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createPgDriverFactory({ preparedStatements: false, ...defaults });
  return {
    parseConfig: factory.parseConfig,
    createPool(ctx, parsed, config) {
      return factory.createPool(ctx, parsed, {
        ...config,
        maxConns: 1,
        minConns: Math.min(1, config.minConns || defaults.min || 0),
      });
    },
  };
}

export function initVercelPostgresDriver(
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createVercelPostgresDriverFactory(defaults);
  initPostgresDriver(factory);
  return factory;
}
