// Port of internal/repository/blob_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, not
// yet merged into this base. Assumed interface (executor seam,
// D-4): Engine { queries: Queries; withTx(ctx, fn) }, query methods
// async with camelCase names and object-literal params whose fields
// are the mechanical renames of the sqlc params; SQL text lives in
// the generated layer, unchanged. Import paths are the Go
// signatures' paths.

import type { Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { toPgUUID } from "./pgtypes.ts";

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
        appId: toPgUUID(appId),
        hashes,
      });
    } catch (err) {
      throw errorf("failed to look up existing blobs: %w", err);
    }
    let existingHashes: string[] | null = null;
    for (const blob of blobs) {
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
