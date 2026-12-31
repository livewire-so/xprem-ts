// Port of internal/middleware/request_meta_middleware.go.

import { RequestMeta } from "../auditlog/auditlog.ts";
import { clientIp } from "../helpers/client_ip.ts";
import { getenv } from "../../config/config.ts";
import {
  withScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "./http.ts";

// RequestMetaMiddleware stamps the client IP (proxy-aware, see
// helpers.ClientIP) and user agent on every request's context, where audit
// events emitted from any layer below pick them up without touching the
// request.
//
// Go helpers.ClientIP reads TRUST_PROXY_HEADERS / TRUST_PROXY_DEPTH from the
// process env at call time; the ported helper takes that read as an injected
// getenv, supplied here from the scope seam or config's live getenv.
export function requestMetaMiddleware(next: Handler): Handler {
  return async (
    request: Request,
    scope: RequestScope,
  ): Promise<Response> => {
    const meta = new RequestMeta({
      userAgent: request.headers.get("User-Agent") ?? "",
    });
    const addr = clientIp(request, scope.peerAddress, scope.getenv ?? getenv);
    if (addr.isValid()) {
      meta.ip = addr.toString();
    }
    return next(request, withScope(scope, { requestMeta: meta }));
  };
}

export const requestMetaMiddlewareFunc: MiddlewareFunc =
  requestMetaMiddleware;
