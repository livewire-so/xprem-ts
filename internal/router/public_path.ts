// Port of internal/router/public_path.go.

import { publicPath, serveFromSubPath } from "../../config/config.ts";
import { trimPrefix } from "../gostd/strings.ts";
import {
  httpNotFound,
  withScope,
  type Handler,
  type RequestScope,
} from "../middleware/http.ts";
import { MuxRouter } from "./router.ts";
import { registerInfraRoutes } from "./routes_infra.ts";
import { registerOAuthWellKnownInserted } from "./routes_oauth.ts";
import type { AppContainer } from "./wire.ts";

// mountPublicPath serves the app under BASE_URL's path when
// SERVE_FROM_SUB_PATH is true; by default the reverse proxy is expected to
// strip the prefix. /hc and /ready stay at the process root either way.
export function mountPublicPath(
  inner: MuxRouter,
  container: AppContainer,
): MuxRouter {
  const prefix = publicPath();
  if (prefix === "" || !serveFromSubPath()) {
    return inner;
  }
  const outer = new MuxRouter();
  outer.skipClean(true);
  registerInfraRoutes(outer);
  registerOAuthWellKnownInserted(outer, container, prefix);
  const stripped = stripPrefix(prefix, inner.asHandler());
  outer.handle(prefix, stripped);
  outer.pathPrefix(prefix + "/").handler(stripped);
  return outer;
}

export function stripPrefix(prefix: string, next: Handler): Handler {
  return async (
    request: Request,
    scope: RequestScope,
  ): Promise<Response> => {
    // Boundary check: the mount routes already keep /prefixfoo out,
    // but the strip itself must not turn /prefixfoo into /foo if it
    // is ever reached another way.
    if (scope.path !== prefix && !scope.path.startsWith(prefix + "/")) {
      return httpNotFound();
    }
    let p = trimPrefix(scope.path, prefix);
    if (p === scope.path) {
      return httpNotFound();
    }
    if (p === "") {
      p = "/";
    }
    // Go clones the request and rewrites URL.Path (and RawPath); the scope
    // path is the matched path, and rawTarget keeps the wire form for
    // logging, as Go's RequestURI does.
    return next(request, withScope(scope, { path: p }));
  };
}
