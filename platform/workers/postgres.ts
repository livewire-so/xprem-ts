import {
  initPostgresDriver,
  type PostgresDriverFactory,
} from "../../internal/database/database.ts";
import { createPgDriverFactory, type PgExecutorOptions } from "../postgres/pg-executor.ts";

type Defaults = Omit<PgExecutorOptions, "connectionString">;

// Hyperdrive supports named statements. Disable query caching in Wrangler
// configuration and verify read-after-write behavior in stage 6.
//
// Clients are ephemeral on this runtime, never pooled across
// checkouts: a Workers socket belongs to the invocation that created
// it, so a client opened while composing the app hangs when a later
// request queries it (measured locally 2027-01-01: the same pooled
// client answered in its creating request and never answered again;
// a manifest poll on it was cancelled by the runtime as hung).
// Hyperdrive pools connections server-side, which is where reuse
// belongs here. Ephemeral mode also keeps pg-pool's timer-based
// lifetime recycling out of the isolate: its .unref() call on the
// numeric workerd timer handle threw inside the connect callback
// and the checkout never settled, so the default
// DB_MAX_CONN_LIFETIME=30m hung every query. With one checkout per
// connection the lifetime bound holds by construction instead.
// DB_MAX_CONNS/DB_MIN_CONNS therefore do not cap concurrency on
// this runtime; Hyperdrive's own pool limits do.
export function createWorkersPostgresDriverFactory(
  hyperdrive: { connectionString: string },
  defaults: Defaults = {},
): PostgresDriverFactory {
  const factory = createPgDriverFactory({
    preparedStatements: true,
    ...defaults,
    // After defaults on purpose: a caller-supplied default must not
    // re-enable cross-request client reuse on this runtime.
    ephemeralClients: true,
  });
  return {
    parseConfig: () => factory.parseConfig(hyperdrive.connectionString),
    createPool(ctx, parsed, config) {
      return factory.createPool(ctx, factory.parseConfig(hyperdrive.connectionString), config);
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
