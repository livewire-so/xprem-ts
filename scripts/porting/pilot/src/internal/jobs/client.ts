// Package jobs runs background work on River, a Postgres-backed job queue.
// TODO(port): import the shared PortError and errorsIs implementation (PORTING D-1 / G-24)
class PortError extends Error {
  override readonly name = "PortError";
  readonly code: string;
  readonly causes: unknown[];

  constructor(message: string, code = "", causes: unknown[] = []) {
    super(message, causes.length === 0 ? undefined : { cause: causes[0] });
    this.code = code;
    this.causes = causes;
  }
}

export const errAlreadyRunning = new PortError(
  "a job of this kind is already running for this scope", "ErrAlreadyRunning",
);

// QueueBSDiff runs the bundle patch jobs. Each one holds two bundles and the
// patch in memory, so the queue stays narrow.
export const queueBSDiff = "bsdiff";

// QueueSourcemapIndex runs the source map index jobs. Each one decodes a
// whole map in memory, so one at a time.
export const queueSourcemapIndex = "sourcemap-index";

export class Client {
  private readonly pool: Pool;
  private readonly workersRegistry: Workers;
  private periodic: (PeriodicJob | null)[] | null = null;
  private riverClient: RiverClient | null = null;
  private readonly dependencies: Dependencies;

  private constructor(pool: Pool, workers: Workers, dependencies: Dependencies) {
    this.pool = pool;
    this.workersRegistry = workers;
    this.dependencies = dependencies;
  }

  static newClient(engine: { db: unknown }, dependencies: Dependencies): Client {
    const pool = engine.db;
    if (!dependencies.isPool(pool)) {
      throw new PortError(`the jobs client needs the pgx pool, got ${pool === null ? "<nil>" : dependencies.typeOf(pool)}`);
    }
    return new Client(pool, dependencies.river.newWorkers(), dependencies);
  }

  // Workers is the registry to add workers to, before Start.
  workers(): Workers {
    return this.workersRegistry;
  }

  // AddPeriodic schedules a job, before Start. River inserts it from one
  // replica only, the elected leader.
  addPeriodic(job: PeriodicJob | null): void {
    this.periodic = [...(this.periodic ?? []), job];
  }

  async start(ctx: Context): Promise<void> {
    const { river, acquireAdvisoryLock, log } = this.dependencies;
    const driver = river.newDriver(this.pool);
    let migrator: Migrator;
    try {
      migrator = river.newMigrator(driver, null);
    } catch (err) {
      throw wrapError("failed to prepare the river migrator", err);
    }

    const release = await acquireAdvisoryLock(ctx, this.pool.config().connConfig, 823672944n, "river migration");
    try {
      try {
        await migrator.migrate(ctx, "up", null);
      } catch (err) {
        throw wrapError("failed to migrate the river schema", err);
      }
    } finally {
      await release();
    }

    let riverClient: RiverClient;
    try {
      riverClient = river.newClient(driver, {
        queues: {
          default: { maxWorkers: 10 },
          [queueBSDiff]: { maxWorkers: 2 },
          [queueSourcemapIndex]: { maxWorkers: 1 },
        },
        workers: this.workersRegistry,
        periodicJobs: this.periodic,
      });
    } catch (err) {
      throw wrapError("failed to build the river client", err);
    }
    try {
      await riverClient.start(ctx);
    } catch (err) {
      throw wrapError("failed to start the river client", err);
    }
    this.riverClient = riverClient;
    log("🛠️  [JOBS] River job client started");
  }

  async stop(this: Client | null): Promise<void> {
    if (this === null || this.riverClient === null) {
      return;
    }
    const [ctx, cancel] = this.dependencies.withTimeout(
      { signal: new AbortController().signal }, 30_000_000_000n,
    );
    try {
      await this.riverClient.stop(ctx);
    } catch (err) {
      this.dependencies.log(`[jobs] river client did not stop cleanly: ${errorMessage(err)}`);
    } finally {
      cancel();
    }
  }

  // Enqueue inserts args as a job; ErrAlreadyRunning when a unique constraint
  // skipped the insert.
  async enqueue(this: Client | null, ctx: Context, args: JobArgs): Promise<string> {
    if (this === null || this.riverClient === null) {
      throw errNotSupportedInStatelessMode;
    }
    let inserted: InsertResult;
    try {
      inserted = await this.riverClient.insert(ctx, args, null);
    } catch (err) {
      throw wrapError("failed to enqueue the job", err);
    }
    if (inserted.uniqueSkippedAsDuplicate) {
      throw errAlreadyRunning;
    }
    return inserted.job.id.toString(10);
  }

  async get(this: Client | null, ctx: Context, jobId: string): Promise<JobRow | null> {
    if (this === null || this.riverClient === null) {
      return null;
    }
    const id = parseInt64(jobId);
    if (id === null) {
      return null;
    }
    try {
      return await this.riverClient.jobGet(ctx, id);
    } catch (err) {
      if (errorsIs(err, this.dependencies.river.errNotFound)) {
        return null;
      }
      throw wrapError("failed to read the job", err);
    }
  }

  // LatestByArg returns the newest job of the kind whose args carry the value
  // at the key, or nil.
  async latestByArg(this: Client | null, ctx: Context, kind: string, argKey: string, argValue: string): Promise<JobRow | null> {
    if (this === null || this.riverClient === null) {
      return null;
    }
    const params: JobListParams = {
      kinds: [kind],
      where: "args->>@key = @value",
      namedArgs: { key: argKey, value: argValue },
      orderBy: "id",
      sortOrder: "desc",
      first: 1,
    };
    let listed: { jobs: readonly JobRow[] };
    try {
      listed = await this.riverClient.jobList(ctx, params);
    } catch (err) {
      throw wrapError("failed to list the scope's jobs", err);
    }
    if (listed.jobs.length === 0) {
      return null;
    }
    return listed.jobs[0];
  }

  // Cancel stops a job: immediately when it still waits, at its next context
  // check when it runs. False means the job is unknown.
  async cancel(this: Client | null, ctx: Context, jobId: string): Promise<boolean> {
    if (this === null || this.riverClient === null) {
      return false;
    }
    const id = parseInt64(jobId);
    if (id === null) {
      return false;
    }
    try {
      await this.riverClient.jobCancel(ctx, id);
    } catch (err) {
      if (errorsIs(err, this.dependencies.river.errNotFound)) {
        return false;
      }
      throw wrapError("failed to cancel the job", err);
    }
    return true;
  }
}

export const newClient = Client.newClient;

export interface Context {
  signal: AbortSignal;
  values?: ReadonlyMap<unknown, unknown>;
  deadline?: bigint;
}

export interface Pool {
  config(): { connConfig: unknown };
}

export interface JobArgs {
  kind(): string;
}

export interface JobRow {
  id: bigint;
}

type Workers = object;
type PeriodicJob = object;

interface Migrator {
  migrate(ctx: Context, direction: "up", opts: null): Promise<unknown>;
}

interface InsertResult {
  uniqueSkippedAsDuplicate: boolean;
  job: JobRow;
}

interface JobListParams {
  kinds: readonly string[];
  where: "args->>@key = @value";
  namedArgs: { key: string; value: string };
  orderBy: "id";
  sortOrder: "desc";
  first: 1;
}

interface RiverClient {
  start(ctx: Context): Promise<void>;
  stop(ctx: Context): Promise<void>;
  insert(ctx: Context, args: JobArgs, opts: null): Promise<InsertResult>;
  jobGet(ctx: Context, id: bigint): Promise<JobRow>;
  jobList(ctx: Context, params: JobListParams): Promise<{ jobs: readonly JobRow[] }>;
  jobCancel(ctx: Context, id: bigint): Promise<unknown>;
}

// TODO(port): wire the River driver, migrator, workers, and client adapter (PORTING D-10 / G-07)
interface RiverEngine {
  errNotFound: Error;
  newDriver(pool: Pool): unknown;
  newMigrator(driver: unknown, opts: null): Migrator;
  newWorkers(): Workers;
  newClient(driver: unknown, config: {
    queues: Readonly<Record<string, { maxWorkers: number }>>;
    workers: Workers;
    periodicJobs: readonly (PeriodicJob | null)[] | null;
  }): RiverClient;
}

export interface Dependencies {
  river: RiverEngine;
  // TODO(port): supply the pgx pool type assertion and Go %T for driver values (PORTING D-4 / G-06)
  isPool(value: unknown): value is Pool;
  typeOf(value: unknown): string;
  // TODO(port): wire the startup session advisory lock (G-05)
  acquireAdvisoryLock(ctx: Context, connConfig: unknown, lockId: bigint, name: string): Promise<() => void | Promise<void>>;
  withTimeout(parent: Context, timeoutNanos: bigint): [Context, () => void];
  log(message: string): void;
}

// TODO(port): import the repository sentinel from its mirrored module (PORTING D-1 / G-07)
export const errNotSupportedInStatelessMode = new PortError(
  "operation not supported in stateless mode", "ErrNotSupportedInStatelessMode",
);

function wrapError(prefix: string, cause: unknown): PortError {
  return new PortError(`${prefix}: ${errorMessage(cause)}`, "", [cause]);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorsIs(err: unknown, target: Error): boolean {
  if (err === target) {
    return true;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  if ("causes" in err && Array.isArray(err.causes)) {
    return err.causes.some((cause: unknown) => errorsIs(cause, target));
  }
  return errorsIs(err.cause, target);
}

function parseInt64(jobId: string): bigint | null {
  const match = /^[+-]?([0-9]+)$/.exec(jobId);
  if (match === null || match[0] !== jobId) {
    return null;
  }
  const digits = match[1].replace(/^0+/, "");
  if (digits.length > 19) {
    return null;
  }
  const id = BigInt(digits || "0") * (jobId.startsWith("-") ? -1n : 1n);
  return BigInt.asIntN(64, id) === id ? id : null;
}
