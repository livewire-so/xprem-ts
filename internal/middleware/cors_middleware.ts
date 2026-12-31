// Port of internal/middleware/cors_middleware.go.

import { baseUrl } from "../../config/config.ts";
import { parseUrl } from "../gostd/net_url.ts";
import type { Handler, MiddlewareFunc, RequestScope } from "./http.ts";

// NewDashboardCORSMiddleware serves the only browser that legitimately calls
// the dashboard surfaces (/api, /auth) cross-origin: the SPA on a localhost
// dev server. In production the SPA is served by this server under /dashboard,
// same origin, and no other website gets to read these responses from a
// visitor's browser. Preflights are answered here, before authentication,
// because they carry no Authorization header; the subrouter needs a catch-all
// OPTIONS route for them to match.
export function newDashboardCorsMiddleware(): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      const origin = request.headers.get("Origin") ?? "";
      if (origin !== "" && isDashboardOrigin(origin)) {
        scope.responseHeaders.append("Vary", "Origin");
        scope.responseHeaders.set("Access-Control-Allow-Origin", origin);
        scope.responseHeaders.set(
          "Access-Control-Allow-Methods",
          "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        );
        scope.responseHeaders.set(
          "Access-Control-Allow-Headers",
          "Authorization, Content-Type, Use-Cli-Auth, X-Expo-Access-Token",
        );
      }
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: scope.responseHeaders,
        });
      }
      return next(request, scope);
    };
}

// isDashboardOrigin accepts the deployment's own origin and local dev servers
// (vite serves the SPA from localhost on an arbitrary port).
export function isDashboardOrigin(origin: string): boolean {
  let parsed;
  try {
    parsed = parseUrl(origin);
  } catch {
    return false;
  }
  if (parsed.scheme === "" || parsed.host === "") {
    return false;
  }
  // Only http(s) origins are browsers calling the dashboard; a
  // file:// or extension origin naming localhost is not the dev
  // server and gets no credentialed CORS grant.
  if (parsed.scheme !== "http" && parsed.scheme !== "https") {
    return false;
  }
  const hostname = urlHostname(parsed.host);
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
    return true;
  }
  let base;
  try {
    base = parseUrl(baseUrl());
  } catch {
    return false;
  }
  return parsed.scheme === base.scheme && parsed.host === base.host;
}

// url.URL.Hostname: host without port, brackets stripped for IP literals.
// TODO(port): gostd/net_url.ts has no hostname helper yet (D-20 surface);
// this local reduction moves there when the freeze amendment adds it.
function urlHostname(host: string): string {
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    return close >= 0 ? host.slice(1, close) : host;
  }
  const colon = host.lastIndexOf(":");
  if (colon >= 0 && /^[0-9]*$/.test(host.slice(colon + 1))) {
    return host.slice(0, colon);
  }
  return host;
}
