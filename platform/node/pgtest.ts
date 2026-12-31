import { initPgtest } from "../../internal/database/postgres/pgtest/pgtest.ts";
import { PgPoolExecutor, type PgExecutorOptions } from "../postgres/pg-executor.ts";

export function initNodePgtest(
  defaults?: Omit<PgExecutorOptions, "connectionString">,
): void {
  // pgtest holds one lock transaction for the package run; a pool of 1 is
  // enough, and the lock connection is the D-5 xact form.
  initPgtest({
    connect: async (dbUrl) => new PgPoolExecutor({ ...defaults, connectionString: dbUrl, max: 1 }),
  });
}

export function unwireNodePgtest(): void {
  initPgtest(null);
}
