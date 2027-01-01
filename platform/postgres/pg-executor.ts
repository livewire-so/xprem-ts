import pg from "pg";
import {
  contextError,
  type Config,
  type PostgresDriverFactory,
  type PostgresPoolHandle,
} from "../../internal/database/database.ts";
import {
  DbError,
  parsePgTimestamptz,
  type Executor,
  type IsolationLevel,
  type QueryResult,
} from "../../internal/database/postgres/pgdb/runtime.ts";
import { PortError } from "../../internal/types/errors.ts";

// Latin-1 byte view inverse for the legacy bytea fallback below:
// byte b is the character U+00b (same construction as gostd/regexp).
const LATIN1_BYTE = new Map(
  Array.from({ length: 256 }, (_, b) => [String.fromCharCode(b), b]),
);

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export type PgQueryConfig = {
  text: string;
  values?: unknown[];
  rowMode: "array";
  name?: string;
};

type PgResult = { rows: unknown[][]; rowCount: number | null };

export interface PgClientLike {
  query(config: PgQueryConfig): Promise<PgResult>;
  release(err?: Error): void;
  processID?: number;
}

type PoolFactory = (config: Record<string, unknown>) => PgPoolLike;

export interface PgExecutorOptions {
  connectionString: string;
  max?: number;
  min?: number;
  idleTimeoutMillis?: number;
  maxLifetimeSeconds?: number;
  preparedStatements?: boolean;
  applicationName?: string;
  // ephemeralClients gives every checkout its own pool and client and
  // ends both on release: no client is ever reused by a later
  // checkout. Required where a socket belongs to the invocation that
  // created it (Workers): a pooled client opened while composing the
  // app hangs when a later request queries it, because the runtime
  // will not perform that socket's I/O on behalf of another request.
  // The server-side pooler (Hyperdrive) owns reuse there, so nothing
  // is lost. Timer-based pool recycling is also dropped in this mode
  // (see poolConfig): a client that lives for one checkout needs no
  // lifetime or idle timer, and pg-pool's lifetime timer calls
  // .unref() on the setTimeout handle, which is a number -- not a
  // Timeout -- under workerd, so the connect callback threw and the
  // checkout never settled.
  ephemeralClients?: boolean;
  poolFactory?: PoolFactory;
  cancelPoolFactory?: PoolFactory;
  // Observes idle-client failures (see guardPoolErrors). The pool has
  // already discarded the client when this fires; it is a reporting
  // hook, not a recovery decision.
  onIdleClientError?: (err: Error) => void;
}

// The generated codecs consume one-dimensional arrays. Keep quoted
// "NULL" and escaped text distinct from an unquoted null element.
export function parsePgTextArray(value: string): (string | null)[] {
  const malformed = () => new PortError("malformed Postgres array literal");
  if (!value.startsWith("{") || !value.endsWith("}")) throw malformed();
  if (value === "{}") return [];

  const elements: (string | null)[] = [];
  const end = value.length - 1;
  let i = 1;
  while (i < end) {
    const quoted = value[i] === '"';
    if (quoted) i++;
    let element = "";
    let escaped = false;
    while (i < end) {
      const ch = value[i];
      if (ch === "\\") {
        escaped = true;
        if (++i === end) throw malformed();
      } else if (quoted) {
        if (ch === '"') break;
      } else {
        if (ch === ",") break;
        if (ch === '"' || ch === "{" || ch === "}") throw malformed();
      }
      element += value[i++];
    }
    if (quoted) {
      if (value[i++] !== '"') throw malformed();
    } else if (element.length === 0) {
      throw malformed();
    }
    elements.push(!quoted && !escaped && element === "NULL" ? null : element);
    if (i === end) break;
    if (value[i++] !== "," || i === end) throw malformed();
  }
  return elements;
}

function bytea(value: string): Uint8Array {
  if (!value.startsWith("\\x")) {
    // Legacy fallback treats each Latin-1 code unit as one byte.
    return Uint8Array.from(
      value,
      (ch) => LATIN1_BYTE.get(ch) ?? ((ch.codePointAt(0) as number) & 0xff),
    );
  }
  const hex = value.slice(2);
  if (hex.length % 2 !== 0 || /[^a-fA-F0-9]/.test(hex)) {
    throw new PortError("malformed Postgres bytea hex");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
  return bytes;
}

type TextParser = (value: string) => unknown;
const raw = (value: string) => value;
const textTypes = new Set([20, 1700, 1184, 1114, 1082, 1186, 2950]);
const arrayTypes = new Set([1185, 1115, 1182, 1187, 1231, 1016, 2951, 1009, 1041]);

export function pgTypeParsers(): {
  getTypeParser: (oid: number, format?: string) => TextParser;
} {
  return {
    getTypeParser(oid, format) {
      if (format !== "binary") {
        if (textTypes.has(oid)) return raw;
        if (arrayTypes.has(oid)) return parsePgTextArray;
        if (oid === 17) return bytea;
        if (oid === 1001) {
          return (text) => parsePgTextArray(text).map((v) => v === null ? null : bytea(v));
        }
        if (oid === 114 || oid === 3802) return JSON.parse;
      }
      return pg.types.getTypeParser(oid, format === "binary" ? "binary" : "text") as TextParser;
    },
  };
}

function copyValue(value: unknown): unknown {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  return Array.isArray(value) ? value.map(copyValue) : value;
}

function queryResult(result: PgResult | PgResult[]): QueryResult {
  // pg returns one result per command for simple-protocol batches.
  // Expose the final command's result through the single-result seam.
  const last = Array.isArray(result) ? result[result.length - 1] : result;
  const rows = last.rows.map((row) => row.map(copyValue));
  return { rows, rowCount: last.rowCount ?? rows.length };
}

function dbError(err: unknown): DbError {
  if (err instanceof DbError) return err;
  if (!(err instanceof Error)) {
    const message = typeof err === "object" && err !== null && "message" in err
      ? err.message : err;
    return new DbError(String(message));
  }
  const fields = err as Error & Record<string, unknown>;
  const field = (key: string) => typeof fields[key] === "string" ? fields[key] : null;
  const code = field("code");
  return new DbError(err.message, {
    sqlState: code !== null && /^[0-9A-Z]{5}$/.test(code) ? code : null,
    constraint: field("constraint"),
    table: field("table"),
    column: field("column"),
    detail: field("detail"),
  });
}

function statementName(text: string): string {
  // D-4 hashes the executed SQL. Use synchronous FNV-1a 64 and append
  // byte length to disambiguate collisions across different lengths.
  // pg rejects reuse of a name with different SQL on the same client.
  const bytes = new TextEncoder().encode(text);
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return "xprem_" + hash.toString(16).padStart(16, "0") + "_" + bytes.length.toString(16);
}

function poolConfig(options: PgExecutorOptions): Record<string, unknown> {
  const ephemeral = options.ephemeralClients === true;
  const config = {
    connectionString: options.connectionString,
    max: ephemeral ? 1 : options.max,
    min: ephemeral ? 0 : options.min,
    // Ephemeral clients are ended on release, so idle/lifetime
    // recycling has nothing to recycle; passing the timers through
    // would also re-arm pg-pool's .unref() lifetime timer, which
    // throws under workerd (see ephemeralClients). A configured
    // DB_MAX_CONN_LIFETIME is therefore satisfied by construction:
    // no connection outlives its checkout.
    idleTimeoutMillis: ephemeral ? undefined : options.idleTimeoutMillis,
    maxLifetimeSeconds: ephemeral ? undefined : options.maxLifetimeSeconds,
    application_name: options.applicationName ?? "xprem",
    options: "-c DateStyle=ISO -c IntervalStyle=postgres",
    types: pgTypeParsers(),
  };
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
}

const makePool: PoolFactory = (config) => new pg.Pool(config as never) as unknown as PgPoolLike;

// pg-pool re-emits an idle client's error as the pool's 'error'
// event; with no listener, EventEmitter throws and the whole process
// dies because one idle connection was terminated underneath it
// (server restart, pooler recycle, DROP DATABASE ... WITH (FORCE)
// racing pool.end(), whose promise resolves before the client
// sockets finish closing). The pool has already removed the client
// when the event fires and the next checkout opens a fresh
// connection, so the correct handling is to observe and continue --
// the same contract a Go connection pool gives its callers.
function guardPoolErrors(pool: PgPoolLike, options: PgExecutorOptions): PgPoolLike {
  pool.on("error", (err) => options.onIdleClientError?.(err));
  return pool;
}

type QueryState = { done: boolean; sent: boolean };

async function queryStart(client: PgClientLike, pid: number): Promise<string | null> {
  const { rows } = await client.query({
    text: "SELECT pid, query_start, state FROM pg_stat_activity WHERE pid = $1",
    values: [pid],
    rowMode: "array",
  });
  const row = rows[0];
  return rows.length === 1 && row[0] === pid && typeof row[1] === "string" && row[2] === "active"
    ? row[1]
    : null;
}

// Cancellation is lazy: the one-shot cancel connection (outside the pool
// cap, D-4) opens only when the signal actually aborts, so the common
// signalled query costs no extra connection. Identity is verified at
// abort time: the backend must still be active on a query that started
// no earlier than dispatch (5s clock-skew allowance), and a re-read must
// show the identical query_start before pg_cancel_backend is issued, so
// a pid reassigned after our query finished is never cancelled. Stage 6
// must prove the pid identifies the real backend through each pooler; an
// unverifiable identity degrades to connection teardown (caller side).
async function cancelQuery(
  options: PgExecutorOptions,
  pid: number | undefined,
  dispatched: number,
  state: QueryState,
): Promise<boolean> {
  if (!pid || !Number.isInteger(pid) || pid < 0) return false;
  const pool = guardPoolErrors(
    (options.cancelPoolFactory ?? makePool)({
      ...poolConfig(options), max: 1, min: 0,
    }),
    options,
  );
  try {
    const client = await pool.connect();
    try {
      if (state.done) return false;
      const start = await queryStart(client, pid);
      if (start === null || parsePgTimestamptz(start) < BigInt(dispatched - 5000) * 1_000_000n) {
        return false;
      }
      if (state.done) return false;
      const current = await queryStart(client, pid);
      if (state.done || current !== start) return false;
      state.sent = true;
      const { rows } = await client.query({
        text: "SELECT pg_cancel_backend($1)",
        values: [pid],
        rowMode: "array",
      });
      return rows[0]?.[0] === true;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

class Connection {
  private readonly client: PgClientLike;
  private readonly options: PgExecutorOptions;
  // dispose ends the checkout's own pool in ephemeral mode; null when
  // the client returns to a shared pool for reuse.
  private readonly dispose: (() => Promise<void>) | null;
  broken?: Error;
  abandoned = false;

  constructor(
    client: PgClientLike,
    options: PgExecutorOptions,
    dispose: (() => Promise<void>) | null = null,
  ) {
    this.client = client;
    this.options = options;
    this.dispose = dispose;
  }

  async release(): Promise<void> {
    if (this.broken) this.client.release(this.broken);
    else this.client.release();
    // Awaited by query/transaction so the socket's close is observed
    // inside the invocation that opened it instead of racing the
    // runtime's freeze after the response. An end failure after a
    // completed query must not fail that query: the client is
    // already discarded either way, so it is reported like an idle
    // client error and absorbed.
    if (this.dispose !== null) {
      await this.dispose().catch((err: unknown) => {
        this.options.onIdleClientError?.(dbError(err));
      });
    }
  }

  async run(text: string, params: unknown[] = [], signal?: AbortSignal): Promise<QueryResult> {
    if (signal?.aborted) throw contextError(signal);
    const config: PgQueryConfig = { text, rowMode: "array" };
    if (params.length > 0) {
      config.values = params;
      if (this.options.preparedStatements === true) config.name = statementName(text);
    }
    try {
      const dispatched = Date.now();
      const pending = this.client.query(config);
      return queryResult(signal ? await this.cancellable(pending, dispatched, signal) : await pending);
    } catch (err) {
      if (signal?.aborted && err === contextError(signal)) throw err;
      const mapped = dbError(err);
      if (mapped.sqlState === null) this.broken = mapped;
      throw mapped;
    }
  }

  private async cancellable(
    pending: Promise<PgResult>,
    dispatched: number,
    signal: AbortSignal,
  ): Promise<PgResult> {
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
    // Lazy: no cancel connection exists until the signal aborts.
    const monitor = stopped.then(() =>
      signal.aborted && !state.done
        ? cancelQuery(this.options, this.client.processID, dispatched, state)
        : false,
    ).catch(() => false);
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

export class PgPoolExecutor implements PostgresPoolHandle {
  // Null in ephemeral mode: there is no shared pool to reuse, each
  // checkout builds its own (see ephemeralClients).
  private readonly pool: PgPoolLike | null;
  private readonly options: PgExecutorOptions;
  // Disposals of ephemeral pools with a checkout in flight, so
  // close() can end them instead of leaving their sockets to the
  // runtime. Each disposal is memoized: release, a late checkout
  // and close() may all reach for the same pool, and pg-pool
  // rejects a second end().
  private readonly activeDisposals = new Set<() => Promise<void>>();
  private closing?: Promise<void>;

  constructor(options: PgExecutorOptions) {
    this.options = options;
    this.pool = options.ephemeralClients === true
      ? null
      : guardPoolErrors(
        (options.poolFactory ?? makePool)(poolConfig(options)),
        options,
      );
  }

  private async checkout(signal?: AbortSignal): Promise<Connection> {
    const ephemeral = this.pool === null;
    const pool = this.pool ?? guardPoolErrors(
      (this.options.poolFactory ?? makePool)(poolConfig(this.options)),
      this.options,
    );
    let disposal: Promise<void> | null = null;
    const disposePool = (): Promise<void> => disposal ??= (async () => {
      this.activeDisposals.delete(disposePool);
      await pool.end();
    })();
    const dispose = ephemeral ? disposePool : null;
    if (dispose !== null) this.activeDisposals.add(dispose);
    try {
      const client = await interruptible(
        signal,
        () => pool.connect(),
        (late) => {
          // Aborted while connecting: the late client belongs to a
          // checkout nobody owns now, so return/destroy it and end
          // its ephemeral pool without an observer to await it.
          late.release();
          if (dispose !== null) {
            void dispose().catch((err: unknown) => {
              this.options.onIdleClientError?.(dbError(err));
            });
          }
        },
      );
      return new Connection(client, this.options, dispose);
    } catch (err) {
      if (dispose !== null) {
        if (signal?.aborted && err === contextError(signal)) {
          // Aborted while connecting: ending the pool waits for the
          // in-flight connect, which is exactly what the abort must
          // not wait for. The late-client handler above releases
          // the client into the ending pool when it arrives.
          void dispose().catch((disposeErr: unknown) => {
            this.options.onIdleClientError?.(dbError(disposeErr));
          });
        } else {
          // A failed connect must not leak the ephemeral pool: no
          // client will ever be released from it.
          await dispose().catch(() => undefined);
        }
      }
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
    return this.closing ??= (async () => {
      await Promise.all([
        ...(this.pool === null ? [] : [this.pool.end()]),
        ...[...this.activeDisposals].map((dispose) => dispose()),
      ]);
    })().catch((err: unknown) => { throw dbError(err); });
  }
}

export function createPgDriverFactory(
  defaults: Omit<PgExecutorOptions, "connectionString"> = {},
): PostgresDriverFactory {
  return {
    parseConfig(connectionString) {
      if (!connectionString.trim()) throw new PortError("Postgres connection string is empty");
      if (!/^postgres(?:ql)?:/i.test(connectionString) || !URL.canParse(connectionString)) {
        throw new PortError("expected a valid postgres: or postgresql: connection string");
      }
      return { connectionString };
    },
    async createPool(ctx, parsed, config: Config) {
      if (ctx.aborted) throw contextError(ctx);
      if (typeof parsed !== "object" || parsed === null ||
          !("connectionString" in parsed) || typeof parsed.connectionString !== "string") {
        throw new PortError("invalid parsed Postgres configuration");
      }
      const lifetime = config.maxConnLifetime / 1_000_000_000n;
      const idle = config.maxConnIdleTime / 1_000_000n;
      return new PgPoolExecutor({
        ...defaults,
        connectionString: parsed.connectionString,
        max: config.maxConns > 0 ? config.maxConns : defaults.max,
        min: config.minConns > 0 ? config.minConns : defaults.min,
        maxLifetimeSeconds: lifetime > 0n ? Number(lifetime) : defaults.maxLifetimeSeconds,
        idleTimeoutMillis: idle > 0n ? Number(idle) : defaults.idleTimeoutMillis,
      });
    },
  };
}
