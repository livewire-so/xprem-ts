// Port of internal/router/routes_mcp.go.
//
// TODO(port): internal/mcp is not yet landed; McpHandler is the one method
// this file registers, with the Go shape.

import { newOAuthMiddleware } from "../middleware/oauth_middleware.ts";
import type {
  Handler,
  MiddlewareFunc,
  RequestScope,
} from "../middleware/http.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

export interface McpHandler {
  globalHandler: Handler;
}

// mcpCORS opens the MCP endpoint to browser-based clients (MCP Inspector,
// web agents). It must run BEFORE the auth middleware: a preflight carries no
// Authorization header, so it has to be answered here, and the headers must
// also land on 401s or the browser hides the WWW-Authenticate challenge the
// whole discovery flow starts from.
export function mcpCors(next: Handler): Handler {
  return async (
    request: Request,
    scope: RequestScope,
  ): Promise<Response> => {
    scope.responseHeaders.set("Access-Control-Allow-Origin", "*");
    scope.responseHeaders.set(
      "Access-Control-Allow-Methods",
      "GET, POST, DELETE, OPTIONS",
    );
    scope.responseHeaders.set(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id, mcp-protocol-version, Last-Event-ID",
    );
    scope.responseHeaders.set(
      "Access-Control-Expose-Headers",
      "Mcp-Session-Id, WWW-Authenticate",
    );
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: scope.responseHeaders,
      });
    }
    return next(request, scope);
  };
}

export const mcpCorsMiddleware: MiddlewareFunc = mcpCors;

export function registerMcpRoutes(
  r: MuxRouter,
  container: AppContainer,
): void {
  if (container.mcpHandler === null || container.oauthService === null) {
    return;
  }
  const mcpRouter = r.pathPrefix("/mcp").subrouter();
  mcpRouter.use(mcpCors);
  mcpRouter.use(newOAuthMiddleware(container.oauthService));
  // POST carries the JSON-RPC messages; the handler is stateless, so GET
  // and DELETE get a spec-compliant 405 from the SDK.
  mcpRouter
    .handleFunc("", container.mcpHandler.globalHandler)
    .methods("POST", "GET", "DELETE", "OPTIONS");
}
