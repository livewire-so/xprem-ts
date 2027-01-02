// Supabase Edge Functions (Deno) entry point. Thin by rule:
// platform wiring only, no domain logic. The boot/probe state
// machine is shared with every entry point (cmd/api/boot.ts) and
// the composition root with every runtime (cmd/api/compose.ts);
// what belongs here is the Deno serve shape. node:* and npm:
// specifiers stay out of this path without a conformance proof per
// API (PORTING.md section 12).
//
// Runtime constraints (interface-decisions.md): no signals, so no drain
// (D-8); local cache only — CACHE_MODE=redis refuses at composition
// init and readiness never flips, never a silent local fallback
// (D-18); no persistent filesystem, so local storage mode refuses
// (the dashboard needs none: its assets are embedded at build time
// and served from the bundle, as on every runtime); Postgres through
// the deno-postgres driver behind the frozen executor interface
// (D-4); schema migrations are the release job's step (D-5); jobs
// are enqueue-only and scheduledHandler runs one pollOnce cycle
// per platform-scheduled invocation (D-10). There is no standard
// header distinguishing a pg_cron HTTP call from user traffic, so
// HTTP cron to the fetch URL is not dispatched; the scheduler must
// invoke scheduledHandler (recorded in the stage-6 composition
// amendment), and no hosted scheduler can do that today, so
// periodic execution is unwired on this runtime (see
// platform/supabase-edge/config.toml.example). Supervised
// background work rides EdgeRuntime.waitUntil when present.

import { systemClock } from "../../internal/types/clock.ts";
import { createSupabaseEdgePostgresDriverFactory } from "../../platform/supabase-edge/postgres.ts";
import { createApp } from "./boot.ts";
import type { App, RequestContext } from "./boot.ts";
import { composeApp, versionFromEnv } from "./compose.ts";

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
      env: { get(key: string): string | undefined };
    }
  | undefined;

// Supabase Edge Functions expose EdgeRuntime.waitUntil for work
// that must outlive the response (the Workers ctx.waitUntil
// analogue). It is absent under plain Deno (local conformance),
// where the process outlives the request anyway.
declare const EdgeRuntime:
  | { waitUntil(promise: Promise<unknown>): void }
  | undefined;

let app: App | null = null;

function ensureApp(): App {
  if (app !== null) return app;
  const created = createApp(() =>
    composeApp({
      env: (key) =>
        typeof Deno !== "undefined" ? (Deno.env.get(key) ?? "") : "",
      loadDotenv: () => true,
      clock: systemClock,
      // XPREM_VERSION build stamp; absent keeps "development".
      version: versionFromEnv((key) =>
        typeof Deno !== "undefined" ? (Deno.env.get(key) ?? "") : "",
      ),
      // No redisConnect: D-18 refusal for CACHE_MODE=redis here.
      postgresDriverFactory: createSupabaseEdgePostgresDriverFactory(),
      jobsHost: "enqueue-only",
    }),
  );
  // Composition failure is permanent for this isolate: /hc stays
  // 200, /ready stays 503 (never-ready), cause logged once.
  created.ready.catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`composition failed, staying not-ready: ${message}`);
  });
  app = created;
  return app;
}

// Frozen context (interface-decisions.md section 6): Deno.serve exposes
// the socket peer through the serve info, but no raw target or
// HTTP version, so those are null and decisions are
// platform-normalized on this runtime.
export const fetchHandler = (
  request: Request,
  info?: DenoServeInfo,
): Promise<Response> => {
  const app = ensureApp();
  // Same boot contract as the Workers entry: composition outlives
  // the first response, so register it with EdgeRuntime.waitUntil
  // or the isolate may freeze mid-composition and /ready never
  // flips. Absent EdgeRuntime (plain Deno) the process outlives
  // the request anyway.
  if (!app.isReady() && typeof EdgeRuntime !== "undefined") {
    EdgeRuntime.waitUntil(app.ready.catch(() => undefined));
  }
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
    waitUntil:
      typeof EdgeRuntime !== "undefined"
        ? (promise) => EdgeRuntime.waitUntil(promise)
        : null,
  };
  return app.fetch(request, context);
};

// One external-runner pollOnce cycle for the platform scheduler
// (D-10); see the header for why this is an export, not an HTTP
// dispatch.
export const scheduledHandler = (): Promise<void> =>
  ensureApp().scheduled();

if (typeof Deno !== "undefined") {
  Deno.serve(fetchHandler);
}
