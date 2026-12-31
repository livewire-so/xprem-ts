// Port of internal/repository/blob_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, not
// yet merged into this base; the repository is adapted to that
// shard's actual scalar design (coordinator decision), verified in
// an overlay including it. The database contract every
// *_postgres.ts file in this package compiles against is:
//
//   Engine        database.ts Engine { queries: Queries; db;
//                 withTx(ctx, fn) }; Queries is the generated class
//                 in pgdb/db.ts, row/params types live in
//                 pgdb/queries.sql.ts (serving feed rows in
//                 pgdb/serving_updates.sql.ts, table models in
//                 pgdb/models.ts). Query methods are async,
//                 camelCase sqlc names (OAuth queries keep the
//                 generated Oauth casing: getOauthClient), first
//                 argument the AbortSignal ctx. SQL text lives in
//                 the generated layer, unchanged. errNoRows and
//                 DbError are re-exported from database.ts.
//   params        name-based, never positional beyond ctx: a
//                 multi-param query takes one object literal whose
//                 fields are the generated Params class fields
//                 (mechanical renames of the sqlc params struct,
//                 name_2-style suffixes included); a single-param
//                 query takes the bare value; a no-param query
//                 takes only ctx.
//   :one          the row/scalar; no rows throws errNoRows
//                 (isNoRows), never returns null.
//   :many         T[] | null: null for zero rows (Go's nil slice),
//                 never undefined. (Integration may later switch
//                 the generated layer to []; the `?? []` defense
//                 at every consumer here stays correct either
//                 way.) Each consumer rebuilds Go's nil-vs-empty
//                 distinction in its own return value where Go
//                 has one; passthrough :many returns keep null.
//   :exec         void. :execresult a CommandTag whose
//                 rowsAffected() returns bigint. :execrows the
//                 affected count directly as bigint.
//   scalars       uuid is string | null (canonical lowercase, null
//                 for SQL NULL), timestamptz is bigint | null
//                 (Unix nanoseconds, null for SQL NULL; infinity
//                 is rejected by the generated layer on decode),
//                 interval is {months, days, microseconds} | null.
//                 The PgUUID/PgTimestamptz/PgInterval wrappers in
//                 pgtypes.ts stay repository-internal and convert
//                 at this boundary (uuidParam/uuidString,
//                 timestamptzParam/timestamptzTime, intervalParam),
//                 preserving Go pgtype semantics: a malformed id
//                 binds null, never the zero UUID.
//   nullable      a nullable column/param is T | null, null for
//                 SQL NULL; text/int/bool arrays are
//                 (T | null)[] | null. A non-nullable scalar is
//                 plain T, except uuid/timestamptz row fields,
//                 which the generated layer always types with
//                 | null.
//   int mapping   int8/int64 and Go int -> bigint; int4/int32 and
//                 narrower -> number; a nullable int keeps its
//                 width's type with | null. Percentages and row
//                 limits cross into int32 params via toInt32
//                 (wrap, never clamp).

import type { Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { uuidParam } from "./pgtypes.ts";

export class PostgresBlobRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async filterExistingHashes(
    ctx: AbortSignal,
    appId: string,
    hashes: string[] | null,
  ): Promise<string[] | null> {
    let blobs;
    try {
      blobs = await this.engine.queries.getBlobsByHashes(ctx, {
        appId: uuidParam(appId),
        hashes,
      });
    } catch (err) {
      throw errorf("failed to look up existing blobs: %w", err);
    }
    let existingHashes: string[] | null = null;
    for (const blob of blobs ?? []) {
      (existingHashes ??= []).push(blob.hash);
    }
    return existingHashes;
  }
}

export function newPostgresBlobRepository(
  engine: Engine,
): PostgresBlobRepository {
  return new PostgresBlobRepository(engine);
}
