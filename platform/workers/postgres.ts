import {
  initPostgresDriver,
  type PostgresDriverFactory,
} from "../../internal/database/database.ts";
import { createPgDriverFactory, type PgExecutorOptions } from "../postgres/pg-executor.ts";

type Defaults = Omit<PgExecutorOptions, "connectionString">;

// Hyperdrive supports named statements. Disable query caching in Wrangler
// configuration and verify read-after-write behavior in stage 6.
export function createWorkersPostgresDriverFactory(
  hyperdrive: { connectionString: string },
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createPgDriverFactory({ preparedStatements: true, ...defaults });
  return {
    parseConfig: () => factory.parseConfig(hyperdrive.connectionString),
    createPool(ctx, parsed, config) {
      return factory.createPool(ctx, factory.parseConfig(hyperdrive.connectionString), {
        ...config,
        maxConns: 1,
        minConns: Math.min(1, config.minConns || defaults.min || 0),
      });
    },
  };
}

export function initWorkersPostgresDriver(
  hyperdrive: { connectionString: string },
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createWorkersPostgresDriverFactory(hyperdrive, defaults);
  initPostgresDriver(factory);
  return factory;
}
