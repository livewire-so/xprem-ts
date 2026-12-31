// Port of internal/repository/server_instance_postgres.go.
// TODO(port): internal/database/database.ts and the generated
// internal/database/postgres/pgdb layer are the database shard, not
// yet merged into this base; see blob_postgres.ts for the database
// shard's actual scalar contract this file is adapted to. errNoRows is pgx.ErrNoRows' identity, owned by
// the database shard. Import paths are the Go signatures' paths.

import { errNoRows, type Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { errorsIs } from "../types/errors.ts";
import {
  newUuidString,
  parsePgUUID,
  uuidParam,
  uuidString,
} from "./pgtypes.ts";

// PostgresServerInstanceRepositoryDeps is the composition-root seam
// for the injected RNG (PORTING.md section 8).
export interface PostgresServerInstanceRepositoryDeps {
  randomBytes?: (length: number) => Uint8Array;
}

// PostgresServerInstanceRepository is the server_instance singleton: the
// deployment's permanent UUID, minted on first boot and immutable after.
export class PostgresServerInstanceRepository {
  engine: Engine;
  private readonly deps: PostgresServerInstanceRepositoryDeps;

  constructor(
    engine: Engine,
    deps?: PostgresServerInstanceRepositoryDeps,
  ) {
    this.engine = engine;
    this.deps = deps ?? {};
  }

  // GetOrCreateInstanceID returns the persisted id, minting one first if the
  // table is empty. A valid UUID seed is adopted instead of minting, so a
  // deployment moving from stateless to DB mode keeps its bucket-minted id.
  async getOrCreateInstanceId(
    ctx: AbortSignal,
    seed: string,
  ): Promise<string> {
    try {
      const existing = await this.engine.queries.getServerInstanceId(ctx);
      return uuidString(existing);
    } catch (err) {
      if (!errorsIs(err, errNoRows)) {
        throw errorf("read server instance id: %w", err);
      }
    }
    let candidate = seed;
    try {
      parsePgUUID(candidate);
    } catch {
      candidate = newUuidString(this.deps.randomBytes);
    }
    try {
      const minted = await this.engine.queries.insertServerInstance(
        ctx,
        uuidParam(candidate),
      );
      return uuidString(minted);
    } catch (err) {
      if (!errorsIs(err, errNoRows)) {
        throw errorf("mint server instance id: %w", err);
      }
    }
    // ErrNoRows here means another replica won the first-boot insert race.
    try {
      const existing = await this.engine.queries.getServerInstanceId(ctx);
      return uuidString(existing);
    } catch (err) {
      throw errorf("read server instance id after lost race: %w", err);
    }
  }
}

export function newPostgresServerInstanceRepository(
  engine: Engine,
  deps?: PostgresServerInstanceRepositoryDeps,
): PostgresServerInstanceRepository {
  return new PostgresServerInstanceRepository(engine, deps);
}
