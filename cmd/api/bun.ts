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
// second signal exits immediately. No new env keys.

import {
  createApp,
  DRAIN_DEADLINE_MS,
  pendingCompositionRoot,
} from "./boot.ts";

// Minimal local declarations of the Bun and process globals this
// entry uses, so the file needs no Bun/Node type package.
// Bun-specific optimizations that change observable behavior are
// forbidden behind this surface (PORTING.md section 12).
declare const Bun:
  | {
      serve(options: {
        port: number;
        hostname: string;
        fetch: (request: Request) => Promise<Response>;
      }): {
        // stop(false) stops accepting and lets active connections
        // finish; stop(true) force-closes them.
        stop(closeActiveConnections?: boolean): Promise<void>;
      };
    }
  | undefined;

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

export const fetchHandler = (request: Request): Promise<Response> =>
  app.fetch(request);

if (typeof Bun !== "undefined") {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const hostname = process.env.BIND_TO_ADDRESS
    ? process.env.BIND_TO_ADDRESS
    : "0.0.0.0";

  // In-flight tracking for the D-8 drain, same contract as the Node
  // entry: a request counts from dispatch until its handler settles.
  let inFlight = 0;
  let drainWaiters: Array<() => void> = [];
  const server = Bun.serve({
    port,
    hostname,
    fetch: async (request: Request): Promise<Response> => {
      inFlight++;
      try {
        return await app.fetch(request);
      } finally {
        inFlight--;
        if (inFlight === 0) {
          const waiters = drainWaiters;
          drainWaiters = [];
          for (const wake of waiters) wake();
        }
      }
    },
  });
  console.log(`Server is running on ${hostname}:${port}`);

  let signals = 0;
  const onSignal = (signal: string): void => {
    signals++;
    if (signals > 1) {
      console.log(`Received second ${signal}, exiting immediately.`);
      process.exit(0);
    }
    console.log(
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
      console.log("Shutdown complete.");
      process.exit(0);
    })();
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
