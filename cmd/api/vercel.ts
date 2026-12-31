// Vercel entry point. Thin by rule: platform wiring only, no
// domain logic. Vercel is a Node-function target in the runtime
// matrix (docs/porting/compatibility.md), so this entry exports
// the shared boot/probe handler in web-standard fetch form and
// declares the Node runtime; edge-runtime-only assumptions do not
// belong in this path (PORTING.md section 12). The composition
// root is shared with every runtime (cmd/api/compose.ts).
//
// Runtime constraints (stage4-freeze.md): no signals, so no drain
// (D-8); Redis is live but Sentinel is not — CACHE_MODE=
// redis-sentinel refuses at composition init, never a silent local
// fallback (D-18); no persistent filesystem, so local storage mode
// refuses and dashboard assets are not served from here; schema
// migrations are the release job's step (D-5); jobs are
// enqueue-only and platform cron runs one pollOnce cycle per
// invocation (D-10). Cron arrives as an HTTP invocation carrying
// the platform-set x-vercel-cron header; when the operator sets
// CRON_SECRET (the platform convention, read here as platform
// surface, not app config), Vercel sends it as a bearer token and
// it is required to match.

import { systemClock } from "../../internal/types/clock.ts";
import { connectRedisSocket } from "../../platform/node/redisSocket.ts";
import { createVercelPostgresDriverFactory } from "../../platform/vercel/postgres.ts";
import { createApp } from "./boot.ts";
import type { App, RequestContext } from "./boot.ts";
import { composeApp } from "./compose.ts";

export const config = { runtime: "nodejs" };

declare const process: {
  env: Record<string, string | undefined>;
};

let app: App | null = null;

function ensureApp(): App {
  if (app !== null) return app;
  const created = createApp(() =>
    composeApp({
      env: (key) => process.env[key] ?? "",
      loadDotenv: () => true,
      clock: systemClock,
      redisConnect: connectRedisSocket,
      redisSentinelAllowed: false,
      postgresDriverFactory: createVercelPostgresDriverFactory(),
      jobsHost: "enqueue-only",
    }),
  );
  // Composition failure is permanent for this instance: /hc stays
  // 200, /ready stays 503 (never-ready), cause logged once.
  created.ready.catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`composition failed, staying not-ready: ${message}`);
  });
  app = created;
  return app;
}

export default function handler(request: Request): Promise<Response> {
  const app = ensureApp();
  if (request.headers.get("x-vercel-cron") !== null) {
    const secret = process.env.CRON_SECRET ?? "";
    if (
      secret !== "" &&
      request.headers.get("authorization") !== `Bearer ${secret}`
    ) {
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    return app.scheduled().then(
      () => new Response(null, { status: 200 }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`scheduled poll failed: ${message}`);
        return new Response(null, { status: 500 });
      },
    );
  }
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
