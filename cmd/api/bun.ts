// Bun entry point. Thin by rule: platform wiring only, no domain
// logic. The boot/probe state machine is shared with every entry
// point (cmd/api/boot.ts) and the composition root with every
// runtime (cmd/api/compose.ts); what belongs here is the Bun serve
// shape and this runtime's platform pieces: process env, the Redis
// socket adapter (D-18: redis and Sentinel are live here), the
// Postgres driver factory, boot-time schema and River migrations
// through the Node-compat filesystem surface (Go parity), and the
// in-process jobs host.
//
// Graceful shutdown mirrors the Node entry (D-8,
// docs/porting/interface-decisions.md section 7): SIGTERM/SIGINT flips
// /ready to 503, stops accepting, drains in-flight handlers up to
// the fixed 25-second deadline, then force-stops and exits 0; a
// second signal exits immediately, also with code 0. No new env
// keys.

import { getBindAddress, getPort } from "../../config/config.ts";
import { systemClock } from "../../internal/types/clock.ts";
import { PortError } from "../../internal/types/errors.ts";
import {
  nodeDashboardAssets,
  nodeLocalFileSystem,
  nodeMigrationFs,
  nodeReadFile,
  nodeReadFileOrNull,
} from "../../platform/bun/localFs.ts";
import { createBunPostgresDriverFactory } from "../../platform/bun/postgres.ts";
import { connectRedisSocket } from "../../platform/bun/redisSocket.ts";
// Schema migrations read the SQL units through node:fs, which Bun
// provides on its Node-compatibility surface (platform/node-compat/,
// stage-6 conformance item, like the pg driver and the local
// filesystem above).
import { runNodeDbMigrations } from "../../platform/bun/migrations.ts";
import { createApp, DRAIN_DEADLINE_MS } from "./boot.ts";
import type { App, RequestContext } from "./boot.ts";
import {
  composeApp,
  dashboardDistPath,
  initConfigPhase,
  versionFromEnv,
} from "./compose.ts";
import type { ComposeDeps } from "./compose.ts";

// Minimal local declarations of the Bun and process globals this
// entry uses, so the file needs no Bun/Node type package.
// Bun-specific optimizations that change observable behavior are
// forbidden behind this surface (PORTING.md section 12).
declare const Bun:
  | {
      serve(options: {
        port: number;
        hostname: string;
        fetch: (
          request: Request,
          server: BunServer,
        ) => Promise<Response>;
      }): BunServer;
    }
  | undefined;

interface BunServer {
  // stop(false) stops accepting and lets active connections
  // finish; stop(true) force-closes them.
  stop(closeActiveConnections?: boolean): Promise<void>;
  // Socket peer of a request, or null when unavailable.
  requestIP(request: Request): { address: string; port: number } | null;
}

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
  cwd(): string;
  on(signal: string, handler: () => void): void;
  exit(code: number): never;
};

// This entry point's platform wiring for the shared composition
// root. .env: Bun loads .env files automatically before user code
// runs, so the Go capture order (defaults computed from the
// pre-dotenv environment, PORTING.md section 14) cannot be
// reproduced here; a .env-only value is indistinguishable from a
// real env value and loadDotenv is a no-op. Recorded divergence
// (interface-decisions.md section 7); the Node entry preserves the order.
function bunComposeDeps(): ComposeDeps {
  return {
    env: (key) => process.env[key] ?? "",
    loadDotenv: () => true,
    exit: (code) => process.exit(code),
    clock: systemClock,
    // XPREM_VERSION build stamp; absent keeps "development".
    version: versionFromEnv((key) => process.env[key] ?? ""),
    redisConnect: connectRedisSocket,
    redisSentinelAllowed: true,
    postgresDriverFactory: createBunPostgresDriverFactory(),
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

// Created on first use so importing this module outside Bun (type
// and conformance checks) runs no config validation; under Bun the
// serve block below creates it after the config phase.
let app: App | null = null;
function ensureApp(): App {
  app ??= createApp(() => composeApp(bunComposeDeps()));
  return app;
}

// Bun hands over an already-normalized Request: the raw target and
// HTTP version are not exposed, so both are null in the frozen
// context (interface-decisions.md section 6) and probe/routing decisions
// are platform-normalized on this runtime. The socket peer is
// available through server.requestIP.
function requestContext(
  request: Request,
  server: BunServer | null,
): RequestContext {
  const peer = server?.requestIP(request) ?? null;
  return {
    rawTarget: null,
    peerAddress:
      peer === null
        ? null
        : peer.address.includes(":")
          ? `[${peer.address}]:${peer.port}`
          : `${peer.address}:${peer.port}`,
    httpVersion: null,
  };
}

export const fetchHandler = (request: Request): Promise<Response> =>
  ensureApp().fetch(request, requestContext(request, null));

// Go log default flags, same shape as the Node entry.
function logLine(message: string): void {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  const prefix =
    `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`${prefix} ${message}`);
}

if (typeof Bun !== "undefined") {
  // Go init() order: config validation (fail-fast, exit through the
  // injected exit) before the port binds.
  initConfigPhase(bunComposeDeps());
  const port = Number(getPort());
  const hostname = getBindAddress();
  const app = ensureApp();

  // In-flight tracking for the D-8 drain: a request counts from
  // dispatch until its response body has fully streamed (or the
  // client disconnects, which fires request.signal), not merely
  // until the handler returns a Response - a streaming manifest or
  // download is still in-flight work the drain must not cut.
  let inFlight = 0;
  let drainWaiters: Array<() => void> = [];
  const settleOne = (): void => {
    inFlight--;
    if (inFlight === 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const wake of waiters) wake();
    }
  };
  const trackBody = (response: Response): Response => {
    if (response.body === null) {
      settleOne();
      return response;
    }
    let settled = false;
    const settle = (): void => {
      if (!settled) {
        settled = true;
        settleOne();
      }
    };
    // Pull-based passthrough: settles on body completion, error,
    // or client disconnect (cancel), and never reads ahead of the
    // client's pull, so streaming stays bounded-memory.
    const reader = response.body.getReader();
    const tracked = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            settle();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          settle();
          controller.error(err);
        }
      },
      cancel(reason) {
        settle();
        return reader.cancel(reason);
      },
    });
    return new Response(tracked, response);
  };
  const server = Bun.serve({
    port,
    hostname,
    fetch: async (
      request: Request,
      bunServer: BunServer,
    ): Promise<Response> => {
      inFlight++;
      try {
        const response = await app.fetch(
          request,
          requestContext(request, bunServer),
        );
        return trackBody(response);
      } catch (err) {
        settleOne();
        throw err;
      }
    },
  });
  logLine(`Server is running on ${hostname}:${port}`);
  app.ready.then(
    () => logLine("✅ Server is ready to serve traffic."),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (app.isDraining()) {
        logLine(`Initialization failed during drain: ${message}`);
        return;
      }
      logLine(`🚨 [BUCKET] ${message}`);
      process.exit(1);
    },
  );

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
    void (async (): Promise<void> => {
      const deadlineAt = Date.now() + DRAIN_DEADLINE_MS;
      const remainingMs = (): number =>
        Math.max(0, deadlineAt - Date.now());
      app.beginDrain();
      // Stop accepting; do not await yet - active connections are
      // what the drain below waits for.
      const stopped = server.stop(false).catch(() => undefined);
      if (inFlight > 0) {
        await Promise.race([
          new Promise<void>((resolve) => drainWaiters.push(resolve)),
          new Promise<void>((resolve) =>
            setTimeout(resolve, remainingMs()),
          ),
        ]);
      }
      if (inFlight > 0) {
        // Deadline reached with work still running: force-close.
        await server.stop(true).catch(() => undefined);
      }
      await Promise.race([
        stopped,
        new Promise<void>((resolve) =>
          setTimeout(resolve, remainingMs()),
        ),
      ]);
      await Promise.race([
        app.shutdown(),
        new Promise<void>((resolve) =>
          setTimeout(resolve, remainingMs()),
        ),
      ]);
      logLine("Shutdown complete.");
      process.exit(0);
    })();
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
