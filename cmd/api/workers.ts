// Cloudflare Workers entry point skeleton (stage 4). Thin by rule:
// platform wiring only, no domain logic. The boot/probe state machine
// is shared with every entry point (cmd/api/boot.ts); what belongs
// here is the Workers shape — fetch and scheduled handlers, bindings
// arriving through env, and waitUntil for work that must outlive the
// response.
//
// Until stage 5 wires the composition root, the handler stays in the
// Go boot state (/hc 200, /ready 503 with Retry-After: 15). Edge
// entry points reproduce the probe semantics or record the
// difference (PORTING.md section 14); this one reproduces them.

import { createApp, pendingCompositionRoot } from "./boot.ts";
import type { RequestContext } from "./boot.ts";

// Binding shapes are declared locally and minimally until the
// platform implementations land (platform/README.md). The Postgres
// driver behind the database binding is decided (D-4,
// stage4-freeze.md section 4: node-postgres via Hyperdrive); the
// executor interface lands with the platform implementation.
export interface WorkersEnv {
  [key: string]: unknown;
}

export interface WorkersExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkersScheduledController {
  cron: string;
  scheduledTime: number;
}

// Composition root placeholder, same contract as the Node entry:
// stage 5 wires config from env bindings, database and object-store
// platform implementations, services, and the router, in package
// dependency order. There is no bucket-migration boot phase on
// Workers; how readiness is established without one is recorded in
// docs/porting/stage4-slice.md as a hosted gate, not assumed here.
// TODO(port): wire composition root from bindings (gap G-22)
const app = createApp(() => pendingCompositionRoot());

export default {
  fetch(
    request: Request,
    env: WorkersEnv,
    ctx: WorkersExecutionContext,
  ): Promise<Response> {
    void env;
    void ctx;
    // Frozen context (stage4-freeze.md section 6): Workers exposes
    // no raw target, so rawTarget is null and decisions are
    // platform-normalized. cf-connecting-ip is set and overwritten
    // by Cloudflare itself (not client-spoofable) and carries the
    // client IP without a port; request.cf.httpProtocol is the
    // negotiated protocol ("HTTP/2") when present.
    const cf = (request as Request & { cf?: { httpProtocol?: string } }).cf;
    const context: RequestContext = {
      rawTarget: null,
      peerAddress: request.headers.get("cf-connecting-ip"),
      httpVersion: cf?.httpProtocol ?? null,
    };
    return app.fetch(request, context);
  },

  // Cron trigger entry. Job definitions are shared with every
  // runtime; only the executing host differs. The queue behind this
  // hook is the poll-only TS queue on the River tables (D-10,
  // stage4-freeze.md section 9).
  // TODO(port): dispatch scheduled jobs (PORTING D-10)
  scheduled(
    controller: WorkersScheduledController,
    env: WorkersEnv,
    ctx: WorkersExecutionContext,
  ): void {
    void controller;
    void env;
    void ctx;
  },
};
