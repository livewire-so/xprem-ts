// Port of internal/router/router.go, plus the ported gorilla/mux subset
// D-6 froze (docs/porting/stage4-freeze.md section 6, PORTING.md section 11):
//
// - registration-order matching; the first route whose path and method both
//   match wins, however specific a later route is;
// - SkipClean(true): matching on the unclean decoded path, no cleaning and
//   no redirect, so "." / ".." segments can fill a {VAR} and a trailing
//   slash is a different path from no trailing slash;
// - {VAR} segment variables ([^/]+, gorilla's default), no regex-pattern
//   variables: registering one throws at bootstrap instead of silently
//   treating "VAR:regex" as a name;
// - PathPrefix subrouters with vars merging across the prefix chain;
// - match-time middleware: a router's Use chain wraps every route in its
//   subtree, including routes registered before the Use call, outermost
//   router first, Use order within a router;
// - method mismatch on a path that otherwise matches -> 405, empty body;
//   no path match at all -> Go net/http 404 bytes. A later route that
//   matches both path and method beats an earlier method mismatch;
// - matching on the decoded path from the raw request target the entry
//   point passes in scope (scope.path, decoded by decodeRawTargetPath
//   below when the composition root builds the scope); %2F is a segment
//   separator because decoding happens before matching. HEAD body
//   suppression is the entry/platform layer's, not the router's.
//
// Registration panics throw at bootstrap with Go's messages where the Go
// code panics (access_app.go / access_publish.go); mux's own template
// panics throw PortError naming the template.

import {
  loggingMiddleware,
} from "../middleware/logging_middleware.ts";
import { requestMetaMiddleware } from "../middleware/request_meta_middleware.ts";
import { newDashboardCorsMiddleware } from "../middleware/cors_middleware.ts";
import { newBodyLimitMiddleware } from "../middleware/body_limit_middleware.ts";
import { newAuthMiddleware } from "../middleware/auth_middleware.ts";
import { newAdminMiddleware } from "../middleware/auth_middleware.ts";
import {
  httpNotFound,
  mergeScopeHeaders,
  newRequestScope,
  withScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "../middleware/http.ts";
import { PortError } from "../types/errors.ts";
import { mountPublicPath } from "./public_path.ts";
import { registerInfraRoutes } from "./routes_infra.ts";
import { registerMcpRoutes } from "./routes_mcp.ts";
import { registerPublishRoutes } from "./routes_publish.ts";
import { registerIngestRoutes } from "./routes_ingest.ts";
import { registerClientRoutes } from "./routes_client.ts";
import { registerPreAuthRoutes } from "./routes_auth.ts";
import { registerOAuthRoutes } from "./routes_oauth.ts";
import { registerDashboardAssets } from "./routes_dashboard_assets.ts";
import { registerOAuthApiRoutes } from "./routes_oauth.ts";
import { registerAccountRoutes } from "./routes_account.ts";
import { registerAppRoutes } from "./routes_app.ts";
import type { AppContainer } from "./wire.ts";

export function healthCheck(): Handler {
  return async (): Promise<Response> => new Response(null, { status: 200 });
}

// branchVarName/branchVar is the only path variable a publishing token may be
// scoped on.
export const branchVarName = "BRANCH";
export const branchVar = "{" + branchVarName + "}";

export const maxApiBody = 1n << 20n;
// A publish request lists every file of the update.
export const maxPublishBody = 16n << 20n;

interface RouteEntry {
  template: string;
  isPrefix: boolean;
  methods: string[] | null;
  handler: Handler | null;
  // Router chain from the root to the registering subrouter, for match-time
  // middleware. The chain is live: Use calls after registration still wrap.
  chain: MuxRouter[];
  regex: RegExp;
  varNames: string[];
}

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// compileTemplate turns a mux template into a regexp. Variables may sit
// inside a segment (gorilla allows it); the value pattern is [^/]+.
function compileTemplate(
  template: string,
  isPrefix: boolean,
): { regex: RegExp; varNames: string[] } {
  const varNames: string[] = [];
  let pattern = "^";
  let rest = template;
  for (;;) {
    const open = rest.indexOf("{");
    if (open < 0) {
      if (rest.includes("}")) {
        throw new PortError(
          `mux: unbalanced braces in route template ${JSON.stringify(template)}`,
        );
      }
      pattern += escapeRegExpLiteral(rest);
      break;
    }
    pattern += escapeRegExpLiteral(rest.slice(0, open));
    const close = rest.indexOf("}", open);
    if (close < 0) {
      throw new PortError(
        `mux: unbalanced braces in route template ${JSON.stringify(template)}`,
      );
    }
    const name = rest.slice(open + 1, close);
    if (name.includes(":")) {
      throw new PortError(
        `router: regex-pattern variable {${name}} in template ` +
          `${JSON.stringify(template)} is not supported (PORTING.md section 11)`,
      );
    }
    if (!/^[A-Za-z0-9_]+$/.test(name)) {
      throw new PortError(
        `mux: invalid variable name {${name}} in route template ${JSON.stringify(template)}`,
      );
    }
    varNames.push(name);
    pattern += "([^/]+)";
    rest = rest.slice(close + 1);
  }
  if (!isPrefix) pattern += "$";
  return { regex: new RegExp(pattern), varNames };
}

export class RouteBuilder {
  private readonly router: MuxRouter;
  private readonly entry: RouteEntry | null;
  private readonly prefixTemplate: string;
  private readonly isPrefix: boolean;

  constructor(
    router: MuxRouter,
    entry: RouteEntry | null,
    prefixTemplate: string,
    isPrefix: boolean,
  ) {
    this.router = router;
    this.entry = entry;
    this.prefixTemplate = prefixTemplate;
    this.isPrefix = isPrefix;
  }

  methods(...methods: string[]): RouteBuilder {
    if (this.entry !== null) {
      this.entry.methods = methods.map((m) => m.toUpperCase());
    } else {
      // Path(...).Methods(...).HandlerFunc(...) order: remember the methods
      // on the builder until the handler lands.
      this.pendingMethods = methods.map((m) => m.toUpperCase());
    }
    return this;
  }

  private pendingMethods: string[] | null = null;

  handler(handler: Handler): RouteBuilder {
    const entry = this.router.addEntry(
      this.prefixTemplate,
      this.isPrefix,
      handler,
    );
    if (this.pendingMethods !== null) entry.methods = this.pendingMethods;
    return new RouteBuilder(this.router, entry, this.prefixTemplate, this.isPrefix);
  }

  handlerFunc(handler: Handler): RouteBuilder {
    return this.handler(handler);
  }

  subrouter(): MuxRouter {
    return this.router.childRouter(this.prefixTemplate);
  }
}

export class MuxRouter {
  private readonly parent: MuxRouter | null;
  private readonly prefixTemplate: string;
  private readonly middlewares: MiddlewareFunc[] = [];
  private readonly entries: RouteEntry[] = [];
  private skipCleanFlag = false;

  constructor(parent?: MuxRouter, prefixTemplate = "") {
    this.parent = parent ?? null;
    this.prefixTemplate = prefixTemplate;
  }

  skipClean(value: boolean): MuxRouter {
    this.skipCleanFlag = value;
    return this;
  }

  use(...middlewares: MiddlewareFunc[]): void {
    this.middlewares.push(...middlewares);
  }

  private root(): MuxRouter {
    let node: MuxRouter = this;
    while (node.parent !== null) node = node.parent;
    return node;
  }

  private chain(): MuxRouter[] {
    const chain: MuxRouter[] = [];
    let node: MuxRouter | null = this;
    while (node !== null) {
      chain.unshift(node);
      node = node.parent;
    }
    return chain;
  }

  private fullPrefix(): string {
    return this.chain()
      .map((node) => node.prefixTemplate)
      .join("");
  }

  childRouter(prefixTemplate: string): MuxRouter {
    return new MuxRouter(this, prefixTemplate);
  }

  addEntry(
    template: string,
    isPrefix: boolean,
    handler: Handler | null,
  ): RouteEntry {
    const fullTemplate = this.fullPrefix() + template;
    const { regex, varNames } = compileTemplate(fullTemplate, isPrefix);
    const entry: RouteEntry = {
      template: fullTemplate,
      isPrefix,
      methods: null,
      handler,
      chain: this.chain(),
      regex,
      varNames,
    };
    this.root().entries.push(entry);
    return entry;
  }

  handle(path: string, handler: Handler): RouteBuilder {
    const entry = this.addEntry(path, false, handler);
    return new RouteBuilder(this, entry, path, false);
  }

  handleFunc(path: string, handler: Handler): RouteBuilder {
    return this.handle(path, handler);
  }

  path(path: string): RouteBuilder {
    return new RouteBuilder(this, null, path, false);
  }

  pathPrefix(prefix: string): RouteBuilder {
    return new RouteBuilder(this, null, prefix, true);
  }

  newRoute(): RouteBuilder {
    return new RouteBuilder(this, null, "", false);
  }

  // routeTemplates is the registered inventory, in registration order, for
  // the route-pattern lint and the routing-matrix judge.
  routeTemplates(): { template: string; methods: string[] | null }[] {
    return this.root().entries.map((entry) => ({
      template: entry.template,
      methods: entry.methods === null ? null : [...entry.methods],
    }));
  }

  // asHandler exposes the router as a Handler (mountPublicPath's stripped
  // inner router). Matching continues on scope.path.
  asHandler(): Handler {
    return (request: Request, scope: RequestScope): Promise<Response> =>
      this.serve(request, scope);
  }

  async serve(request: Request, scope: RequestScope): Promise<Response> {
    const root = this.root();
    let methodMismatch = false;
    for (const entry of root.entries) {
      const match = entry.regex.exec(scope.path);
      if (match === null) continue;
      if (
        entry.methods !== null &&
        !entry.methods.includes(request.method.toUpperCase())
      ) {
        // Empirical gorilla/mux rule (probed against the Go original,
        // 2027-01-01): a method mismatch on an exact template answers
        // 405, but a mismatch on a PathPrefix template (the /api OPTIONS
        // catch-all) does not — an unknown /api/... POST is a 404, while
        // POST on a known GET path is a 405.
        if (!entry.isPrefix) methodMismatch = true;
        continue;
      }
      if (entry.handler === null) continue;
      const vars: Record<string, string> = { ...scope.vars };
      entry.varNames.forEach((name, index) => {
        vars[name] = match[index + 1];
      });
      const matchedScope = withScope(scope, { vars });
      // Match-time middleware: every Use on the chain, outermost first,
      // including Use calls made after this route registered.
      let handler: Handler = entry.handler;
      const chainMiddlewares: MiddlewareFunc[] = [];
      for (const node of entry.chain) {
        chainMiddlewares.push(...node.middlewares);
      }
      for (let i = chainMiddlewares.length - 1; i >= 0; i--) {
        handler = chainMiddlewares[i](handler);
      }
      const response = await handler(request, matchedScope);
      return mergeScopeHeaders(response, matchedScope.responseHeaders);
    }
    // mux method mismatch: 405 with an empty body; no match: Go 404 bytes.
    // Neither runs the middleware chain (probed: a root Use header is
    // absent on both), so logging does not observe unmatched requests.
    if (methodMismatch) {
      return new Response(null, { status: 405 });
    }
    return httpNotFound();
  }
}

export function newMuxRouter(): MuxRouter {
  return new MuxRouter();
}

// decodeRawTargetPath extracts the decoded path and raw query Go's server
// puts in r.URL from the wire request target (origin-form, absolute-form,
// or "*" for OPTIONS *). Percent-escapes decode before matching, so %2F
// becomes a segment separator. A malformed escape is the Go server's 400
// before routing; the entry point owns that rejection, so an undecodable
// escape stays literal here and simply matches nothing it should not.
// Without a raw target (null), the platform-normalized Request.url decides:
// a recorded per-runtime divergence (stage4-freeze.md section 6), never a
// reconstructed "raw" target.
export function decodeRawTargetPath(
  request: Request,
  rawTarget: string | null,
): { path: string; rawQuery: string } {
  if (rawTarget === null) {
    const url = new URL(request.url);
    return {
      path: percentDecodePath(url.pathname),
      rawQuery: url.search.replace(/^\?/, ""),
    };
  }
  if (rawTarget === "*") return { path: "*", rawQuery: "" };
  let target = rawTarget;
  const schemeEnd = target.indexOf("://");
  if (schemeEnd >= 0) {
    const pathStart = target.indexOf("/", schemeEnd + 3);
    target = pathStart >= 0 ? target.slice(pathStart) : "/";
  }
  const queryStart = target.indexOf("?");
  const rawPath = queryStart >= 0 ? target.slice(0, queryStart) : target;
  const rawQuery = queryStart >= 0 ? target.slice(queryStart + 1) : "";
  return { path: percentDecodePath(rawPath === "" ? "/" : rawPath), rawQuery };
}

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

// scopeFromEntryContext builds the request scope from the frozen entry
// context (cmd/api/boot.ts RequestContext shape, passed structurally so
// mirrored code does not import the entry point).
export function scopeFromEntryContext(
  request: Request,
  context: {
    rawTarget: string | null;
    peerAddress: string | null;
    httpVersion: string | null;
  },
  seams?: Partial<RequestScope>,
): RequestScope {
  const { path, rawQuery } = decodeRawTargetPath(request, context.rawTarget);
  return newRequestScope({
    ...seams,
    signal: seams?.signal ?? request.signal,
    rawTarget: context.rawTarget,
    peerAddress: context.peerAddress,
    httpVersion: context.httpVersion,
    path,
    rawQuery,
  });
}

// NewRouter builds the whole routing table, one registerX call per audience:
// infra, publish, ingest, client, pre-auth, dashboard assets, then the
// authenticated account and app routes.
export function newRouter(container: AppContainer): MuxRouter {
  const r = new MuxRouter();
  // SkipClean(true): matching proceeds on the unclean path (see the file
  // header; the Go comment's "must 404" wording is wrong as a behavior
  // description, PORTING.md section 11).
  r.skipClean(true);
  r.use(loggingMiddleware);
  r.use(requestMetaMiddleware);
  if (container.geoMiddleware !== null) {
    r.use(container.geoMiddleware);
  }

  // No authentication below this point.
  registerInfraRoutes(r);
  registerMcpRoutes(r, container);
  registerPublishRoutes(r, container);
  registerIngestRoutes(r, container);
  registerClientRoutes(r, container);
  registerPreAuthRoutes(r, container);
  registerOAuthRoutes(r, container);
  registerDashboardAssets(r, container);

  // Authentication from here on: the Use-Cli-Auth header picks between a
  // CLI credential and the dashboard session JWT.
  const apiSubrouter = r.pathPrefix("/api").subrouter();
  // CORS first: a preflight carries no Authorization header and must be
  // answered before the auth middleware; the catch-all makes it match.
  apiSubrouter.use(newDashboardCorsMiddleware());
  apiSubrouter
    .pathPrefix("/")
    .handlerFunc(async (): Promise<Response> =>
      new Response(null, { status: 200 }),
    )
    .methods("OPTIONS");
  apiSubrouter.use(newBodyLimitMiddleware(maxApiBody));
  apiSubrouter.use(
    newAuthMiddleware(
      container.dashboardAuthService,
      container.cliAuthService,
    ),
  );

  // adminOnly guards the global administration surface (users, roles,
  // license, SSO, app creation).
  const adminOnly = newAdminMiddleware();

  registerOAuthApiRoutes(apiSubrouter, container);
  registerAccountRoutes(apiSubrouter, container, adminOnly);
  registerAppRoutes(apiSubrouter, container);

  return mountPublicPath(r, container);
}
