// Local stub for tsc without Deno. Deployments use the real types from JSR.
declare module "jsr:@db/postgres@0.19.5" {
  export interface PoolClient {
    queryArray(config: { text: string; args?: unknown[] }): Promise<{
      rows: unknown[][];
      rowCount?: number;
    }>;
    release(): void;
    end?(): Promise<void>;
  }

  export class Pool {
    constructor(connectionString: string, size: number, lazy: boolean);
    connect(): Promise<PoolClient>;
    end(): Promise<void>;
  }
}
