// Shared boot/probe state machine for every entry point in this
// directory (PORTING.md section 14). Web-standard APIs only: the Node
// entry adapts node:http to this shape, the edge entries hand it the
// platform Request directly. No domain logic lives here; the real
// router arrives through the composition root the entry point wires.
//
// Startup ordering is contractual, mirroring cmd/api/main.go: the port
// binds (or the fetch handler registers) and /hc answers 200 while
// bucket migrations run. /ready is deliberately not served in that
// state: it falls into the catch-all and answers 503 with
// Retry-After: 15. Once initialization completes, the handler swaps
// atomically to the real router, where /ready answers 200 like /hc.
//
// Drain (D-8, docs/porting/interface-decisions.md section 7): beginDrain()
// flips the app back to the boot probe shape while the Node/Bun entry
// point stops accepting connections and lets in-flight handlers
// finish inside the fixed drain deadline. Edge entry points never
// call beginDrain (no signals there).

// Frozen entry-point request context (interface-decisions.md section 6).
// Fetch Request.url is normalized by the platform (dot segments
// resolved, absolute-form rewritten), so the values Go reads off
// http.Request that normalization would destroy travel explicitly:
// - rawTarget: request target exactly as it arrived (origin-form
//   "/./hc?x=1", absolute-form, or "*" for OPTIONS *), Go's
//   r.RequestURI. null when the platform does not expose it
//   (Bun/Workers/Vercel/Supabase Edge); consumers must then treat
//   decisions as platform-normalized, a recorded divergence, never
//   reconstruct a "raw" target from Request.url.
// - peerAddress: Go's r.RemoteAddr form "ip:port" (IPv6 bracketed)
//   when the socket peer is exposed; edge platforms exposing only a
//   client IP pass the bare IP; null when neither is available. It
//   is never a client-spoofable forwarding header, except where the
//   platform itself sets/overwrites that header (Workers
//   cf-connecting-ip, Vercel x-forwarded-for), documented at the
//   wiring site.
// - httpVersion: Go's r.Proto form "HTTP/1.1" / "HTTP/2", or null.
// - waitUntil: the edge execution-context seam (Workers
//   ctx.waitUntil) for work that must outlive the response, or
//   absent/null where the process outlives the request anyway
//   (Node/Bun servers). Added by the stage-6 composition amendment
//   (interface-decisions.md section 6); the three frozen fields above are
//   unchanged.
export interface RequestContext {
  rawTarget: string | null;
  peerAddress: string | null;
  httpVersion: string | null;
  waitUntil?: ((promise: Promise<unknown>) => void) | null;
}

export const UNKNOWN_REQUEST_CONTEXT: RequestContext = Object.freeze({
  rawTarget: null,
  peerAddress: null,
  httpVersion: null,
});

// Frozen handler signature: every entry point calls the app with
// this shape, and the composition root's router receives the same
// context, so raw-target routing (PORTING.md section 11) and
// peer-address logging/redaction (section 14) never depend on a
// platform Request alone.
export type FetchHandler = (
  request: Request,
  context: RequestContext,
) => Promise<Response>;

// Fixed graceful-shutdown drain deadline (D-8). Deliberately not an
// env key: the config surface stays Go-compatible.
export const DRAIN_DEADLINE_MS = 25_000;

export interface CompositionRoot {
  handler: FetchHandler;
  cleanup: () => Promise<void>;
  // One external-runner cycle for platform cron (Workers scheduled,
  // Vercel/Supabase scheduled invocation): D-10 edge execution.
  // Absent on in-process hosts, where the jobs poll loop runs
  // continuously and there is nothing to dispatch.
  scheduled?: () => Promise<void>;
}

export interface App {
  fetch: FetchHandler;
  ready: Promise<void>;
  isReady: () => boolean;
  beginDrain: () => void;
  isDraining: () => boolean;
  // Waits for initialization to settle, then runs cleanup if a root
  // arrived. A drain starting during init therefore still cleans up
  // a root that completes during the drain; entry points race this
  // against the drain deadline so hung init cannot extend it.
  shutdown: () => Promise<void>;
  // Platform-cron dispatch: waits for initialization, then runs the
  // root's scheduled cycle if it has one. Rejects when init failed,
  // so a cron invocation on a misconfigured deployment is loud in
  // the platform log instead of silently doing nothing.
  scheduled: () => Promise<void>;
}

const BOOT_BODY = "storage migration in progress, updates are on hold\n";

// The decoded path Go's server puts in r.URL.Path, judged from the
// raw target when available. Origin-form and absolute-form are both
// accepted; "*" (OPTIONS *) is its own path in Go. Percent-escapes
// decode before the probe decision, as Go decodes before ServeMux
// matching. Without a raw target, the normalized Request.url path
// is all there is.
function requestPath(request: Request, context: RequestContext): string {
  const raw = context.rawTarget;
  if (raw === null) return new URL(request.url).pathname;
  if (raw === "*") return "*";
  let path = raw;
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd >= 0) {
    const pathStart = raw.indexOf("/", schemeEnd + 3);
    path = pathStart >= 0 ? raw.slice(pathStart) : "/";
  }
  const queryStart = path.indexOf("?");
  if (queryStart >= 0) path = path.slice(0, queryStart);
  return percentDecodePath(path);
}

function requestRawQuery(request: Request, context: RequestContext): string {
  const raw = context.rawTarget;
  if (raw === null) return new URL(request.url).search.replace(/^\?/, "");
  const queryStart = raw.indexOf("?");
  return queryStart >= 0 ? raw.slice(queryStart + 1) : "";
}

// Invalid escapes stay literal; the Go server rejects them with 400
// before routing and the Node entry owns that rejection, so the
// target reaching here is well-formed. Invalid UTF-8 becomes
// U+FFFD, which can never equal "/hc".
function percentDecodePath(path: string): string {
  if (!path.includes("%")) return path;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < path.length; i++) {
    const hex = path.slice(i + 1, i + 3);
    if (path[i] === "%" && /^[0-9a-fA-F]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      for (const b of encoder.encode(path[i])) bytes.push(b);
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(
    new Uint8Array(bytes),
  );
}

// Go net/http ServeMux cleanPath: path.Clean with a leading slash
// forced and a trailing slash preserved. The boot mux is a real
// ServeMux in Go, so an unclean path ("/./hc", "//hc", "/x/../hc")
// 301-redirects to the cleaned path instead of reaching /hc.
function cleanPath(path: string): string {
  if (path === "") return "/";
  const p = path.startsWith("/") ? path : "/" + path;
  const trailingSlash = p.length > 1 && p.endsWith("/");
  const segments: string[] = [];
  for (const segment of p.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  let cleaned = "/" + segments.join("/");
  if (trailingSlash && cleaned !== "/") cleaned += "/";
  return cleaned;
}

// html.EscapeString, as Go's http.Redirect applies to the href it
// writes into the redirect body. The cleaned path is decoded
// attacker input (percent-escapes already resolved), so interpolating
// it raw would reflect markup into the boot/drain window on the
// dashboard origin.
function htmlEscapeString(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&#34;")
    .replaceAll("'", "&#39;");
}

// Go's url.URL.String percent-encodes the redirect path: control
// characters decoded from %0d%0a must not reach the Location header
// verbatim (header splitting / a thrown Response construction), and
// markup characters must not reach it either.
function encodeRedirectPath(path: string): string {
  let out = "";
  for (const ch of path) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code <= 0x20 ||
      code === 0x7f ||
      code > 0x7e ||
      '"<>\\^`{|}'.includes(ch)
    ) {
      for (const b of new TextEncoder().encode(ch)) {
        out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function bootHandler(request: Request, context: RequestContext): Response {
  const path = requestPath(request, context);
  // ServeMux canonical redirect, skipped for CONNECT as Go skips it.
  if (request.method !== "CONNECT") {
    const cleaned = cleanPath(path);
    if (cleaned !== path) {
      const query = requestRawQuery(request, context);
      const location =
        encodeRedirectPath(cleaned) + (query === "" ? "" : "?" + query);
      const body =
        request.method === "GET"
          ? `<a href="${htmlEscapeString(location)}">Moved Permanently</a>.\n`
          : "";
      return new Response(body === "" ? null : body, {
        status: 301,
        headers: {
          Location: location,
          "Content-Type": "text/html; charset=utf-8",
        },
      });
    }
  }
  if (path === "/hc") return new Response(null, { status: 200 });
  // Go http.Error shape plus the Retry-After the boot handler sets.
  return new Response(BOOT_BODY, {
    status: 503,
    headers: {
      "Retry-After": "15",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function createApp(
  initDependencies: () => Promise<CompositionRoot>,
): App {
  let root: CompositionRoot | null = null;
  let draining = false;
  let shutdownPromise: Promise<void> | null = null;
  const ready = initDependencies().then((resolved) => {
    // Stored even when drain began during init: fetch stays on the
    // boot shape, but shutdown() must still clean this root up.
    root = resolved;
  });
  ready.catch(() => undefined);

  return {
    // async so a synchronous throw from the root handler surfaces as
    // a rejection the entry point catches, never escaping dispatch.
    async fetch(
      request: Request,
      context: RequestContext,
    ): Promise<Response> {
      if (root === null || draining) return bootHandler(request, context);
      return root.handler(request, context);
    },
    ready,
    isReady: () => root !== null && !draining,
    beginDrain(): void {
      draining = true;
    },
    isDraining: () => draining,
    shutdown(): Promise<void> {
      if (shutdownPromise !== null) return shutdownPromise;
      shutdownPromise = (async () => {
        await ready.catch(() => undefined);
        if (root !== null) await root.cleanup();
      })();
      return shutdownPromise;
    },
    async scheduled(): Promise<void> {
      await ready;
      if (root?.scheduled) await root.scheduled();
    },
  };
}
