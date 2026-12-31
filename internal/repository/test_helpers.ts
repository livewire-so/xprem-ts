// Test-only helpers for the repository judge tests. The fake engine
// implements the assumed database-shard interface (see
// blob_postgres.ts): queries is a recording proxy over per-test
// handlers, withTx runs the callback against the same fake queries
// (a throw propagates, as a rollback would surface it).
// TODO(port): internal/database/database.ts is the database shard,
// not yet merged into this base.

import type { Engine } from "../database/database.ts";
import type { Queries } from "../database/postgres/pgdb/queries.ts";
import { PortError } from "../types/errors.ts";
import { PgTimestamptz, PgUUID, parsePgUUID } from "./pgtypes.ts";

export type QueryHandler = (
  ctx: AbortSignal,
  arg?: unknown,
) => Promise<unknown> | unknown;

export interface FakeEngine {
  engine: Engine;
  calls: Array<{ method: string; arg: unknown }>;
}

export function makeFakeEngine(
  handlers: Record<string, QueryHandler>,
): FakeEngine {
  const calls: Array<{ method: string; arg: unknown }> = [];
  const queries = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") {
          return undefined;
        }
        return async (ctx: AbortSignal, arg?: unknown) => {
          calls.push({ method: prop, arg });
          const handler = handlers[prop];
          if (handler === undefined) {
            throw new PortError(`fake queries: no handler for ${prop}`);
          }
          return handler(ctx, arg);
        };
      },
    },
  ) as Queries;
  const engine: Engine = {
    queries,
    async withTx(
      _ctx: AbortSignal,
      fn: (q: Queries) => Promise<void>,
    ): Promise<void> {
      await fn(queries);
    },
  };
  return { engine, calls };
}

export function commandTag(rowsAffected: bigint): {
  rowsAffected(): bigint;
} {
  return {
    rowsAffected: () => rowsAffected,
  };
}

export function pgUuid(id: string): PgUUID {
  return parsePgUUID(id);
}

export function pgTs(unixNanos: bigint): PgTimestamptz {
  return new PgTimestamptz({ time: unixNanos, valid: true });
}

export const testAppId = "550e8400-e29b-41d4-a716-446655440000";
export const testCtx: AbortSignal = new AbortController().signal;
