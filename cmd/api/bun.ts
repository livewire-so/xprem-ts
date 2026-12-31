// Bun entry point skeleton (stage 4). Thin by rule: platform wiring
// only, no domain logic. The boot/probe state machine is shared with
// every entry point (cmd/api/boot.ts); what belongs here is the Bun
// serve shape and PORT / BIND_TO_ADDRESS handling with the Go
// defaults (3000 / 0.0.0.0).
//
// Until stage 5 wires the composition root, the handler stays in the
// Go boot state (/hc 200, /ready 503 with Retry-After: 15) rather
// than claiming readiness with no migrations run and no router wired.
//
// Graceful shutdown mirrors the Node entry (D-8,
// docs/porting/stage4-freeze.md section 7): SIGTERM/SIGINT flips
// /ready to 503, stops accepting, drains in-flight handlers up to
// the fixed 25-second deadline, then force-stops and exits 0; a
// second signal exits immediately, also with code 0 (frozen in
// stage4-freeze.md section 7). No new env keys.

import {
  createApp,
  DRAIN_DEADLINE_MS,
  pendingCompositionRoot,
} from "./boot.ts";
import type { RequestContext } from "./boot.ts";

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
  on(signal: string, handler: () => void): void;
  exit(code: number): never;
};

// Composition root placeholder, same contract as the Node entry:
// stage 5 wires config, bucket migrations, dependencies, and the
// router in package dependency order.
// TODO(port): wire migrations, dependencies, and router (gap G-22)
const app = createApp(() => pendingCompositionRoot());

// Bun hands over an already-normalized Request: the raw target and
// HTTP version are not exposed, so both are null in the frozen
// context (stage4-freeze.md section 6) and probe/routing decisions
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
  app.fetch(request, requestContext(request, null));

// Go log default flags, same shape as the Node entry.
function logLine(message: string): void {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  const prefix =
    `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`${prefix} ${message}`);
}

// BIND_TO_ADDRESS must be an IP literal, as Go validates it; Bun
// would otherwise accept a hostname and silently change the bind
// semantics. (No node:net import: this entry stays Bun-global-only.)
function isIpLiteral(value: string): boolean {
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    return value.split(".").every((part) => Number(part) <= 255);
  }
  return value.includes(":") && /^[0-9a-fA-F:]+$/.test(value);
}

if (typeof Bun !== "undefined") {
  // .env: Bun loads .env files automatically before user code runs,
  // so the Go capture order (defaults computed from the pre-dotenv
  // environment, PORTING.md section 14) cannot be reproduced here;
  // a .env-only value is indistinguishable from a real env value.
  // Recorded divergence (stage4-freeze.md section 7); the Node
  // entry preserves the order.
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const hostname = process.env.BIND_TO_ADDRESS
    ? process.env.BIND_TO_ADDRESS
    : "0.0.0.0";
  if (!isIpLiteral(hostname)) {
    logLine("Invalid BIND_TO_ADDRESS set; must be a valid IP");
    process.exit(1);
  }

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
