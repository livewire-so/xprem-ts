// Vercel entry point. Thin by rule: platform wiring only, no
// domain logic. Vercel is a Node-function target in the runtime
// matrix (docs/porting/compatibility.md), so this entry exports
// the shared boot/probe handler in web-standard fetch form and
// declares the Node runtime; edge-runtime-only assumptions do not
// belong in this path (PORTING.md section 12). The composition
// root is shared with every runtime (cmd/api/compose.ts).
//
// Runtime constraints (interface-decisions.md): no signals, so no drain
// (D-8); Redis is live but Sentinel is not — CACHE_MODE=
// redis-sentinel refuses at composition init, never a silent local
// fallback (D-18); no persistent filesystem, so local storage mode
// refuses (the dashboard needs none: its assets are embedded at
// build time and served from the bundle, as on every runtime);
// schema
// migrations are the release job's step (D-5); jobs are
// enqueue-only and platform cron runs one pollOnce cycle per
// invocation (D-10), waiting for the jobs it starts. Cron arrives
// as an HTTP invocation carrying the platform-set x-vercel-cron
// header, but that header alone authenticates nothing: anyone can
// send it. CRON_SECRET (the platform convention, read here as
// platform surface, not app config) is therefore required —
// Vercel sends it as a bearer token, compared in constant time,
// and with no secret configured the cron path refuses outright
// (fail-closed) instead of running unauthenticated. Operators
// must set CRON_SECRET in project settings; see
// platform/vercel/vercel.json.example.
//
// waitUntil is not wired on this runtime: the platform exposes it
// only through the @vercel/functions package, which is not a
// dependency of this build. Supervised background work (manifest
// telemetry, audit events) therefore races function freeze after
// the response and may be cut; it is best-effort here, never
// load-bearing. The cron path does not depend on it because the
// scheduled cycle awaits its jobs before responding.

import { utf8Bytes } from "../../internal/gostd/strings.ts";
import { systemClock } from "../../internal/types/clock.ts";
import { connectRedisSocket } from "../../platform/vercel/redisSocket.ts";
import { createVercelPostgresDriverFactory } from "../../platform/vercel/postgres.ts";
import { createApp } from "./boot.ts";
import type { App, RequestContext } from "./boot.ts";
import { composeApp, versionFromEnv } from "./compose.ts";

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
      // XPREM_VERSION build stamp; absent keeps "development".
      version: versionFromEnv((key) => process.env[key] ?? ""),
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

// cronAuthorized decides the cron dispatch: fail-closed without a
// configured secret, constant-time bearer comparison with one.
// The comparison walks the longer input so neither length nor
// first-mismatch position leaks through timing.
export function cronAuthorized(
  authorization: string | null,
  secret: string,
): boolean {
  if (secret === "" || authorization === null) return false;
  let given: Uint8Array;
  let expected: Uint8Array;
  try {
    given = utf8Bytes(authorization);
    expected = utf8Bytes(`Bearer ${secret}`);
  } catch {
    // A lone surrogate has no UTF-8 form; it cannot be the secret.
    return false;
  }
  let diff = given.length ^ expected.length;
  const length = Math.max(given.length, expected.length);
  for (let i = 0; i < length; i++) {
    diff |= (given[i] ?? 0) ^ (expected[i] ?? 0);
  }
  return diff === 0;
}

export default function handler(request: Request): Promise<Response> {
  if (request.headers.get("x-vercel-cron") !== null) {
    // Authenticate before ensureApp: an unauthenticated cron-shaped
    // request must not even trigger composition.
    const secret = process.env.CRON_SECRET ?? "";
    if (!cronAuthorized(request.headers.get("authorization"), secret)) {
      if (secret === "") {
        console.error(
          "cron invocation refused: CRON_SECRET is not set (fail-closed)",
        );
      }
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    return ensureApp().scheduled().then(
      () => new Response(null, { status: 200 }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`scheduled poll failed: ${message}`);
        return new Response(null, { status: 500 });
      },
    );
  }
  // Frozen context (interface-decisions.md section 6): Vercel exposes no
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
  return ensureApp().fetch(request, context);
}
