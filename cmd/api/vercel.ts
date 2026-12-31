// Vercel entry point skeleton (stage 4). Thin by rule: platform
// wiring only, no domain logic. Vercel is a Node-function target in
// the runtime matrix (docs/porting/compatibility.md), so this entry
// exports the shared boot/probe handler in web-standard fetch form
// and declares the Node runtime; edge-runtime-only assumptions do
// not belong in this path (PORTING.md section 12).
//
// Until stage 5 wires the composition root, the handler stays in the
// Go boot state (/hc 200, /ready 503 with Retry-After: 15). How
// readiness is established in a function deployment with no
// long-lived boot phase is a hosted gate recorded in
// docs/porting/stage4-slice.md, not assumed here.

import { createApp, pendingCompositionRoot } from "./boot.ts";
import type { RequestContext } from "./boot.ts";

export const config = { runtime: "nodejs" };

// Composition root placeholder, same contract as the Node entry:
// stage 5 wires config from the function environment, database and
// object-store platform implementations, services, and the router,
// in package dependency order. Cron arrives as an HTTP invocation
// from the platform scheduler and dispatches through the same job
// definitions as every runtime; the queue replacement behind it is
// the poll-only TS queue on the River tables (D-10, stage4-freeze.md
// section 9).
// TODO(port): wire composition root and cron dispatch (gap G-22)
const app = createApp(() => pendingCompositionRoot());

export default function handler(request: Request): Promise<Response> {
  // Frozen context (stage4-freeze.md section 6): Vercel exposes no
  // raw target or HTTP version to the fetch handler, so both are
  // null. x-forwarded-for is set by the platform edge; its first
  // entry is the client IP (no port). It is trusted only because
  // the platform overwrites it - the same header from any other
  // deployment shape must not be read as the peer.
  const forwarded = request.headers.get("x-forwarded-for");
  const context: RequestContext = {
    rawTarget: null,
    peerAddress:
      forwarded === null ? null : forwarded.split(",")[0].trim() || null,
    httpVersion: null,
  };
  return app.fetch(request, context);
}
