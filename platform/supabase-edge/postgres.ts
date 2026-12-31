import {
  contextError,
  initPostgresDriver,
  type Config,
  type PostgresDriverFactory,
  type PostgresPoolHandle,
} from "../../internal/database/database.ts";
import {
  DbError,
  formatPgTimestamptz,
  parsePgTimestamptz,
  type Executor,
  type IsolationLevel,
  type QueryResult,
} from "../../internal/database/postgres/pgdb/runtime.ts";
import { PortError } from "../../internal/types/errors.ts";

export interface DenoPoolLike {
  connect(): Promise<DenoClientLike>;
  end(): Promise<void>;
}

type QueryConfig = { text: string; args?: unknown[] };
type DenoResult = { rows: unknown[][]; rowCount?: number };

export interface DenoClientLike {
  queryArray(config: QueryConfig): Promise<DenoResult>;
  release(): void;
  end?(): Promise<void>;
}

type PoolFactory = (connectionString: string, size: number) => Promise<DenoPoolLike> | DenoPoolLike;

export interface SupabaseEdgeExecutorOptions {
  connectionString: string;
  poolFactory?: PoolFactory;
  cancelPoolFactory?: PoolFactory;
}

// Supavisor multiplexes connections. Keep one lazy client per instance
// regardless of Config.maxConns, with a separate size-one pool for cancel.
// Session SETs can leak across tenants in transaction mode. Stage 6 must
// verify DateStyle=ISO and IntervalStyle=postgres on this path and fail
// closed at deployment if those settings cannot be guaranteed.
const makePool: PoolFactory = async (connectionString) => {
  const { Pool } = await import("jsr:@db/postgres@0.19.5");
  return new Pool(connectionString, 1, true);
};

function rowValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) {
    // D-13 RELEASE GATE: deno-postgres Date decoding truncates to milliseconds.
    // Formatting cannot recover microseconds. Stage 6 must verify a raw-text
    // decoder path or record a freeze amendment with the measured loss.
    return formatPgTimestamptz(BigInt(value.getTime()) * 1_000_000n);
  }
  if (value instanceof Uint8Array) return new Uint8Array(value);
  return Array.isArray(value) ? value.map(rowValue) : value;
}

function paramValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  return Array.isArray(value) ? value.map(paramValue) : value;
}

function dbError(err: unknown): DbError {
  if (err instanceof DbError) return err;
  if (typeof err !== "object" || err === null) return new DbError(String(err));
  // PostgresError wraps server diagnostics in fields. Some clients expose
  // them directly on the error.
  const outer = err as Record<string, unknown>;
  const fields = typeof outer.fields === "object" && outer.fields !== null
    ? outer.fields as Record<string, unknown> : outer;
  function field(key: string): string | null {
    const value = fields[key] ?? outer[key];
    return typeof value === "string" ? value : null;
  }
  const code = field("code");
  return new DbError(field("message") ?? String(err), {
    sqlState: code !== null && /^[0-9A-Z]{5}$/.test(code) ? code : null,
    constraint: field("constraint"),
    table: field("table"),
    column: field("column"),
    detail: field("detail"),
  });
}

type QueryState = { done: boolean; sent: boolean };

async function queryStart(client: DenoClientLike, pid: number, asText = false): Promise<unknown> {
  const { rows } = await client.queryArray({
    text: asText
      ? "SELECT pid, query_start::text FROM pg_stat_activity WHERE pid = $1"
      : "SELECT pid, query_start FROM pg_stat_activity WHERE pid = $1",
    args: [pid],
  });
  return rows.length === 1 && rows[0][0] === pid ? rows[0][1] : null;
}

// Stage 6 must prove a PID from the transaction pooler still identifies
// this backend, and query_start retains enough precision to distinguish
// consecutive statements. Unverifiable identity requires teardown.
async function monitorQuery(
  options: SupabaseEdgeExecutorOptions,
  pool: DenoPoolLike,
  pid: number | undefined,
  dispatched: number,
  state: QueryState,
  stopped: Promise<void>,
): Promise<boolean> {
  if (pid === undefined) return false;
  const factory = options.cancelPoolFactory ?? options.poolFactory ?? makePool;
  const observer = await factory(options.connectionString, 1);
  if (observer === pool) return false; // Never queue behind our own checkout.
  try {
    if (state.done) return false;
    const client = await observer.connect();
    try {
      if (state.done) return false;
      // Capture identity at dispatch. A decoded Date can collapse distinct
      // starts in the same millisecond. Reacquire the full text in that
      // case and require exact text on the subsequent abort check.
      const sample = await queryStart(client, pid);
      if (state.done) return false;
      const asText = sample instanceof Date;
      const start = asText ? await queryStart(client, pid, true) : sample;
      if (typeof start !== "string") return false;
      const nanos = parsePgTimestamptz(start);
      if (nanos < BigInt(dispatched - 5000) * 1_000_000n) return false;
      if (asText && nanos / 1_000_000n !== BigInt(sample.getTime())) return false;
      await stopped;
      if (state.done) return false;
      const current = await queryStart(client, pid, asText);
      if (state.done || current !== start) return false;
      state.sent = true;
      const { rows } = await client.queryArray({
        text: "SELECT pg_cancel_backend($1)",
        args: [pid],
      });
      return rows[0]?.[0] === true;
    } finally {
      client.release();
    }
  } finally {
    await observer.end();
  }
}

class Connection {
  private readonly client: DenoClientLike;
  private readonly pool: DenoPoolLike;
  private readonly options: SupabaseEdgeExecutorOptions;
  private pid?: number | null;
  broken?: Error;
  abandoned = false;

  constructor(client: DenoClientLike, pool: DenoPoolLike, options: SupabaseEdgeExecutorOptions) {
    this.client = client;
    this.pool = pool;
    this.options = options;
  }

  async release(): Promise<void> {
    if (this.broken && this.client.end) {
      // Preserve the original failure even if the transport is already down.
      await this.client.end().catch(() => undefined);
      return;
    }
    // Clients without end() expose only release(), even on a broken checkout.
    this.client.release();
  }

  async run(text: string, params: unknown[] = [], signal?: AbortSignal): Promise<QueryResult> {
    if (signal?.aborted) throw contextError(signal);
    try {
      // Cache only for this checkout. A reused PoolClient can land on
      // another backend. Abort during PID discovery itself forces teardown.
      if (signal && this.pid === undefined) {
        const result = await this.execute({ text: "SELECT pg_backend_pid()" }, signal);
        const pid = result.rows[0]?.[0];
        this.pid = typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
        if (signal.aborted) throw contextError(signal);
      }
      const config: QueryConfig = { text };
      if (params.length > 0) config.args = params.map(paramValue);
      const result = await this.execute(config, signal);
      const rows = result.rows.map((row) => row.map(rowValue));
      return { rows, rowCount: result.rowCount ?? rows.length };
    } catch (err) {
      if (signal?.aborted && err === contextError(signal)) throw err;
      const mapped = dbError(err);
      if (mapped.sqlState === null) this.broken = mapped;
      throw mapped;
    }
  }

  private async execute(config: QueryConfig, signal?: AbortSignal): Promise<DenoResult> {
    const dispatched = Date.now();
    const pending = this.client.queryArray(config);
    if (!signal) return pending;
    const state: QueryState = { done: false, sent: false };
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    // Always observe the driver promise, even if teardown wins the race.
    function finished() {
      state.done = true;
      stop();
    }
    const result = pending.then(
      (value) => {
        finished();
        return { ok: true as const, value };
      },
      (err: unknown) => {
        finished();
        return { ok: false as const, error: dbError(err) };
      },
    );
    const monitor = monitorQuery(this.options, this.pool, this.pid ?? undefined, dispatched, state, stopped)
      .catch(() => false);
    try {
      await stopped;
      // A completed query can return immediately unless a cancel is in flight.
      // Keep the checkout pinned until that request has a known outcome.
      if (!state.done) await Promise.race([result, monitor]);
      const canceled = state.sent && await monitor;
      if (!state.done && !canceled) {
        this.abandoned = true;
        this.broken = contextError(signal);
        throw this.broken;
      }
      const outcome = await result;
      if (outcome.ok) return outcome.value;
      if (canceled && outcome.error.sqlState === "57014") throw contextError(signal);
      throw outcome.error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}

type TxOptions = NonNullable<Parameters<Executor["transaction"]>[1]>;
type TxBody<T> = (tx: Executor) => Promise<T>;
const isolationSQL: Record<IsolationLevel, string> = {
  readCommitted: "READ COMMITTED",
  repeatableRead: "REPEATABLE READ",
  serializable: "SERIALIZABLE",
};

function beginSQL(options: TxOptions): string {
  let sql = "BEGIN";
  if (options.isolation !== undefined) sql += " ISOLATION LEVEL " + isolationSQL[options.isolation];
  if (options.readOnly) sql += " READ ONLY";
  return sql;
}

// Neither pool checkout nor application code can be forcibly stopped.
// Keep observing late settlement, returning a late checkout to its pool.
async function interruptible<T>(
  signal: AbortSignal | undefined,
  start: () => Promise<T>,
  onLateValue?: (value: T) => void,
): Promise<T> {
  if (!signal) return start();
  if (signal.aborted) throw contextError(signal);
  let abort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(contextError(signal));
      signal.addEventListener("abort", abort, { once: true });
      start().then((value) => {
        if (signal.aborted) onLateValue?.(value);
        else resolve(value);
      }).catch(reject);
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function withSignals<T>(
  parent: AbortSignal | undefined,
  local: AbortSignal | undefined,
  fn: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!parent || !local || parent === local) return fn(parent ?? local);
  if (parent.aborted) throw contextError(parent);
  if (local.aborted) throw contextError(local);
  const controller = new AbortController();
  const outer = () => controller.abort(parent.reason);
  const inner = () => controller.abort(local.reason);
  parent.addEventListener("abort", outer);
  local.addEventListener("abort", inner);
  try {
    return await fn(controller.signal);
  } finally {
    parent.removeEventListener("abort", outer);
    local.removeEventListener("abort", inner);
  }
}

// Each scope owns a FIFO queue. A nested scope occupies one slot on its
// parent's queue until RELEASE, so siblings cannot interleave savepoints.
class Transaction implements Executor {
  private readonly connection: Connection;
  private readonly depth: number;
  private readonly signal?: AbortSignal;
  private tail = Promise.resolve();
  private closed = false;

  constructor(connection: Connection, depth: number, signal?: AbortSignal) {
    this.connection = connection;
    this.depth = depth;
    this.signal = signal;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new PortError("transaction is closed"));
    const result = this.tail.then(() => {
      if (this.connection.broken) throw this.connection.broken;
      return fn();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  query(text: string, params: unknown[], signal?: AbortSignal): Promise<QueryResult> {
    return this.enqueue(() =>
      withSignals(this.signal, signal, (ctx) => this.connection.run(text, params, ctx)));
  }

  async transaction<T>(fn: TxBody<T>, options: TxOptions = {}): Promise<T> {
    if (options.isolation !== undefined || options.readOnly !== undefined) {
      throw new PortError("nested transactions cannot set isolation or readOnly");
    }
    return this.enqueue(() => withSignals(this.signal, options.signal, (signal) =>
      runTransaction(this.connection, this.depth + 1, fn, { signal })));
  }

  async body<T>(fn: TxBody<T>): Promise<T> {
    try {
      return await interruptible(this.signal, () => fn(this));
    } finally {
      this.closed = true;
      await this.tail;
    }
  }
}

async function runTransaction<T>(
  connection: Connection,
  depth: number,
  fn: TxBody<T>,
  options: TxOptions,
): Promise<T> {
  const savepoint = "xprem_sp_" + depth;
  const begin = depth === 0 ? beginSQL(options) : "SAVEPOINT " + savepoint;
  const commit = depth === 0 ? "COMMIT" : "RELEASE SAVEPOINT " + savepoint;
  const rollback = depth === 0 ? "ROLLBACK" : "ROLLBACK TO SAVEPOINT " + savepoint;
  await connection.run(begin, [], options.signal);
  try {
    const tx = new Transaction(connection, depth, options.signal);
    const value = await tx.body(fn);
    if (connection.broken) throw connection.broken;
    // Once the callback has resolved, wait for the actual commit outcome.
    await connection.run(commit);
    return value;
  } catch (err) {
    // A failed identity check leaves a query in flight. Destruction of
    // that connection is the only safe rollback in this case.
    if (!connection.abandoned) {
      try {
        await connection.run(rollback);
        if (depth > 0) await connection.run(commit);
      } catch (cleanup) {
        // Preserve the original failure, discard the uncertain session.
        connection.broken = dbError(cleanup);
      }
    }
    throw err;
  }
}

export class SupabaseEdgePoolExecutor implements PostgresPoolHandle {
  private readonly options: SupabaseEdgeExecutorOptions;
  private pool?: Promise<DenoPoolLike>;
  private closing?: Promise<void>;

  constructor(options: SupabaseEdgeExecutorOptions) {
    this.options = options;
  }

  // Let the driver factory report asynchronous pool construction failures
  // separately from the startup ping.
  static async create(options: SupabaseEdgeExecutorOptions): Promise<SupabaseEdgePoolExecutor> {
    const executor = new SupabaseEdgePoolExecutor(options);
    await executor.getPool();
    return executor;
  }

  private async getPool(): Promise<DenoPoolLike> {
    const { poolFactory = makePool, connectionString } = this.options;
    try {
      return await (this.pool ??= Promise.resolve(poolFactory(connectionString, 1)));
    } catch (err) {
      throw dbError(err);
    }
  }

  private async checkout(signal?: AbortSignal): Promise<Connection> {
    try {
      return await interruptible(signal, async () => {
        const pool = await this.getPool();
        if (signal?.aborted) throw contextError(signal);
        return new Connection(await pool.connect(), pool, this.options);
      }, (late) => late.release());
    } catch (err) {
      if (signal?.aborted && err === contextError(signal)) throw err;
      throw dbError(err);
    }
  }

  async query(text: string, params: unknown[], signal?: AbortSignal): Promise<QueryResult> {
    const connection = await this.checkout(signal);
    try {
      return await connection.run(text, params, signal);
    } finally {
      await connection.release();
    }
  }

  async transaction<T>(fn: TxBody<T>, options: TxOptions = {}): Promise<T> {
    const connection = await this.checkout(options.signal);
    try {
      return await runTransaction(connection, 0, fn, options);
    } finally {
      await connection.release();
    }
  }

  async ping(ctx: AbortSignal): Promise<void> {
    await this.query("SELECT 1", [], ctx);
  }

  close(): Promise<void> {
    return this.closing ??= this.getPool().then((pool) => pool.end())
      .catch((err: unknown) => { throw dbError(err); });
  }
}

type Defaults = Omit<SupabaseEdgeExecutorOptions, "connectionString">;

export function createSupabaseEdgePostgresDriverFactory(
  defaults: Defaults = {},
): PostgresDriverFactory {
  return {
    parseConfig(connectionString) {
      if (!connectionString.trim()) throw new PortError("Postgres connection string is empty");
      if (!/^postgres(?:ql)?:/i.test(connectionString) || !URL.canParse(connectionString)) {
        throw new PortError("expected a valid postgres: or postgresql: connection string");
      }
      return { connectionString };
    },
    async createPool(ctx, parsed, _config: Config) {
      if (ctx.aborted) throw contextError(ctx);
      if (typeof parsed !== "object" || parsed === null ||
          !("connectionString" in parsed) || typeof parsed.connectionString !== "string") {
        throw new PortError("invalid parsed Postgres configuration");
      }
      return SupabaseEdgePoolExecutor.create({ ...defaults, connectionString: parsed.connectionString });
    },
  };
}

export function initSupabaseEdgePostgresDriver(defaults: Defaults = {}): PostgresDriverFactory {
  const factory = createSupabaseEdgePostgresDriverFactory(defaults);
  initPostgresDriver(factory);
  return factory;
}
