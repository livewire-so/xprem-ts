// Port of internal/router/routes_auth.go.

import { newDashboardCorsMiddleware } from "../middleware/cors_middleware.ts";
import { newReadDeadlineMiddleware } from "../middleware/read_deadline_middleware.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

// authReadDeadline bounds how long a credentials form may take to arrive.
export const authReadDeadlineNs = 10n * 1_000_000_000n;

// registerPreAuthRoutes registers how a dashboard session is obtained before
// anyone is signed in: password login, refresh, and the SSO login/callback
// exchange.
export function registerPreAuthRoutes(
  r: MuxRouter,
  container: AppContainer,
): void {
  const corsSubrouter = r.pathPrefix("/auth").subrouter();
  corsSubrouter.use(newDashboardCorsMiddleware());
  corsSubrouter.use(newReadDeadlineMiddleware(authReadDeadlineNs));
  corsSubrouter
    .pathPrefix("/")
    .handlerFunc(async (): Promise<Response> =>
      new Response(null, { status: 200 }),
    )
    .methods("OPTIONS");
  corsSubrouter
    .handleFunc("/login", container.authHandler.loginHandler)
    .methods("POST");
  corsSubrouter
    .handleFunc("/refreshToken", container.authHandler.refreshTokenHandler)
    .methods("POST");

  corsSubrouter
    .handleFunc("/sso/config", container.ssoHandler.getPublicConfigHandler)
    .methods("GET");
  corsSubrouter
    .handleFunc("/sso/login", container.ssoHandler.loginRedirectHandler)
    .methods("GET");
  corsSubrouter
    .handleFunc("/sso/callback", container.ssoHandler.callbackHandler)
    .methods("GET");
}
