// Shared boot/probe state machine for every entry point in this
// directory (PORTING.md section 14). Web-standard APIs only: the Node
// entry adapts node:http to this shape, the edge entries hand it the
// platform Request directly. No domain logic lives here; the real
// router arrives through the composition root the entry point wires.
//
// Startup ordering is contractual, mirroring cmd/api/main.go: the port
// binds (or the fetch handler registers) and /hc answers 200 while
// bucket migrations run, so the orchestrator does not kill a pod in
// the middle of a long migration. /ready is deliberately not served
// in that state: it falls into the catch-all and answers 503 with
// Retry-After: 15, which drops the pod from the Service endpoints
// without killing it, so nothing is served from a half-migrated
// bucket. Every other request gets that same 503. Once initialization
// completes, the handler swaps atomically to the real router, where
// /ready answers 200 like /hc (internal/router/routes_infra.go).

export type FetchHandler = (request: Request) => Promise<Response>;

// What the composition root hands back once dependencies are built:
// the real router as a fetch handler, plus the cleanup the Go main
// defers. This shape is entry-point-local skeleton wiring, not a
// frozen domain contract; the router implementation choice is
// decision item D-6 and may reshape how the router is constructed,
// not the probe semantics above.
export interface CompositionRoot {
  handler: FetchHandler;
  cleanup: () => Promise<void>;
}

export interface App {
  fetch: FetchHandler;
  // Resolves after the handler swap; rejects if initialization fails.
  // Entry points decide what failure means on their runtime (the Node
  // entry exits, matching Go log.Fatalf on migration failure).
  ready: Promise<void>;
  isReady: () => boolean;
  // Runs the composition root cleanup if initialization completed.
  // Signal wiring is decision item D-8; see cmd/api/main.ts.
  shutdown: () => Promise<void>;
}

const BOOT_BODY = "storage migration in progress, updates are on hold\n";

function bootHandler(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname === "/hc") {
    return new Response(null, { status: 200 });
  }
  // Go http.Error shape: text/plain body with trailing newline,
  // X-Content-Type-Options: nosniff, plus the Retry-After the boot
  // handler sets before delegating.
  return new Response(BOOT_BODY, {
    status: 503,
    headers: {
      "Retry-After": "15",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// createApp starts initialization immediately and serves the boot
// handler until it resolves, then swaps. The swap is a single
// reference assignment, the equivalent of Go's atomic.Pointer store:
// a request in flight keeps the handler it started with.
export function createApp(
  initDependencies: () => Promise<CompositionRoot>,
): App {
  let root: CompositionRoot | null = null;
  const ready = initDependencies().then((resolved) => {
    root = resolved;
  });
  // The rejection is the caller's to handle through `ready`; this
  // branch only keeps a runtime that never awaits it from reporting
  // an unhandled rejection before the entry point can log the cause.
  ready.catch(() => undefined);

  return {
    fetch(request: Request): Promise<Response> {
      if (root === null) {
        return Promise.resolve(bootHandler(request));
      }
      return root.handler(request);
    },
    ready,
    isReady: () => root !== null,
    async shutdown(): Promise<void> {
      if (root !== null) {
        await root.cleanup();
      }
    },
  };
}

// Placeholder composition root for the stage-4 skeleton: never
// resolves, so the entry point stays in the Go boot probe state
// (/hc 200, /ready 503) instead of claiming readiness with no
// migrations run and no router wired. Stage 5 replaces this with the
// real initialization sequence (config, bucket migrations, dependency
// construction, router) in package dependency order; see
// docs/porting/stage4-slice.md.
export function pendingCompositionRoot(): Promise<CompositionRoot> {
  return new Promise<CompositionRoot>(() => undefined);
}
