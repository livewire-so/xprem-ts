// Supabase Edge Functions (Deno) entry point skeleton (stage 4).
// Thin by rule: platform wiring only, no domain logic. The
// boot/probe state machine is shared with every entry point
// (cmd/api/boot.ts); what belongs here is the Deno serve shape.
// node:* and npm: specifiers stay out of this path without a
// conformance proof per API (PORTING.md section 12).
//
// Until stage 5 wires the composition root, the handler stays in the
// Go boot state (/hc 200, /ready 503 with Retry-After: 15). How
// readiness is established in a function deployment with no
// long-lived boot phase is a hosted gate recorded in
// docs/porting/stage4-slice.md, not assumed here.

import { createApp, pendingCompositionRoot } from "./boot.ts";
import type { RequestContext } from "./boot.ts";

// Minimal local declaration of the Deno global this entry uses, so
// the file needs no Deno type package. The guard keeps the module
// importable outside Deno for conformance checks of the handler.
interface DenoServeInfo {
  remoteAddr: { hostname: string; port: number };
}

declare const Deno:
  | {
      serve(
        handler: (
          request: Request,
          info: DenoServeInfo,
        ) => Promise<Response>,
      ): unknown;
    }
  | undefined;

// Composition root placeholder, same contract as the Node entry:
// stage 5 wires config from the function environment, database and
// object-store platform implementations, services, and the router,
// in package dependency order. Scheduled work arrives through the
// platform scheduler (pg_cron or scheduled invocation) and
// dispatches through the same job definitions as every runtime; the
// queue behind it is the poll-only TS queue on the River tables
// (D-10, stage4-freeze.md section 9).
// TODO(port): wire composition root and cron dispatch (gap G-22)
const app = createApp(() => pendingCompositionRoot());

// Frozen context (stage4-freeze.md section 6): Deno.serve exposes
// the socket peer through the serve info, but no raw target or
// HTTP version, so those are null and decisions are
// platform-normalized on this runtime.
export const fetchHandler = (
  request: Request,
  info?: DenoServeInfo,
): Promise<Response> => {
  const peer = info?.remoteAddr;
  const context: RequestContext = {
    rawTarget: null,
    peerAddress:
      peer === undefined
        ? null
        : peer.hostname.includes(":")
          ? `[${peer.hostname}]:${peer.port}`
          : `${peer.hostname}:${peer.port}`,
    httpVersion: null,
  };
  return app.fetch(request, context);
};

if (typeof Deno !== "undefined") {
  Deno.serve(fetchHandler);
}
