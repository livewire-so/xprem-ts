// Node entry point. Mirrors the startup shape of cmd/api/main.go:
// config init and validation first (Go init(), before the port
// binds), then bind before bucket migrations so /hc answers from
// the first probe, swap in the real router when initialization
// completes, then block serving. Unlike Go, which has no signal
// handling, SIGTERM/SIGINT drain gracefully (D-8,
// docs/porting/interface-decisions.md section 7): stop accepting, /ready
// flips to 503, in-flight handlers get the fixed 25-second
// deadline, a second signal exits immediately, no new env keys. The
// divergence is recorded in MAPPING.tsv and the compatibility table.
//
// The composition root itself is shared with every entry point
// (cmd/api/compose.ts): this file supplies the Node platform pieces
// — process env with the Go dotenv capture order, the node:http
// adapter, the Redis socket adapter (D-18: redis and Sentinel are
// live here), the Postgres driver factory, boot-time schema and
// River migrations (Go parity; this server runtime is its own
// release step), filesystem seams, and the in-process jobs host.

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { getBindAddress, getPort } from "../../config/config.ts";
import { systemClock } from "../../internal/types/clock.ts";
import { PortError } from "../../internal/types/errors.ts";
import type { Clock } from "../../internal/types/clock.ts";
import {
  nodeDashboardAssets,
  nodeLocalFileSystem,
  nodeMigrationFs,
  nodeReadFile,
  nodeReadFileOrNull,
} from "../../platform/node/localFs.ts";
import { runNodeDbMigrations } from "../../platform/node/migrations.ts";
import { createNodePostgresDriverFactory } from "../../platform/node/postgres.ts";
import { connectRedisSocket } from "../../platform/node/redisSocket.ts";
import { createApp, DRAIN_DEADLINE_MS } from "./boot.ts";
import type { App, CompositionRoot, RequestContext } from "./boot.ts";
import {
  composeApp,
  dashboardDistPath,
  initConfigPhase,
  versionFromEnv,
} from "./compose.ts";
import type { ComposeDeps } from "./compose.ts";

// Go log default flags: local date/time prefix on every line.
function logLine(message: string): void {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  const prefix =
    `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`${prefix} ${message}`);
}

function fatal(message: string): never {
  logLine(message);
  process.exit(1);
}

export interface LoadedEnv {
  port: string;
  bindAddress: string;
  // Environment as captured before .env loading. Go computes its
  // defaults table (including the BASE_URL default) at package
  // initialization, before godotenv.Load() runs in main, so a
  // .env-only PORT must not move the captured BASE_URL default
  // (PORTING.md section 14). The config port consumes this snapshot
  // through its explicit init; module evaluation must not read env.
  preDotenvEnv: Record<string, string | undefined>;
  // godotenv step, deferred into the config phase so defaults
  // capture the pre-dotenv environment first. Absent in tests that
  // inject init directly.
  loadDotenv?: () => boolean;
}

// nodeComposeDeps is this entry point's platform wiring for the
// shared composition root.
function nodeComposeDeps(env: LoadedEnv, clock: Clock): ComposeDeps {
  return {
    env: (key) => process.env[key] ?? "",
    preDotenvEnv: env.preDotenvEnv,
    loadDotenv: env.loadDotenv ?? (() => true),
    exit: (code) => process.exit(code),
    clock,
    // XPREM_VERSION build stamp (Dockerfile ARG VERSION -> ENV);
    // absent keeps "development". Read live so a .env-only value
    // is picked up when composeApp rebuilds these deps after
    // loadEnv has run the dotenv step.
    version: versionFromEnv((key) => process.env[key] ?? ""),
    redisConnect: connectRedisSocket,
    redisSentinelAllowed: true,
    postgresDriverFactory: createNodePostgresDriverFactory(),
    runDbMigrations: async (ctx, engine) => {
      if (engine.db === null) {
        throw new PortError("database engine has no pool for migrations");
      }
      await runNodeDbMigrations(ctx, engine.db);
    },
    jobsHost: "in-process",
    localFs: nodeLocalFileSystem,
    migrationFs: nodeMigrationFs,
    readFile: nodeReadFile,
    readFileOrNull: nodeReadFileOrNull,
    cwd: () => process.cwd(),
    dashboardAssets: nodeDashboardAssets(dashboardDistPath(import.meta.url)),
  };
}

// loadEnv captures the pre-dotenv environment, runs Go's init()
// config phase (defaults capture, godotenv load, validation,
// metrics) synchronously so an invalid config never binds the
// port, then reads PORT / BIND_TO_ADDRESS through the config
// package (Go defaults and failure messages).
export function loadEnv(): LoadedEnv {
  const preDotenvEnv = { ...process.env };
  const loadDotenv = (): boolean => {
    try {
      process.loadEnvFile();
    } catch {
      return false;
    }
    // godotenv never overrides real environment variables; restore
    // every pre-existing value so the same holds here regardless of
    // loader semantics.
    for (const [key, value] of Object.entries(preDotenvEnv)) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
    return true;
  };
  const env: LoadedEnv = {
    port: "3000",
    bindAddress: "0.0.0.0",
    preDotenvEnv,
    loadDotenv,
  };
  initConfigPhase(nodeComposeDeps(env, systemClock));
  env.port = getPort();
  env.bindAddress = getBindAddress();
  return env;
}

// The composition root: the shared Go startup sequence with this
// entry point's platform pieces (cmd/api/compose.ts). The injected
// clock is the section 8 contract; mirrored code receives it from
// here, never reads a clock source directly.
function initDependencies(
  env: LoadedEnv,
  clock: Clock,
): Promise<CompositionRoot> {
  return composeApp(nodeComposeDeps(env, clock));
}

// The frozen RequestContext for one node:http request
// (interface-decisions.md section 6): req.url is the raw request target
// exactly as it arrived (origin-form, absolute-form, or "*"),
// the socket peer in Go RemoteAddr form, and the HTTP version in
// Go Proto form. Passing these beside the Request is what keeps
// URL normalization in the Request constructor from changing
// routing/probe decisions (PORTING.md section 11).
function requestContext(req: IncomingMessage): RequestContext {
  const remote = req.socket.remoteAddress;
  const port = req.socket.remotePort;
  let peerAddress: string | null = null;
  if (remote !== undefined && port !== undefined) {
    peerAddress =
      isIP(remote) === 6 ? `[${remote}]:${port}` : `${remote}:${port}`;
  }
  return {
    rawTarget: req.url ?? null,
    peerAddress,
    httpVersion: `HTTP/${req.httpVersion}`,
  };
}

// requestBodyStream adapts the socket body to a web stream
// without Readable.toWeb: cancelling a toWeb stream while
// posted bytes are still buffered on the IncomingMessage
// leaves its internal data listener attached, and the next
// chunk enqueues into the already-closed controller, throwing
// ERR_INVALID_STATE out of the socket's data path and killing
// the process. That is reachable by any handler that answers
// without reading the body behind cancelling middleware --
// dashboard-disabled POST /auth/login (404) behind the
// read-deadline middleware is the observed case. Here every
// enqueue/close/error is guarded by the stream state, so a
// late chunk after cancel is dropped, never thrown.
//
// Cancel drains instead of destroying: the cancel can land
// before the response is written (middleware finally blocks
// run ahead of writeResponse), and destroying the request
// would take the socket -- and the response -- with it. Go's
// server discards up to 256 KiB of unread body to reuse the
// connection and closes it past that; the same budget decides
// reuse here. Past the budget the close is graceful: the
// response carries Connection: close when the declared length
// already proves the budget will be exceeded (the only point
// where the header can still be set), the socket half-closes
// after the response, and inbound bytes keep being discarded
// until the body ends or a deadline passes, so the client
// sees its answer and a FIN instead of a reset. The deadline
// bounds how long a sender can hold the socket by trickling
// a body nobody is reading.
const maxUnreadBodyDiscardBytes = 256 * 1024;
const unreadBodyDiscardDeadlineMs = 10_000;

function requestBodyStream(
  req: IncomingMessage,
  res: ServerResponse,
): ReadableStream<Uint8Array> {
  let state: "open" | "ended" | "cancelled" = "open";
  let discarded = 0;
  let closeScheduled = false;
  let discardTimer: ReturnType<typeof setTimeout> | null = null;
  let controller: ReadableStreamDefaultController<Uint8Array> | null =
    null;
  const clearDiscardTimer = (): void => {
    if (discardTimer !== null) {
      clearTimeout(discardTimer);
      discardTimer = null;
    }
  };
  const scheduleCloseAfterResponse = (): void => {
    if (closeScheduled) return;
    closeScheduled = true;
    // Tell the client not to reuse this connection, as Go
    // does when it gives up discarding: without the header a
    // keep-alive agent can write its next request into the
    // closing socket and eat a reset.
    if (!res.headersSent) res.setHeader("connection", "close");
    const halfClose = (): void => {
      req.socket.end();
    };
    if (res.writableEnded) {
      halfClose();
    } else {
      res.once("finish", halfClose);
      res.once("close", halfClose);
    }
  };
  const dropChunk = (chunk: Buffer): void => {
    discarded += chunk.byteLength;
    if (discarded > maxUnreadBodyDiscardBytes) {
      scheduleCloseAfterResponse();
    }
  };
  return new ReadableStream<Uint8Array>(
    {
      start(streamController) {
        controller = streamController;
        req.on("data", (chunk: Buffer) => {
          if (state === "cancelled") {
            dropChunk(chunk);
            return;
          }
          if (state !== "open" || controller === null) return;
          try {
            controller.enqueue(chunk);
          } catch {
            // Controller closed under us (cancel raced the
            // chunk): fall into discard mode, never throw out
            // of the socket's data path.
            state = "cancelled";
            dropChunk(chunk);
            return;
          }
          if (
            controller.desiredSize !== null &&
            controller.desiredSize <= 0
          ) {
            req.pause();
          }
        });
        req.on("end", () => {
          clearDiscardTimer();
          if (state === "cancelled" && closeScheduled) {
            // Whole body discarded and the write side already
            // half-closed: finish the close now that no unread
            // bytes remain to turn it into a reset.
            req.destroy();
            return;
          }
          if (state !== "open") return;
          state = "ended";
          try {
            controller?.close();
          } catch {
            // Already closed by a racing cancel.
          }
        });
        req.on("error", (err: Error) => {
          // The listener itself is load-bearing even after
          // cancel/end: an unlistened IncomingMessage error
          // throws and kills the process.
          clearDiscardTimer();
          if (state !== "open") return;
          state = "ended";
          try {
            controller?.error(err);
          } catch {
            // Already closed by a racing cancel.
          }
        });
        req.on("close", () => {
          clearDiscardTimer();
          // Client disconnect mid-body: fail pending reads
          // instead of leaving the handler waiting on a body
          // that will never arrive. A complete body closes
          // through "end" above.
          if (state !== "open" || req.complete) return;
          state = "ended";
          try {
            controller?.error(new PortError("request aborted"));
          } catch {
            // Already closed by a racing cancel.
          }
        });
        req.pause();
      },
      pull() {
        if (state === "open") req.resume();
      },
      cancel() {
        if (state !== "open") return;
        state = "cancelled";
        discarded = 0;
        // A declared length past the discard budget proves
        // the connection cannot be reused while the response
        // headers can still say so.
        const declared = Number(req.headers["content-length"]);
        if (
          Number.isFinite(declared) &&
          declared > maxUnreadBodyDiscardBytes
        ) {
          scheduleCloseAfterResponse();
        }
        discardTimer = setTimeout(() => {
          discardTimer = null;
          if (res.writableEnded) {
            req.destroy();
          } else {
            res.once("finish", () => req.destroy());
            res.once("close", () => req.destroy());
          }
        }, unreadBodyDiscardDeadlineMs);
        discardTimer.unref?.();
        req.resume();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
}

function toRequest(
  req: IncomingMessage,
  res: ServerResponse,
  bindAddress: string,
  signal: AbortSignal,
): Request {
  const headers = new Headers();
  // Duplicate header lines: req.headers has already folded or
  // discarded repeats (joined with ", " for most names, first
  // only for a fixed list, array for set-cookie), which changes
  // Go Header.Get (first line) semantics for the custom headers
  // this server reads -- a folded EAS-Client-ID buckets a device
  // differently, a folded Use-Cli-Auth selects the wrong auth
  // path. rawHeaders preserves every line, so first line wins,
  // matching Go, except the two list headers whose consumers
  // join lines themselves: expo-expect-signature (Go
  // Header.Values joined with ", " in requestedSigningKey) and
  // x-forwarded-for (the trusted-proxy chain is the whole list;
  // first-line-only would let a spoofed first line hide the
  // proxy-appended address from right-to-left counting -- a
  // recorded divergence from Go's Get). Cookie joins with "; ",
  // as Node's own header handling does.
  const seen = new Set<string>();
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1];
    const lower = name.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      headers.set(name, value);
    } else if (lower === "expo-expect-signature" || lower === "x-forwarded-for") {
      headers.set(name, `${headers.get(name)}, ${value}`);
    } else if (lower === "cookie") {
      headers.set(name, `${headers.get(name)}; ${value}`);
    } else if (lower === "set-cookie") {
      headers.append(name, value);
    }
    // Every other repeat is dropped: Go Header.Get reads the
    // first line only.
  }
  const method = req.method ?? "GET";
  // The Request URL is a carrier for method/headers/body only; the
  // raw target travels in RequestContext and decides routing. The
  // carrier still has to parse: an IPv6 bind address needs brackets,
  // absolute-form targets are already absolute, and OPTIONS * has
  // no path at all. A malformed percent-escape in the target is
  // Go's pre-routing 400, raised here as a throw the dispatcher
  // converts (see startServer).
  const target = req.url ?? "/";
  if (/%(?![0-9a-fA-F]{2})/.test(target)) {
    throw new PortError(`invalid URL escape in request target ${target}`);
  }
  const host = isIP(bindAddress) === 6 ? `[${bindAddress}]` : bindAddress;
  let url: string;
  if (/^https?:\/\//i.test(target)) {
    url = target;
  } else if (target === "*") {
    url = `http://${host}/`;
  } else if (target.startsWith("/")) {
    url = `http://${host}${target}`;
  } else {
    url = `http://${host}/${target}`;
  }
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers, signal });
  }
  // Stream the body through; buffering whole uploads at the entry
  // point would break the bounded-memory rule (PORTING.md section 15).
  const body = requestBodyStream(req, res);
  const init = { method, headers, body, duplex: "half", signal };
  return new Request(url, init as unknown as RequestInit);
}

async function writeResponse(
  res: ServerResponse,
  response: Response,
): Promise<void> {
  res.statusCode = response.status;
  const setCookies = response.headers.getSetCookie();
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") {
      res.setHeader(name, value);
    }
  });
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }
  if (response.body === null) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(
    response.body as unknown as Parameters<typeof Readable.fromWeb>[0],
  );
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

export interface StartedServer {
  server: Server;
  app: App;
  address: string;
  // Graceful shutdown (D-8): flip /ready to the boot 503 shape, stop
  // accepting, let in-flight handlers run to completion up to the
  // drain deadline, then abort remaining request scopes, destroy
  // their sockets, and run composition-root cleanup inside whatever
  // of the deadline remains. Idempotent; resolves by the deadline
  // even if a handler or cleanup hangs. Wired to SIGTERM/SIGINT when
  // this file is the process entry point (below); importing
  // startServer installs no signal handlers.
  close: () => Promise<void>;
}

export function startServer(options?: {
  env?: LoadedEnv;
  clock?: Clock;
  init?: (env: LoadedEnv, clock: Clock) => Promise<CompositionRoot>;
  // Test seam only; production uses the fixed D-8 deadline. Not an
  // env key, by decision.
  drainDeadlineMs?: number;
}): StartedServer {
  const env = options?.env ?? loadEnv();
  const clock = options?.clock ?? systemClock;
  const init = options?.init ?? initDependencies;
  const app = createApp(() => init(env, clock));

  // In-flight tracking for the D-8 drain: a request counts from
  // dispatch until its response socket closes, and its AbortSignal
  // is the request scope the deadline aborts (PORTING.md section 7).
  let inFlight = 0;
  const requestScopes = new Set<AbortController>();
  let drainWaiters: Array<() => void> = [];
  const notifyDrainWaiters = (): void => {
    if (inFlight === 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const wake of waiters) wake();
    }
  };

  const server = createServer((req, res) => {
    const scope = new AbortController();
    requestScopes.add(scope);
    inFlight++;
    let settled = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        // Client disconnect aborts the request scope, as Go's
        // request context cancellation does.
        scope.abort();
      }
      if (!settled) {
        settled = true;
        inFlight--;
        requestScopes.delete(scope);
        notifyDrainWaiters();
      }
    });
    // Conversion and dispatch are both inside the try: toRequest
    // throws synchronously on a malformed target (Go answers 400
    // before routing) and a handler may throw synchronously before
    // returning its promise (500). Neither may escape the server
    // callback or hang the socket.
    let dispatched: Promise<Response>;
    try {
      dispatched = app.fetch(
        toRequest(req, res, env.bindAddress, scope.signal),
        requestContext(req),
      );
    } catch {
      res.statusCode = 400;
      res.end("400 Bad Request\n");
      return;
    }
    dispatched
      .then((response) => writeResponse(res, response))
      .catch(() => {
        // A handler throw must still not hang the socket.
        if (!res.headersSent) {
          res.statusCode = 500;
        }
        res.end();
      });
  });
  // Go http.Server timeouts: ReadHeaderTimeout 10s, IdleTimeout
  // 120s, and no ReadTimeout/WriteTimeout. headersTimeout is the
  // header-read deadline; keepAliveTimeout is the idle wait for the
  // next request. Node's requestTimeout defaults to 300s for the
  // whole request, which Go does not impose (a slow upload body is
  // bounded by the body-limit middleware, not the server), so it is
  // disabled to match; server.timeout (socket inactivity) already
  // defaults to 0, Go's no-WriteTimeout shape.
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 120_000;
  server.requestTimeout = 0;

  const address = `${env.bindAddress}:${env.port}`;
  server.on("error", (err) => {
    fatal(`Server failed to start: ${err.message}`);
  });
  // Bind before initialization completes so /hc answers from the
  // first probe; listen only fails the process on bind error, the
  // equivalent of Go's log.Fatalf around ListenAndServe.
  server.listen(Number(env.port), env.bindAddress);
  logLine(`Server is running on ${address}`);

  app.ready.then(
    () => logLine("✅ Server is ready to serve traffic."),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (app.isDraining()) {
        // Init failure racing a drain: the drain owns the exit
        // (code 0, D-8); a fatal here would race it. Log and let
        // shutdown finish; there is no root to clean up.
        logLine(`Initialization failed during drain: ${message}`);
        return;
      }
      // Go: migration failure is log.Fatalf, exit 1, and the lock
      // release lets a crash-looping pod retry on every boot.
      fatal(`🚨 [BUCKET] ${message}`);
    },
  );

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    const deadlineMs = options?.drainDeadlineMs ?? DRAIN_DEADLINE_MS;
    const deadlineAt = Date.now() + deadlineMs;
    const remainingMs = (): number => Math.max(0, deadlineAt - Date.now());
    closePromise = (async () => {
      // /ready flips first, then the listener stops accepting; the
      // two together drop the pod from rotation without cutting
      // in-flight work (D-8).
      app.beginDrain();
      const listenerClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      // Idle keep-alive sockets are not in-flight work; without
      // this they hold the listener open until keepAliveTimeout.
      server.closeIdleConnections();
      if (inFlight > 0) {
        await Promise.race([
          new Promise<void>((resolve) => drainWaiters.push(resolve)),
          new Promise<void>((resolve) =>
            setTimeout(resolve, remainingMs()),
          ),
        ]);
      }
      if (inFlight > 0) {
        // Deadline reached with work still running: abort the
        // request scopes and destroy the sockets so the listener
        // can finish closing. Detached scopes are not cancelled at
        // drain start, only bounded by this same deadline (D-8).
        for (const scope of requestScopes) scope.abort();
        server.closeAllConnections();
      }
      server.closeIdleConnections();
      await Promise.race([
        listenerClosed,
        new Promise<void>((resolve) => setTimeout(resolve, remainingMs())),
      ]);
      // Composition-root cleanup gets whatever of the deadline is
      // left; a hung cleanup does not extend the drain.
      await Promise.race([
        app.shutdown(),
        new Promise<void>((resolve) => setTimeout(resolve, remainingMs())),
      ]);
    })();
    return closePromise;
  };

  return { server, app, address, close };
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  const started = startServer();
  // D-8 signal wiring: first SIGTERM/SIGINT drains and exits 0, a
  // second exits immediately, also with code 0 (frozen in
  // interface-decisions.md section 7; Go's default SIGTERM death is 143,
  // part of the recorded D-8 divergence). One log line at drain start, one at
  // exit (through the same log wrapper as every other line; the
  // section 14 redaction wrapper ports with the logging middleware).
  let signals = 0;
  const onSignal = (signal: string): void => {
    signals++;
    if (signals > 1) {
      logLine(`Received second ${signal}, exiting immediately.`);
      process.exit(0);
    }
    logLine(
      `Received ${signal}, draining connections ` +
        `(deadline ${DRAIN_DEADLINE_MS / 1000}s).`,
    );
    started.close().then(
      () => {
        logLine("Shutdown complete.");
        process.exit(0);
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logLine(`Shutdown failed: ${message}`);
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
