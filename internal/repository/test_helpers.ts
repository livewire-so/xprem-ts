// Test-only helpers for the repository judge tests. The fake engine
// implements the database-shard contract (see blob_postgres.ts):
// queries is a recording proxy over per-test handlers, withTx runs
// the callback against the same fake queries (a throw propagates,
// as a rollback would surface it). Raw executor SQL issued through
// queries.db.query (the rollout FOR UPDATE lock) is recorded as a
// "rawQuery" call and answered by the rawQuery handler, which
// returns a QueryResult-shaped { rows, rowCount }.

import { Engine } from "../database/database.ts";
import type { Queries } from "../database/postgres/pgdb/db.ts";
import type { Executor } from "../database/postgres/pgdb/runtime.ts";
import { PortError } from "../types/errors.ts";
import { uuidParam } from "./pgtypes.ts";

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
  const db: Executor = {
    query: async (text, params, signal) => {
      const arg = { text, params };
      calls.push({ method: "rawQuery", arg });
      const handler = handlers["rawQuery"];
      if (handler === undefined) {
        throw new PortError("fake queries: no handler for rawQuery");
      }
      return handler(signal ?? new AbortController().signal, arg) as Promise<{
        rows: unknown[][];
        rowCount: number;
      }>;
    },
    transaction: async (fn) => fn(db),
  };
  const queries = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "db") {
          return db;
        }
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
  const engine = new Engine({ queries, db: null });
  engine.withTx = async (
    _ctx: AbortSignal,
    fn: (q: Queries) => Promise<void>,
  ): Promise<void> => {
    await fn(queries);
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

// pgUuid is the pgdb uuid scalar for a fixture id: canonical string,
// or null for a malformed one.
export function pgUuid(id: string): string | null {
  return uuidParam(id);
}

// pgTs is the pgdb timestamptz scalar: bigint Unix nanoseconds.
export function pgTs(unixNanos: bigint): bigint {
  return unixNanos;
}

export const testAppId = "550e8400-e29b-41d4-a716-446655440000";
export const testCtx: AbortSignal = new AbortController().signal;
