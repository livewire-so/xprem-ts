// Port of internal/repository/oauth_client_postgres.go.

import { isNoRows, type Engine } from "../database/database.ts";
import { errorf } from "../gostd/fmt.ts";
import { ErrResourceNotFound } from "./errors.ts";
import {
  uuidParam,
  uuidString,
} from "./pgtypes.ts";

// OAuthClient is a dynamically registered OAuth client: a public client
// pinned to the redirect URIs it declared at registration.
export class OAuthClient {
  id = "";
  name = "";
  redirectUris: string[] | null = null;

  constructor(init?: Partial<OAuthClient>) {
    Object.assign(this, init);
  }
}

export class InsertOAuthClientParameters {
  id = "";
  name = "";
  redirectUris: string[] | null = null;

  constructor(init?: Partial<InsertOAuthClientParameters>) {
    Object.assign(this, init);
  }
}

export class PostgresOAuthClientRepository {
  engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async getOAuthClient(
    ctx: AbortSignal,
    id: string,
  ): Promise<OAuthClient> {
    let row;
    try {
      row = await this.engine.queries.getOauthClient(ctx, uuidParam(id));
    } catch (err) {
      if (isNoRows(err)) {
        throw new ErrResourceNotFound({
          resource: "oauth client",
          identifier: id,
        });
      }
      throw errorf(
        "failed to retrieve oauth client from database: %w",
        err,
      );
    }
    return new OAuthClient({
      id: uuidString(row.id),
      name: row.name,
      // The generated layer types text arrays as (string | null)[];
      // Go's []string element is never null, so null reads as "".
      redirectUris:
        row.redirectUris?.map((uri) => uri ?? "") ?? null,
    });
  }

  async insertOAuthClient(
    ctx: AbortSignal,
    params: InsertOAuthClientParameters,
  ): Promise<void> {
    try {
      await this.engine.queries.insertOauthClient(ctx, {
        id: uuidParam(params.id),
        name: params.name,
        redirectUris: params.redirectUris,
      });
    } catch (err) {
      throw errorf("failed to insert oauth client into database: %w", err);
    }
  }
}

export function newPostgresOAuthClientRepository(
  engine: Engine,
): PostgresOAuthClientRepository {
  return new PostgresOAuthClientRepository(engine);
}
