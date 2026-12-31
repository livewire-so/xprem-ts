export function healthCheck(): Response {
  return new Response(null, { status: 200 });
}

// branchVarName/branchVar is the only path variable a publishing token may be
// scoped on.
const branchVarName = "BRANCH";
export const branchVar = "{" + branchVarName + "}";

export const maxAPIBody = 1n << 20n;
// A publish request lists every file of the update.
export const maxPublishBody = 16n << 20n;

// NewRouter builds the whole routing table, one registerX call per audience:
// infra, publish, ingest, client, pre-auth, dashboard assets, then the
// authenticated account and app routes.
export function newRouter(container: AppContainer, deps: RouterDeps): Router {
  // SkipClean(true): a double slash or dot segment must 404, not redirect.
  // A 301 on a non-GET method gets rewritten to GET by callers that follow
  // redirects, which would turn e.g. a failed DELETE into an apparent success.
  const r = new Router();
  r.use(deps.loggingMiddleware);
  r.use(deps.requestMetaMiddleware);
  const geoMiddleware = deps.getGeoMiddleware();
  if (geoMiddleware !== null) {
    r.use(geoMiddleware);
  }

  // No authentication below this point.
  deps.registerInfraRoutes(r);
  deps.registerMcpRoutes(r, container);
  deps.registerPublishRoutes(r, container);
  deps.registerIngestRoutes(r, container);
  deps.registerClientRoutes(r, container);
  deps.registerPreAuthRoutes(r, container);
  deps.registerOAuthRoutes(r, container);
  deps.registerDashboardAssets(r);

  // Authentication from here on: the Use-Cli-Auth header picks between a
  // CLI credential and the dashboard session JWT.
  const apiSubrouter = r.pathPrefix("/api").subrouter();
  // CORS first: a preflight carries no Authorization header and must be
  // answered before the auth middleware; the catch-all makes it match.
  apiSubrouter.use(deps.newDashboardCorsMiddleware());
  apiSubrouter.pathPrefix("/").handlerFunc(() => new Response(null)).methods("OPTIONS");
  apiSubrouter.use(deps.newBodyLimitMiddleware(maxAPIBody));
  apiSubrouter.use(deps.newAuthMiddleware(container.dashboardAuthService, container.cliAuthService));

  // adminOnly guards the global administration surface (users, roles,
  // license, SSO, app creation).
  const adminOnly = deps.newAdminMiddleware();

  deps.registerOAuthApiRoutes(apiSubrouter, container);
  deps.registerAccountRoutes(apiSubrouter, container, adminOnly);
  deps.registerAppRoutes(apiSubrouter, container);

  return deps.mountPublicPath(r, container);
}

export type Handler = (request: Request, vars: Readonly<Record<string, string>>) =>
  Response | Promise<Response>;
export type Middleware = (next: Handler) => Handler;

// TODO(port): wire the AppContainer, route registrars and public-path mount (G-23).
export interface AppContainer {
  dashboardAuthService: unknown;
  cliAuthService: unknown;
}

export interface RouterDeps {
  // TODO(port): wire the MIT middleware and its service dependencies (G-23).
  loggingMiddleware: Middleware;
  requestMetaMiddleware: Middleware;
  newDashboardCorsMiddleware(): Middleware;
  newBodyLimitMiddleware(limit: bigint): Middleware;
  newAuthMiddleware(
    dashboardAuthService: AppContainer["dashboardAuthService"],
    cliAuthService: AppContainer["cliAuthService"],
  ): Middleware;
  newAdminMiddleware(): Middleware;
  // Clean-room seam from the MIT router call site. Null is the community-mode
  // result when no geo policy applies. The provider must fail closed if a
  // configured policy cannot be evaluated.
  // TODO(port): wire the clean-room geo middleware provider (PORTING D-17 / G-23).
  getGeoMiddleware(): Middleware | null;
  registerInfraRoutes(r: Router): void;
  registerMcpRoutes(r: Router, container: AppContainer): void;
  registerPublishRoutes(r: Router, container: AppContainer): void;
  registerIngestRoutes(r: Router, container: AppContainer): void;
  registerClientRoutes(r: Router, container: AppContainer): void;
  registerPreAuthRoutes(r: Router, container: AppContainer): void;
  registerOAuthRoutes(r: Router, container: AppContainer): void;
  registerDashboardAssets(r: Router): void;
  registerOAuthApiRoutes(api: Router, container: AppContainer): void;
  registerAccountRoutes(apiSubrouter: Router, container: AppContainer, adminOnly: Middleware): void;
  registerAppRoutes(apiSubrouter: Router, container: AppContainer): void;
  mountPublicPath(inner: Router, container: AppContainer): Router;
}

type Match = { handler: Handler; vars: Record<string, string> };
const methodMismatch = Symbol();

type RouteMatch = Match | typeof methodMismatch | null;

// TODO(port): choose the production mux implementation (PORTING D-6 / G-23).
export class Router {
  private readonly base: string;
  private readonly routes: Route[] = [];
  private readonly middleware: Middleware[] = [];

  constructor(base = "") {
    this.base = base;
  }

  use(...middleware: Middleware[]): void {
    this.middleware.push(...middleware);
  }

  newRoute(): Route {
    const route = new Route(this.base);
    this.routes.push(route);
    return route;
  }

  handle(path: string, handler: Handler): Route {
    return this.newRoute().path(path).handlerFunc(handler);
  }

  handleFunc(path: string, handler: Handler): Route {
    return this.handle(path, handler);
  }

  pathPrefix(prefix: string): Route {
    return this.newRoute().pathPrefix(prefix);
  }

  // Pass the escaped pathname from the original target when the platform
  // supplies it. A Fetch Request URL has already resolved dot segments.
  serveHttp(request: Request, rawPath = new URL(request.url).pathname): Response | Promise<Response> {
    const match = this.match(decodeURIComponent(rawPath), request.method);
    if (match === methodMismatch) {
      return new Response(null, { status: 405 });
    }
    if (match === null) {
      return new Response(request.method === "HEAD" ? null : "404 page not found\n", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const response = match.handler(request, match.vars);
    if (request.method === "HEAD") {
      return Promise.resolve(response).then((response) => new Response(null, response));
    }
    return response;
  }

  match(path: string, method: string): RouteMatch {
    let matchErr: RouteMatch = null;
    for (const route of this.routes) {
      const match = route.match(path, method);
      if (match === methodMismatch) {
        matchErr = methodMismatch;
      } else if (match !== null) {
        for (let i = this.middleware.length - 1; i >= 0; i--) {
          match.handler = this.middleware[i](match.handler);
        }
        return match;
      }
    }
    return matchErr;
  }
}

class Route {
  private template: string;
  private regexp: RegExp | null = null;
  private vars: string[] = [];
  private routeMethods: string[] | null = null;
  private routeHandler: Handler | null = null;
  private child: Router | null = null;

  constructor(base: string) {
    this.template = base;
  }

  path(path: string): this {
    return this.addPath(path, false);
  }

  pathPrefix(prefix: string): this {
    return this.addPath(prefix, true);
  }

  handlerFunc(handler: Handler): this {
    this.routeHandler = handler;
    return this;
  }

  methods(...methods: string[]): this {
    this.routeMethods = methods.map((method) => method.toUpperCase());
    return this;
  }

  subrouter(): Router {
    const child = new Router(this.template);
    this.child = child;
    return child;
  }

  match(path: string, method: string): RouteMatch {
    const groups = this.regexp?.exec(path);
    if (groups === null) {
      return null;
    }

    const childMatch = this.child?.match(path, method) ?? null;
    if (childMatch === methodMismatch || (this.child !== null && childMatch === null)) {
      return childMatch;
    }
    if (this.routeMethods !== null && !this.routeMethods.includes(method)) {
      return methodMismatch;
    }

    const match = childMatch ?? (this.routeHandler === null
      ? null
      : { handler: this.routeHandler, vars: Object.create(null) as Record<string, string> });
    if (match === null) {
      return null;
    }
    if (groups !== undefined) {
      for (let i = 0; i < this.vars.length; i++) {
        match.vars[this.vars[i]] = groups[i + 1];
      }
    }
    return match;
  }

  private addPath(path: string, prefix: boolean): this {
    this.template = this.template.replace(/\/$/, "") + path;
    let regexp = "^";
    let end = 0;
    for (const variable of this.template.matchAll(/\{([^{}]+)\}/g)) {
      regexp += escapeRegexp(this.template.slice(end, variable.index)) + "([^/]+)";
      this.vars.push(variable[1]);
      end = variable.index + variable[0].length;
    }
    regexp += escapeRegexp(this.template.slice(end));
    this.regexp = new RegExp(regexp + (prefix ? "" : "(?![\\s\\S])"));
    return this;
  }
}

function escapeRegexp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
