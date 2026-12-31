// D-18 Redis transport. Protocol failures discard the socket and retry like
// EOF. Retries apply to writes too, so execution is at least once when a
// reply is lost. We omit CLIENT SETINFO and maintenance notifications.
// FIFO pool waiters, LIFO idle reuse, lazy idle eviction with no reaper.
// Pool size uses hardware concurrency (fallback 4) in place of GOMAXPROCS.
import { sha1HexOfString } from "../gostd/crypto_sha1.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { errorsAs, errorsIs, PortError } from "../types/errors.ts";
import type {
  RedisClient, RedisClientFactory, RedisFailoverOptions, RedisOptions, RedisTlsConfig,
} from "./redisCache.ts";

export interface RedisSocket {
  write(data: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array | null>;
  close(): void | Promise<void>;
}

export interface RedisConnectOptions {
  host: string;
  port: number;
  tls: RedisTlsConfig | null;
}

export type RedisConnect = (options: RedisConnectOptions, timeoutMs: number) => Promise<RedisSocket>;

export interface RedisWireDeps {
  clock?: Clock;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  poolSize?: number;
  dialTimeoutMs?: number;
  dialAttempts?: number;
  dialRetryDelayMs?: number;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
  poolTimeoutMs?: number;
  connMaxIdleMs?: number;
  maxRetries?: number;
  minRetryBackoffMs?: number;
  maxRetryBackoffMs?: number;
}

type Args = (string | number | bigint)[];

export function encodeRedisCommand(args: Args): Uint8Array {
  const chunks = [utf8Bytes(`*${args.length}\r\n`)];
  const end = new Uint8Array([13, 10]);
  for (const arg of args) {
    const bytes = utf8Bytes(String(arg));
    chunks.push(utf8Bytes(`$${bytes.length}\r\n`), bytes, end);
  }
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export class RedisError extends PortError {
  get prefix(): string {
    return this.message.split(" ", 1)[0];
  }
}

interface Push {
  push: RespValue[];
}

export type RespValue =
  | null | string | bigint | boolean | number | Uint8Array | RedisError
  | RespValue[] | Map<RespValue, RespValue> | Set<RespValue> | Push
  | { format: string; data: Uint8Array };

function protocol(): never {
  throw new PortError("redis: invalid RESP reply");
}

function integer(text: string): bigint {
  if (!/^[+-]?\d+$/.test(text)) protocol();
  return BigInt(text);
}

interface Frame {
  type: string;
  count: number;
  values: RespValue[];
}

// Keep only unfinished bytes between chunks. The scan cursor and aggregate
// stack survive pushes, including a partial CRLF or attribute's target.
export class RespDecoder {
  private bytes = new Uint8Array(0);
  private start = 0;
  private end = 0;
  private scan = 0;
  private bulk: { size: number; verbatim: boolean } | null = null;
  private stack: Frame[] = [];

  push(chunk: Uint8Array): RespValue[] {
    if (this.end + chunk.length > this.bytes.length) {
      const needed = this.end - this.start + chunk.length;
      const next = new Uint8Array(Math.max(needed, 2 * this.bytes.length, 64));
      next.set(this.bytes.subarray(this.start, this.end));
      this.bytes = next;
      this.end -= this.start;
      this.scan -= this.start;
      this.start = 0;
    }
    this.bytes.set(chunk, this.end);
    this.end += chunk.length;
    const out: RespValue[] = [];
    while (this.start < this.end) {
      if (this.bulk) {
        const stop = this.start + this.bulk.size;
        if (this.end < stop + 2) break;
        if (this.bytes[stop] !== 13 || this.bytes[stop + 1] !== 10) protocol();
        const data = this.bytes.slice(this.start, stop);
        if (this.bulk.verbatim) {
          if (data[3] !== 58) protocol();
          this.accept({ format: stringFromUtf8(data.subarray(0, 3)), data: data.subarray(4) }, out);
        } else {
          this.accept(data, out);
        }
        this.bulk = null;
        this.start = this.scan = stop + 2;
        continue;
      }
      const type = String.fromCharCode(this.bytes[this.start]);
      if (!"+-:$*_#,(%~>=|".includes(type)) protocol();
      this.scan = Math.max(this.start + 1, this.scan);
      while (this.scan < this.end && this.bytes[this.scan] !== 13) {
        if (this.bytes[this.scan] === 10 || this.scan - this.start > 1_048_576) protocol();
        this.scan++;
      }
      if (this.scan + 1 >= this.end) break;
      if (this.bytes[this.scan + 1] !== 10) protocol();
      const line = stringFromUtf8(this.bytes.subarray(this.start + 1, this.scan));
      this.start = this.scan = this.scan + 2;
      this.line(type, line, out);
    }
    if (this.start === this.end) {
      this.start = this.end = this.scan = 0;
      if (this.bytes.length > 65_536) this.bytes = new Uint8Array(0);
    }
    return out;
  }

  private line(type: string, line: string, out: RespValue[]): void {
    switch (type) {
      case "+": return this.accept(line, out);
      case "-": return this.accept(new RedisError(line), out);
      case ":":
      case "(": return this.accept(integer(line), out);
      case "_":
        if (line !== "") protocol();
        return this.accept(null, out);
      case "#":
        if (line !== "t" && line !== "f") protocol();
        return this.accept(line === "t", out);
      case ",":
        if (line === "inf" || line === "-inf") return this.accept(line === "inf" ? Infinity : -Infinity, out);
        if (line === "nan") return this.accept(NaN, out);
        if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/.test(line)) protocol();
        return this.accept(Number(line), out);
    }
    if (line === "-1" && (type === "$" || type === "*")) return this.accept(null, out);
    if (!/^\d+$/.test(line)) protocol();
    const size = Number(line);
    if (type === "$" || type === "=") {
      if (size > 512 * 1024 * 1024) protocol();
      this.bulk = { size, verbatim: type === "=" };
      return;
    }
    if (size > 1_000_000 || this.stack.length >= 128) protocol();
    const count = type === "|" ? size * 2 + 1 : type === "%" ? size * 2 : size;
    if (count > 0) this.stack.push({ type, count, values: [] });
    else this.accept(this.aggregate(type, []), out);
  }

  private aggregate(type: string, values: RespValue[]): RespValue {
    switch (type) {
      case ">": return { push: values };
      case "~": return new Set(values);
      case "|": return values[values.length - 1];
      case "%": {
        const map = new Map<RespValue, RespValue>();
        for (let i = 0; i < values.length; i += 2) map.set(values[i], values[i + 1]);
        return map;
      }
      default: return values;
    }
  }

  private accept(value: RespValue, out: RespValue[]): void {
    while (this.stack.length) {
      const frame = this.stack[this.stack.length - 1];
      frame.values.push(value);
      if (frame.values.length < frame.count) return;
      this.stack.pop();
      value = this.aggregate(frame.type, frame.values);
    }
    out.push(value);
  }
}

const deadline = new PortError("context deadline exceeded", { code: "DeadlineExceeded" });
const closed = new PortError("redis: client is closed", { code: "ErrClosed" });
const poolTimeout = new PortError("redis: connection pool timeout", { code: "ErrPoolTimeout" });

function retryable(error: unknown): boolean {
  if (errorsIs(error, deadline) || errorsIs(error, closed)) return false;
  const redis = errorsAs(error, RedisError);
  if (!redis) return true;
  return ["LOADING", "READONLY", "MASTERDOWN", "CLUSTERDOWN", "TRYAGAIN", "NOREPLICAS"].includes(redis.prefix)
    || redis.message.startsWith("ERR max number of clients reached");
}

function address(host: string, port: string, tls: RedisTlsConfig | null): RedisConnectOptions {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || /[\s\[\]\0]/.test(host)) {
    throw new PortError("redis: invalid address");
  }
  return { host: host || "localhost", port: Number(port), tls };
}

function parseAddress(addr: string, tls: RedisTlsConfig | null): RedisConnectOptions {
  const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(addr || "localhost:6379");
  if (!match) throw new PortError("redis: invalid address");
  return address(match[1] ?? match[2], match[3], tls);
}

function asText(value: RespValue): string {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return stringFromUtf8(value);
  return protocol();
}

function ok(value: RespValue): void {
  if (asText(value) !== "OK") protocol();
}

function asInteger(value: RespValue): bigint {
  if (typeof value !== "bigint") protocol();
  return value;
}

function isPush(value: RespValue): value is Push {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "push" in value;
}

type Settings = Required<Omit<RedisWireDeps, "sleep">> & Pick<RedisWireDeps, "sleep">;

function settings(deps: RedisWireDeps): Settings {
  const readTimeoutMs = deps.readTimeoutMs ?? 3000;
  return {
    clock: deps.clock ?? systemClock,
    random: deps.random ?? (() => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32),
    sleep: deps.sleep,
    poolSize: deps.poolSize ?? 10 * (globalThis.navigator?.hardwareConcurrency || 4),
    dialTimeoutMs: deps.dialTimeoutMs ?? 5000,
    dialAttempts: deps.dialAttempts ?? 5,
    dialRetryDelayMs: deps.dialRetryDelayMs ?? 100,
    readTimeoutMs,
    writeTimeoutMs: deps.writeTimeoutMs ?? readTimeoutMs,
    poolTimeoutMs: deps.poolTimeoutMs ?? readTimeoutMs + 1000,
    connMaxIdleMs: deps.connMaxIdleMs ?? 1_800_000,
    maxRetries: deps.maxRetries ?? 3,
    minRetryBackoffMs: deps.minRetryBackoffMs ?? 8,
    maxRetryBackoffMs: deps.maxRetryBackoffMs ?? 512,
  };
}

// A call has one absolute monotonic deadline. Only the current operation
// owns a timer. Recheck the clock also after synchronous work and fake I/O.
class Call {
  readonly config: Settings;
  private signal: AbortSignal;
  private end?: bigint;

  constructor(config: Settings, signal: AbortSignal, timeoutMs?: number) {
    this.config = config;
    this.signal = signal;
    if (timeoutMs !== undefined) {
      if (timeoutMs <= 0) throw deadline;
      this.end = config.clock.nowMonotonicNs() + BigInt(Math.ceil(timeoutMs * 1e6));
    }
    this.remaining();
  }

  remaining(): number {
    if (this.signal.aborted) throw closed;
    if (this.end === undefined) return Infinity;
    const left = this.end - this.config.clock.nowMonotonicNs();
    if (left <= 0n) throw deadline;
    return Math.ceil(Number(left) / 1e6);
  }

  async wait<T>(
    start: (ms: number) => Promise<T>,
    limit = Infinity,
    timeout = deadline,
    late?: (value: T) => void,
  ): Promise<T> {
    const remaining = this.remaining();
    const ms = Math.min(limit, remaining);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void;
    const stop = new Promise<never>((_, reject) => {
      abort = () => reject(closed);
      this.signal.addEventListener("abort", abort, { once: true });
      if (ms < Infinity) {
        timer = setTimeout(() => reject(remaining <= limit ? deadline : timeout), ms);
      }
    });
    let task: Promise<T> | undefined;
    try {
      task = start(ms);
      const value = await Promise.race([task, stop]);
      this.remaining();
      return value;
    } catch (error) {
      // Connect has no cancellation argument. Dispose a late socket even
      // when the adapter did not honor the supplied timeout.
      if (task && late) void task.then(late, () => {});
      this.remaining();
      if (error instanceof PortError) throw error;
      throw new PortError(error instanceof Error ? error.message : String(error), { causes: [error] });
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", abort!);
    }
  }

  async sleep(ms: number): Promise<void> {
    const delay = Math.min(ms, this.remaining());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.wait(() => this.config.sleep?.(delay) ?? new Promise<void>((resolve) => {
        timer = setTimeout(resolve, delay);
      }));
      if (delay < ms) throw deadline;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function dispose(socket: RedisSocket): Promise<void> {
  try {
    await socket.close();
  } catch {
    // A broken socket is already detached. Preserve the original failure.
  }
}

class Connection {
  private socket: RedisSocket;
  private decoder = new RespDecoder();
  private replies: RespValue[] = [];
  private closing?: Promise<void>;
  idleSince = 0n;

  constructor(socket: RedisSocket) {
    this.socket = socket;
  }

  get destroyed(): boolean {
    return this.closing !== undefined;
  }

  close(): Promise<void> {
    return this.closing ??= dispose(this.socket);
  }

  async query(call: Call, data: Uint8Array, subscription = false): Promise<RespValue> {
    if (this.destroyed) throw new PortError("EOF");
    await call.wait(() => this.socket.write(data), call.config.writeTimeoutMs, new PortError("redis: write timeout"));
    return call.wait(() => this.read(subscription), call.config.readTimeoutMs, new PortError("redis: read timeout"));
  }

  async read(subscription: boolean): Promise<RespValue> {
    while (!this.destroyed) {
      if (!this.replies.length) {
        const chunk = await this.socket.read();
        if (chunk === null) throw new PortError("EOF");
        this.replies = this.decoder.push(chunk);
        continue;
      }
      const value = this.replies.shift()!;
      if (value instanceof RedisError) throw value;
      if (subscription || !isPush(value)) return value;
    }
    throw new PortError("EOF");
  }
}

function wrapped(prefix: string, error: unknown): PortError {
  return new PortError(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, { causes: [error] });
}

async function handshake(conn: Connection, call: Call, username: string, password: string, db: number): Promise<void> {
  const hello: Args = ["HELLO", 3];
  if (password) hello.push("AUTH", username || "default", password);
  try {
    const reply = await conn.query(call, encodeRedisCommand(hello));
    if (!(reply instanceof Map) && !Array.isArray(reply)) protocol();
  } catch (error) {
    if (!(error instanceof RedisError)) throw error;
    if (password) {
      const auth = username ? ["AUTH", username, password] : ["AUTH", password];
      try {
        ok(await conn.query(call, encodeRedisCommand(auth)));
      } catch (failure) {
        call.remaining();
        throw wrapped("failed to authenticate", failure);
      }
    }
  }
  if (db > 0) {
    try {
      ok(await conn.query(call, encodeRedisCommand(["SELECT", db])));
    } catch (error) {
      call.remaining();
      throw wrapped("failed to initialize connection options", error);
    }
  }
}

type Options = RedisOptions | RedisFailoverOptions;

export function createRedisClientFactory(connect: RedisConnect, deps?: RedisWireDeps): RedisClientFactory {
  return (options) => new RedisWireClient(options, connect, deps);
}

export class RedisWireClient implements RedisClient {
  private options: Options;
  private connect: RedisConnect;
  private config: Settings;
  private shutdown = new AbortController();
  private closing?: Promise<void>;
  private idle: Connection[] = [];
  private active = 0;
  private waiters = new Set<() => void>();
  private connections = new Set<Connection>();
  private nodes = new Set<Connection>();
  private master?: RedisConnectOptions;
  private sentinels: RedisConnectOptions[] = [];
  private subscription?: Promise<void>;

  constructor(options: Options, connect: RedisConnect, deps: RedisWireDeps = {}) {
    this.options = options;
    this.connect = connect;
    this.config = settings(deps);
    if ("addr" in options) {
      this.master = parseAddress(options.addr, options.tlsConfig);
    } else {
      this.sentinels = options.sentinelAddrs.map((addr) => parseAddress(addr, options.tlsConfig));
      if (!this.sentinels.length) throw new PortError("redis: no Sentinel addresses");
    }
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.shutdown.abort();
      const pending = Array.from(this.connections, (conn) => conn.close());
      this.connections.clear();
      this.nodes.clear();
      this.idle = [];
      this.closing = Promise.all([...pending, this.subscription]).then(() => {});
    }
    await this.closing;
  }

  private destroy(conn: Connection): void {
    this.connections.delete(conn);
    this.nodes.delete(conn);
    void conn.close();
  }

  // Reserve before dialing. Release transfers the reservation directly to
  // the oldest waiter, so a new arrival cannot bypass a queued request.
  private async acquire(call: Call): Promise<void> {
    if (this.active < this.config.poolSize) {
      this.active++;
      return;
    }
    let wake: (() => void) | undefined;
    try {
      await call.wait(() => new Promise<void>((resolve) => {
        wake = resolve;
        this.waiters.add(resolve);
      }), this.config.poolTimeoutMs, poolTimeout, () => this.release());
    } finally {
      if (wake) this.waiters.delete(wake);
    }
  }

  private release(): void {
    const next = this.waiters.values().next().value;
    if (next) {
      this.waiters.delete(next);
      next();
    } else {
      this.active--;
    }
  }

  private async dial(call: Call, target: RedisConnectOptions): Promise<Connection> {
    const config = this.config;
    for (let attempt = 1; ; attempt++) {
      try {
        const socket = await call.wait(
          (ms) => this.connect(target, ms), config.dialTimeoutMs,
          new PortError("redis: dial timeout"), (socket) => void dispose(socket),
        );
        const conn = new Connection(socket);
        this.connections.add(conn);
        return conn;
      } catch (error) {
        if (attempt >= config.dialAttempts || !retryable(error)) throw error;
        await call.sleep(config.dialRetryDelayMs);
      }
    }
  }

  private async open(call: Call, target: RedisConnectOptions, sentinel: boolean): Promise<Connection> {
    const conn = await this.dial(call, target);
    const options = this.options;
    try {
      if (sentinel && "sentinelPassword" in options) {
        await handshake(conn, call, "", options.sentinelPassword, 0);
      } else {
        this.nodes.add(conn);
        await handshake(conn, call, options.username, options.password, options.db ?? 0);
      }
      return conn;
    } catch (error) {
      this.destroy(conn);
      throw error;
    }
  }

  private async checkout(call: Call): Promise<Connection> {
    call.remaining();
    const now = this.config.clock.nowMonotonicNs();
    while (this.idle.length) {
      const conn = this.idle.pop()!;
      if (Number(now - conn.idleSince) / 1e6 <= this.config.connMaxIdleMs) return conn;
      this.destroy(conn);
    }
    let target = this.master ?? await this.discover(call);
    for (let attempt = 0; ; attempt++) {
      try {
        const conn = await this.open(call, target, false);
        if (target === this.master && !conn.destroyed) return conn;
        this.destroy(conn);
        throw new PortError("redis: master changed during connection");
      } catch (error) {
        call.remaining();
        if (!this.sentinels.length || attempt > 0) throw error;
        target = await this.discover(call);
      }
    }
  }

  private async attempt<T>(call: Call, data: Uint8Array, decode: (reply: RespValue) => T): Promise<T> {
    await this.acquire(call);
    let conn: Connection | undefined;
    try {
      conn = await this.checkout(call);
      const result = decode(await conn.query(call, data));
      call.remaining();
      return result;
    } catch (error) {
      if (conn && (!(error instanceof RedisError) || error.prefix === "READONLY")) this.destroy(conn);
      throw error;
    } finally {
      if (conn && !conn.destroyed) {
        conn.idleSince = this.config.clock.nowMonotonicNs();
        this.idle.push(conn);
      }
      this.release();
    }
  }

  private async run<T>(call: Call, args: Args, decode: (reply: RespValue) => T): Promise<T> {
    const data = encodeRedisCommand(args);
    const config = this.config;
    for (let attempt = 0; ; attempt++) {
      call.remaining();
      try {
        return await this.attempt(call, data, decode);
      } catch (error) {
        call.remaining();
        if (attempt >= config.maxRetries || !retryable(error)) throw error;
        const min = config.minRetryBackoffMs;
        await call.sleep(Math.min(config.maxRetryBackoffMs, min + config.random() * min * 2 ** (attempt + 1)));
      }
    }
  }

  private call(timeoutMs?: number): Call {
    return new Call(this.config, this.shutdown.signal, timeoutMs);
  }

  async ping(timeoutMs: number): Promise<void> {
    await this.run(this.call(timeoutMs), ["PING"], asText);
  }

  async get(key: string, timeoutMs: number): Promise<string | null> {
    return this.run(this.call(timeoutMs), ["GET", key], (value) => {
      if (value === null) return null;
      if (!(value instanceof Uint8Array)) protocol();
      return stringFromUtf8(value);
    });
  }

  async set(key: string, value: string, expirationSeconds: number, timeoutMs: number): Promise<void> {
    const args: Args = ["SET", key, value];
    if (expirationSeconds > 0) args.push("EX", expirationSeconds);
    await this.run(this.call(timeoutMs), args, ok);
  }

  async del(key: string, timeoutMs: number): Promise<void> {
    await this.run(this.call(timeoutMs), ["DEL", key], asInteger);
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const args: Args = ["SET", key, value];
    if (ttlSeconds !== 0) args.push("EX", ttlSeconds);
    args.push("NX");
    return this.run(this.call(), args, (reply) => {
      if (reply === null) return false;
      ok(reply);
      return true;
    });
  }

  async sAdd(key: string, members: string[], timeoutMs: number): Promise<bigint> {
    return this.run(this.call(timeoutMs), ["SADD", key, ...members], asInteger);
  }

  async sCard(key: string, timeoutMs: number): Promise<bigint> {
    return this.run(this.call(timeoutMs), ["SCARD", key], asInteger);
  }

  async expire(key: string, ttlSeconds: number, timeoutMs: number): Promise<void> {
    await this.run(this.call(timeoutMs), ["EXPIRE", key, ttlSeconds], asInteger);
  }

  async eval(script: string, keys: string[], args: (string | number)[], timeoutMs: number): Promise<bigint> {
    const call = this.call(timeoutMs);
    const tail = [keys.length, ...keys, ...args];
    const decode = (value: RespValue) =>
      value instanceof Uint8Array ? integer(stringFromUtf8(value)) : asInteger(value);
    try {
      return await this.run(call, ["EVALSHA", sha1HexOfString(script), ...tail], decode);
    } catch (error) {
      if (!(error instanceof RedisError) || error.prefix !== "NOSCRIPT") throw error;
      return this.run(call, ["EVAL", script, ...tail], decode);
    }
  }

  private setMaster(target: RedisConnectOptions): void {
    this.master = target;
    this.idle = [];
    for (const conn of this.nodes) this.destroy(conn);
  }

  private async discover(call: Call): Promise<RedisConnectOptions> {
    const options = this.options;
    if (!("masterName" in options)) throw new PortError("redis: missing Sentinel configuration");
    const previous = this.master;
    let failure: unknown;
    for (const sentinel of this.sentinels) {
      let conn: Connection | undefined;
      try {
        conn = await this.open(call, sentinel, true);
        const reply = await conn.query(call, encodeRedisCommand([
          "SENTINEL", "get-master-addr-by-name", options.masterName,
        ]));
        if (!Array.isArray(reply) || reply.length !== 2) protocol();
        const host = asText(reply[0]);
        if (!host) protocol();
        const target = address(host, asText(reply[1]), options.tlsConfig);
        // A newer switch notification wins over stale discovery results.
        if (this.master === previous && (previous?.host !== target.host || previous.port !== target.port)) {
          this.setMaster(target);
        }
        this.subscription ??= this.subscribe(sentinel, options).catch(() => {
          // Shutdown interrupts pending reads and backoff. Discovery remains
          // available independently of the subscription.
        });
        return this.master!;
      } catch (error) {
        call.remaining();
        failure = error;
      } finally {
        if (conn) this.destroy(conn);
      }
    }
    throw failure;
  }

  private async subscribe(first: RedisConnectOptions, options: RedisFailoverOptions): Promise<void> {
    const call = this.call();
    let index = this.sentinels.indexOf(first);
    let delay = 1000;
    while (!this.shutdown.signal.aborted) {
      let conn: Connection | undefined;
      try {
        conn = await this.open(call, this.sentinels[index], true);
        let reply = await conn.query(call, encodeRedisCommand(["SUBSCRIBE", "+switch-master"]), true);
        for (;;) {
          const parts = isPush(reply) ? reply.push : reply;
          if (!Array.isArray(parts) || parts.length !== 3) protocol();
          if (asText(parts[0]) === "message" && asText(parts[1]) === "+switch-master") {
            const fields = asText(parts[2]).split(" ");
            if (fields.length === 5 && fields[0] === options.masterName && fields[3]) {
              this.setMaster(address(fields[3], fields[4], options.tlsConfig));
            }
          }
          delay = 1000;
          // A quiet pub/sub channel can remain idle indefinitely.
          reply = await call.wait(() => conn!.read(true));
        }
      } catch {
        if (this.shutdown.signal.aborted) return;
      } finally {
        if (conn) this.destroy(conn);
      }
      await call.sleep(delay);
      delay = Math.min(delay * 2, 30_000);
      index = (index + 1) % this.sentinels.length;
    }
  }
}
