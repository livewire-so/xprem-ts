// Bun entry point skeleton (stage 4). Thin by rule: platform wiring
// only, no domain logic. The boot/probe state machine is shared with
// every entry point (cmd/api/boot.ts); what belongs here is the Bun
// serve shape and PORT / BIND_TO_ADDRESS handling with the Go
// defaults (3000 / 0.0.0.0).
//
// Until stage 5 wires the composition root, the handler stays in the
// Go boot state (/hc 200, /ready 503 with Retry-After: 15) rather
// than claiming readiness with no migrations run and no router wired.

import { createApp, pendingCompositionRoot } from "./boot.ts";

// Minimal local declaration of the Bun global this entry uses, so the
// file needs no Bun type package and no Node-only API. Bun-specific
// optimizations that change observable behavior are forbidden behind
// this surface (PORTING.md section 12).
declare const Bun:
  | {
      serve(options: {
        port: number;
        hostname: string;
        fetch: (request: Request) => Promise<Response>;
      }): unknown;
    }
  | undefined;

// Composition root placeholder, same contract as the Node entry:
// stage 5 wires config, bucket migrations, dependencies, and the
// router in package dependency order. Signal wiring follows the
// Node entry: Go has no signal handling, and graceful drain is
// decision item D-8, not an entry-point invention.
// TODO(port): wire migrations, dependencies, and router (gap G-22)
const app = createApp(() => pendingCompositionRoot());

export const fetchHandler = (request: Request): Promise<Response> =>
  app.fetch(request);

if (typeof Bun !== "undefined") {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const hostname = process.env.BIND_TO_ADDRESS
    ? process.env.BIND_TO_ADDRESS
    : "0.0.0.0";
  Bun.serve({ port, hostname, fetch: fetchHandler });
  console.log(`Server is running on ${hostname}:${port}`);
}
