// Cloudflare Workers entry point. Thin by rule: platform wiring
// only, no domain logic. The boot/probe state machine is shared
// with every entry point (cmd/api/boot.ts) and the composition
// root with every runtime (cmd/api/compose.ts); what belongs here
// is the Workers shape — fetch and scheduled handlers, bindings
// arriving through env, and waitUntil for work that must outlive
// the response.
//
// Runtime constraints (interface-decisions.md): no signals, so no drain
// (D-8); local cache only — CACHE_MODE=redis refuses at composition
// init and readiness never flips, never a silent local fallback
// (D-18); no filesystem, so local storage mode refuses (the
// dashboard needs none: its assets are embedded at build time and
// served from the bundle, as on every runtime); Postgres
// only through the HYPERDRIVE binding (D-4), absent which DB mode
// fails closed; schema migrations are the release job's step, not
// this isolate's (D-5); jobs are enqueue-only here and the
// scheduled handler runs one pollOnce cycle per cron trigger
// (D-10). Config strings arrive as env bindings; the first
// invocation's env builds the isolate's app (bindings do not change
// within an isolate).

import { systemClock } from "../../internal/types/clock.ts";
import { createWorkersPostgresDriverFactory } from "../../platform/workers/postgres.ts";
import { createApp } from "./boot.ts";
import type { App, RequestContext } from "./boot.ts";
import { composeApp, versionFromEnv } from "./compose.ts";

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

let app: App | null = null;

function ensureApp(env: WorkersEnv): App {
  if (app !== null) return app;
  const hyperdrive = env.HYPERDRIVE as
    | { connectionString?: unknown }
    | undefined;
  const lookup = (key: string): string => {
    const value = env[key];
    return typeof value === "string" ? value : "";
  };
  const created = createApp(() =>
    composeApp({
      env: lookup,
      loadDotenv: () => true,
      clock: systemClock,
      // XPREM_VERSION build stamp from bindings; absent keeps
      // "development".
      version: versionFromEnv(lookup),
      // No redisConnect: D-18 refusal for CACHE_MODE=redis here.
      postgresDriverFactory:
        hyperdrive !== undefined &&
        typeof hyperdrive.connectionString === "string"
          ? createWorkersPostgresDriverFactory({
              connectionString: hyperdrive.connectionString,
            })
          : null,
      jobsHost: "enqueue-only",
    }),
  );
  // Composition failure is permanent for this isolate: /hc stays
  // 200, /ready stays 503 (never-ready), and the cause is logged
  // once here instead of on every probe.
  created.ready.catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`composition failed, staying not-ready: ${message}`);
  });
  app = created;
  return app;
}

export default {
  fetch(
    request: Request,
    env: WorkersEnv,
    ctx: WorkersExecutionContext,
  ): Promise<Response> {
    const app = ensureApp(env);
    // Composition starts on the first invocation but outlives its
    // response (the boot handler answers /hc and 503s /ready while
    // it runs). Without waitUntil the runtime may freeze the
    // isolate as soon as that first response is sent, and
    // composition -- bucket migrations, the database probe -- never
    // progresses: /ready stays on the boot 503 shape until some
    // later request happens to keep the isolate busy long enough
    // (measured locally 2027-01-01). Registering the boot promise
    // on every fetch until ready also re-arms it if an earlier
    // invocation's waitUntil window expired mid-composition. The
    // rejection is already logged once in ensureApp; the caught
    // branch keeps waitUntil from reporting it again per request.
    if (!app.isReady()) {
      ctx.waitUntil(app.ready.catch(() => undefined));
    }
    // Frozen context (interface-decisions.md section 6): Workers exposes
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
      waitUntil: (promise) => ctx.waitUntil(promise),
    };
    return app.fetch(request, context);
  },

  // Cron trigger entry: one external-runner pollOnce cycle (D-10).
  // Job definitions are shared with every runtime; only the
  // executing host differs. A failed cycle is logged, not thrown
  // into the platform, so one bad tick does not mask the next.
  scheduled(
    controller: WorkersScheduledController,
    env: WorkersEnv,
    ctx: WorkersExecutionContext,
  ): void {
    void controller;
    ctx.waitUntil(
      ensureApp(env)
        .scheduled()
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`scheduled poll failed: ${message}`);
        }),
    );
  },
};
