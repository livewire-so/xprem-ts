// Idiomatic double-translation of internal/router/router.go (stage-3 pilot).
// Written from the Go original only: a small fetch-style router with
// middleware composition, registration-order matching, {VAR} segments,
// PathPrefix subrouters, and SkipClean semantics (unclean path -> 404,
// never a redirect). Route registration for each audience is injected,
// mirroring the registerX calls in the original.
export type Handler = (req: Request, vars: Record<string, string>) => Promise<Response> | Response;
export type Middleware = (next: Handler) => Handler;

export const branchVarName = "BRANCH";
export const branchVar = `{${branchVarName}}`;
export const maxApiBody = 1 << 20;
export const maxPublishBody = 16 << 20;

export function healthCheck(): Response {
  return new Response(null, { status: 200 });
}

interface Route {
  pattern: string;
  segments: string[];
  methods: string[] | null; // null = any
  handler: Handler;
  middleware: Middleware[];
  prefixOnly: boolean;
}

function splitPath(path: string): string[] {
  return path.split("/").slice(1);
}

// SkipClean: gorilla/mux with SkipClean(true) does not clean the path, so
// "//x", "/a//b", "/a/./b", "/a/../b" simply do not match any route (404).
function isCleanPath(path: string): boolean {
  if (!path.startsWith("/")) return false;
  return splitPath(path).every((s) => s !== "" && s !== "." && s !== "..") || path === "/";
}

export class Router {
  readonly #routes: Route[] = [];
  readonly #middleware: Middleware[] = [];
  readonly #prefix: string;
  readonly #parent: Router | null;

  constructor(prefix = "", parent: Router | null = null) {
    this.#prefix = prefix;
    this.#parent = parent;
  }

  use(mw: Middleware): this {
    this.#middleware.push(mw);
    return this;
  }

  #chain(): Middleware[] {
    return this.#parent ? [...this.#parent.#chain(), ...this.#middleware] : [...this.#middleware];
  }

  #add(pattern: string, handler: Handler, methods: string[] | null, prefixOnly: boolean): void {
    const full = this.#prefix + pattern;
    this.#routes.push({
      pattern: full,
      segments: splitPath(full),
      methods,
      handler,
      middleware: this.#chain(),
      prefixOnly,
    });
    // Subrouter routes live on the root table, in registration order.
    if (this.#parent) this.#parent.#routes.push(this.#routes.pop()!);
  }

  handle(pattern: string, handler: Handler, methods: string[] | null = null): this {
    this.#add(pattern, handler, methods, false);
    return this;
  }

  pathPrefix(prefix: string): Router {
    return new Router(this.#prefix + prefix, this.#parent ?? this);
  }

  // PathPrefix("/").HandlerFunc(...).Methods(OPTIONS) equivalent.
  handlePrefix(prefix: string, handler: Handler, methods: string[] | null = null): this {
    this.#add(prefix, handler, methods, true);
    return this;
  }

  async dispatch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (!isCleanPath(pathname)) return new Response("404 page not found\n", { status: 404 });
    const segments = splitPath(pathname);
    let pathMatched = false;
    for (const route of this.#routes) {
      const vars = match(route, segments, pathname);
      if (!vars) continue;
      if (route.methods && !route.methods.includes(req.method)) {
        pathMatched = true;
        continue;
      }
      const handler = route.middleware.reduceRight<Handler>(
        (next, mw) => mw(next),
        route.handler,
      );
      return handler(req, vars);
    }
    if (pathMatched) return new Response("Method Not Allowed\n", { status: 405 });
    return new Response("404 page not found\n", { status: 404 });
  }
}

function match(route: Route, segments: string[], pathname: string): Record<string, string> | null {
  if (route.prefixOnly) {
    return pathname.startsWith(route.pattern) ? {} : null;
  }
  if (route.segments.length !== segments.length) return null;
  const vars: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const pat = route.segments[i];
    if (pat.startsWith("{") && pat.endsWith("}")) {
      if (segments[i] === "") return null;
      vars[pat.slice(1, -1)] = decodeURIComponent(segments[i]);
    } else if (pat !== segments[i]) {
      return null;
    }
  }
  return vars;
}

export interface RouterDeps {
  logging: Middleware;
  requestMeta: Middleware;
  geo: Middleware | null; // community fallback: absent
  dashboardCors: () => Middleware;
  bodyLimit: (maxBytes: number) => Middleware;
  auth: Middleware;
  adminOnly: Middleware;
  registerInfraRoutes: (r: Router) => void;
  registerMcpRoutes: (r: Router) => void;
  registerPublishRoutes: (r: Router) => void;
  registerIngestRoutes: (r: Router) => void;
  registerClientRoutes: (r: Router) => void;
  registerPreAuthRoutes: (r: Router) => void;
  registerOAuthRoutes: (r: Router) => void;
  registerDashboardAssets: (r: Router) => void;
  registerOAuthApiRoutes: (r: Router) => void;
  registerAccountRoutes: (r: Router, adminOnly: Middleware) => void;
  registerAppRoutes: (r: Router) => void;
  mountPublicPath: (r: Router) => Router;
}

export function newRouter(deps: RouterDeps): Router {
  const r = new Router();
  r.use(deps.logging);
  r.use(deps.requestMeta);
  if (deps.geo) r.use(deps.geo);

  deps.registerInfraRoutes(r);
  deps.registerMcpRoutes(r);
  deps.registerPublishRoutes(r);
  deps.registerIngestRoutes(r);
  deps.registerClientRoutes(r);
  deps.registerPreAuthRoutes(r);
  deps.registerOAuthRoutes(r);
  deps.registerDashboardAssets(r);

  const api = r.pathPrefix("/api");
  // CORS first: preflight carries no Authorization and must be answered
  // before auth; the catch-all makes it match.
  api.use(deps.dashboardCors());
  api.handlePrefix("/", () => new Response(null, { status: 200 }), ["OPTIONS"]);
  api.use(deps.bodyLimit(maxApiBody));
  api.use(deps.auth);

  deps.registerOAuthApiRoutes(api);
  deps.registerAccountRoutes(api, deps.adminOnly);
  deps.registerAppRoutes(api);

  return deps.mountPublicPath(r);
}
