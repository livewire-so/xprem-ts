// Node entry point skeleton (stage 4). Mirrors the startup shape of
// cmd/api/main.go: load environment, bind the port before running
// migrations so /hc answers from the first probe, swap in the real
// router when initialization completes, then block serving.
//
// What is wired: env loading with the Go capture order, PORT /
// BIND_TO_ADDRESS handling with Go defaults and failure messages, the
// boot probe handler and atomic swap (cmd/api/boot.ts), and the
// node:http adapter. What is not wired yet: config validation,
// metrics init, bucket migrations, dependency construction, and the
// router. Until stage 5 wires those through the composition root
// below, the process stays in the Go boot state (/hc 200, /ready 503
// with Retry-After: 15) rather than claiming readiness it has not
// earned. See docs/porting/stage4-slice.md for the evidence level.

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { systemClock } from "../../internal/types/clock.ts";
import type { Clock } from "../../internal/types/clock.ts";
import { createApp, pendingCompositionRoot } from "./boot.ts";
import type { App, CompositionRoot } from "./boot.ts";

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
}

// loadEnv mirrors config.LoadConfig's environment step plus the
// GetPort/GetBindAddress reads main performs. Full config validation
// (storage mode, BASE_URL, JWT_SECRET, numeric keys) belongs to the
// config package port and is not duplicated here.
// TODO(port): call config init with preDotenvEnv, then LoadConfig
// validation, in Go init order (gap G-22)
export function loadEnv(): LoadedEnv {
  const preDotenvEnv = { ...process.env };
  try {
    process.loadEnvFile();
    // godotenv never overrides real environment variables; restore
    // every pre-existing value so the same holds here regardless of
    // loader semantics.
    for (const [key, value] of Object.entries(preDotenvEnv)) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
  } catch {
    logLine(
      "No .env file found, continuing with runtime environment variables.",
    );
  }

  const port = process.env.PORT ? process.env.PORT : "3000";
  const bindAddress = process.env.BIND_TO_ADDRESS
    ? process.env.BIND_TO_ADDRESS
    : "0.0.0.0";
  if (isIP(bindAddress) === 0) {
    fatal("Invalid BIND_TO_ADDRESS set; must be a valid IP");
  }
  return { port, bindAddress, preDotenvEnv };
}

// Composition root placeholder. Stage 5 replaces the body with the
// Go sequence in package dependency order: config init and metrics,
// bucket migrations under their lock, dependency construction
// (database, object store, cache, key store, services), router
// construction, and the cleanup Go defers. The injected clock is the
// section 8 contract; mirrored code receives it from here, never
// reads a clock source directly.
// TODO(port): wire migrations, dependencies, and router (gap G-22)
function initDependencies(
  env: LoadedEnv,
  clock: Clock,
): Promise<CompositionRoot> {
  void env;
  void clock;
  return pendingCompositionRoot();
}

function toRequest(req: IncomingMessage, bindAddress: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        headers.append(name, entry);
      }
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const method = req.method ?? "GET";
  const url = `http://${bindAddress}${req.url ?? "/"}`;
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  // Stream the body through; buffering whole uploads at the entry
  // point would break the bounded-memory rule (PORTING.md section 15).
  const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
  const init = { method, headers, body, duplex: "half" };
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
    response.body as ReadableStream<Uint8Array>,
  );
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

export interface StartedServer {
  server: Server;
  app: App;
  address: string;
  // Programmatic shutdown: stop accepting, drain the listener, run
  // composition-root cleanup. Deliberately not wired to signals: Go
  // has no signal handling at the pin and SIGTERM kills without
  // graceful drain, so adding drain changes observable behavior
  // (an in-flight publish completing instead of dying). Whether to
  // add it as an intentional difference is decision item D-8 and
  // must not be decided here (PORTING.md section 14).
  // TODO(port): wire SIGTERM/SIGINT to close() only if D-8 decides
  // graceful drain (PORTING D-8)
  close: () => Promise<void>;
}

export function startServer(options?: {
  env?: LoadedEnv;
  clock?: Clock;
  init?: (env: LoadedEnv, clock: Clock) => Promise<CompositionRoot>;
}): StartedServer {
  const env = options?.env ?? loadEnv();
  const clock = options?.clock ?? systemClock;
  const init = options?.init ?? initDependencies;
  const app = createApp(() => init(env, clock));

  const server = createServer((req, res) => {
    app
      .fetch(toRequest(req, env.bindAddress))
      .then((response) => writeResponse(res, response))
      .catch(() => {
        // The Go logging middleware recovers handler panics; that
        // recovery boundary ports with the middleware. Until then a
        // handler throw must still not hang the socket.
        if (!res.headersSent) {
          res.statusCode = 500;
        }
        res.end();
      });
  });
  // Go http.Server timeouts: ReadHeaderTimeout 10s, IdleTimeout 120s.
  // headersTimeout is the header-read deadline; keepAliveTimeout is
  // the idle wait for the next request on a kept-alive connection.
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 120_000;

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
      // Go: migration failure is log.Fatalf, exit 1, and the lock
      // release lets a crash-looping pod retry on every boot.
      const message = err instanceof Error ? err.message : String(err);
      fatal(`🚨 [BUCKET] ${message}`);
    },
  );

  return {
    server,
    app,
    address,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          app.shutdown().then(resolve, reject);
        });
      }),
  };
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  startServer();
}
