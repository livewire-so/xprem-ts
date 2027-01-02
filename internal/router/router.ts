// Port of internal/router/router.go, plus the ported gorilla/mux subset
// D-6 froze (docs/porting/interface-decisions.md section 6, PORTING.md section 11).
// The matcher is a tree-recursive port of mux v1.8.1 Router.Match /
// Route.Match, not a flattened approximation, because the 405 rule is a
// state machine over matchers in registration order:
//
// - a method mismatch is recorded locally by the route whose other
//   matchers all matched, then published to the shared MatchErr;
// - ANY later matcher that matches (including an inherited subrouter
//   prefix matcher, and including a method matcher) clears a recorded
//   method mismatch, so a wrong-method request is 405 only when no
//   matcher anywhere after the recording route matches;
// - a subrouter that matches nothing publishes ErrNotFound, which the
//   parent route clears when its subrouter matcher fails; a subrouter
//   method mismatch survives to the parent;
// - variables are extracted at every route level on the way back up, so
//   an outer prefix variable wins over an inner variable of the same
//   name (the parent's setMatch overwrites the child's);
// - registration order wins over specificity; SkipClean(true) matches on
//   the unclean decoded path ("." / ".." can fill a {VAR}, a trailing
//   slash is a different path); SkipClean(false) answers 301 to the
//   cleaned path with the query preserved, before any middleware;
// - {VAR} is [^/]+; a variable name is anything non-empty without a
//   colon ("{user-id}", unicode names included). A template mux rejects
//   (empty name, unbalanced braces, no leading slash) makes the route
//   dead: it never matches and later builder calls on it are no-ops,
//   exactly Go's route.err. The one deliberate divergence is
//   {VAR:regex}: registration throws at bootstrap instead of silently
//   treating "VAR:regex" as a name (PORTING.md section 11);
// - Methods() appends a matcher each call, so two calls AND (a route
//   declared GET then POST matches neither). Registration upper-cases
//   method names; the request method is compared verbatim, so a
//   lowercase "get" request does not match a GET route, as in Go;
// - match-time middleware: a router's Use chain wraps every route in its
//   subtree, including routes registered before the Use call, outermost
//   router first, Use order within a router. No middleware runs on the
//   404/405 answers;
// - matching is on the decoded path from the raw request target the
//   entry point passes in scope (decodeRawTargetPath below); %2F is a
//   segment separator because decoding happens before matching. HEAD
//   body suppression is the entry/platform layer's, not the router's.
//
// Expected values in router.test.ts were probed against gorilla/mux
// v1.8.1 with the production registration order on 2027-01-01.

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
import { pathClean } from "../gostd/path.ts";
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

// MatchErr is mux's RouteMatch.MatchErr reduced to its two values.
type MatchErr = "method" | "notfound" | null;

interface RouteMatchState {
  err: MatchErr;
  handler: Handler | null;
  // Middleware wrapping accumulated the way Go wraps match.Handler: each
  // Router.Match level prepends its Use chain (execution order,
  // outermost first).
  middlewareChain: MiddlewareFunc[];
  vars: Record<string, string>;
}

type Matcher =
  | { kind: "path"; regex: RegExp }
  | { kind: "method"; methods: string[] }
  | { kind: "router"; router: MuxRouter };

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// braceIndices is mux's: first-level curly brace spans, level counting so
// balanced braces may sit inside a variable name.
function braceIndices(s: string): [number, number][] | null {
  let level = 0;
  let idx = 0;
  const idxs: [number, number][] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "{") {
      level++;
      if (level === 1) idx = i;
    } else if (s[i] === "}") {
      level--;
      if (level === 0) {
        idxs.push([idx, i + 1]);
      } else if (level < 0) {
        return null;
      }
    }
  }
  if (level !== 0) return null;
  return idxs;
}

// compileTemplate turns a merged mux template into a regexp, or returns
// null where mux records a route error (the route is dead). Variables
// may sit inside a segment; the value pattern is [^/]+.
function compileTemplate(
  template: string,
  isPrefix: boolean,
): { regex: RegExp; varNames: string[] } | null {
  const idxs = braceIndices(template);
  if (idxs === null) return null;
  const varNames: string[] = [];
  let pattern = "^";
  let end = 0;
  for (const [open, close] of idxs) {
    const raw = template.slice(end, open);
    end = close;
    const inner = template.slice(open + 1, close - 1);
    const colon = inner.indexOf(":");
    const name = colon >= 0 ? inner.slice(0, colon) : inner;
    if (name === "") return null;
    if (colon >= 0) {
      throw new PortError(
        `router: regex-pattern variable {${inner}} in template ` +
          `${JSON.stringify(template)} is not supported (PORTING.md section 11)`,
      );
    }
    pattern += escapeRegExpLiteral(raw) + "([^/]+)";
    varNames.push(name);
  }
  pattern += escapeRegExpLiteral(template.slice(end));
  if (!isPrefix) pattern += "$";
  return { regex: new RegExp(pattern), varNames };
}

// MuxRoute is mux.Route: an ordered matcher list (inherited matchers
// first), an optional handler, and the merged path template whose
// variables this level extracts on a match.
class MuxRoute {
  matchers: Matcher[];
  handler: Handler | null = null;
  template: string;
  varsRegex: RegExp | null;
  varNames: string[];
  dead = false;

  constructor(init: {
    matchers: Matcher[];
    template: string;
    varsRegex: RegExp | null;
    varNames: string[];
  }) {
    this.matchers = init.matchers;
    this.template = init.template;
    this.varsRegex = init.varsRegex;
    this.varNames = init.varNames;
  }

  // addRegexpMatcher (path/prefix): the new template merges onto the
  // inherited one with trailing slashes trimmed from the inherited
  // half, and replaces the variable template. A template mux rejects
  // kills the route instead of throwing.
  addPath(template: string, isPrefix: boolean): void {
    if (this.dead) return;
    if (template.length > 0 && template[0] !== "/") {
      this.dead = true;
      return;
    }
    const merged =
      this.template === ""
        ? template
        : this.template.replace(/\/+$/, "") + template;
    const compiled = compileTemplate(merged, isPrefix);
    if (compiled === null) {
      this.dead = true;
      return;
    }
    this.template = merged;
    this.varsRegex = compiled.regex;
    this.varNames = compiled.varNames;
    this.matchers.push({ kind: "path", regex: compiled.regex });
  }

  // Route.Match, verbatim in structure (see the file header).
  match(
    request: Request,
    scope: RequestScope,
    state: RouteMatchState,
  ): boolean {
    if (this.dead) return false;
    let localErr: MatchErr = null;
    for (const matcher of this.matchers) {
      if (!matcherMatches(matcher, request, scope, state)) {
        if (matcher.kind === "method") {
          localErr = "method";
          continue;
        }
        // Ignore ErrNotFound from a subrouter: it must not poison a
        // later matching route's middleware.
        if (state.err === "notfound") state.err = null;
        return false;
      }
      // Any matcher that matches clears a method mismatch an earlier
      // route recorded.
      if (state.err === "method") state.err = null;
    }
    if (localErr !== null) {
      state.err = localErr;
      return false;
    }
    if (state.err === "method" && this.handler !== null) {
      // A route with no matchers at all reaches here with the recorded
      // mismatch still standing; its handler overrides the mismatch.
      state.err = null;
      state.handler = this.handler;
      state.middlewareChain = [];
    }
    if (state.handler === null) {
      state.handler = this.handler;
    }
    // setMatch: this level's variables overwrite the child's, so an
    // outer prefix variable wins a name collision.
    if (this.varsRegex !== null) {
      const match = this.varsRegex.exec(scope.path);
      if (match !== null) {
        this.varNames.forEach((name, index) => {
          state.vars[name] = match[index + 1];
        });
      }
    }
    return true;
  }
}

function matcherMatches(
  matcher: Matcher,
  request: Request,
  scope: RequestScope,
  state: RouteMatchState,
): boolean {
  switch (matcher.kind) {
    case "path":
      return matcher.regex.test(scope.path);
    case "method":
      // Verbatim comparison: registration upper-cases, requests do not.
      return matcher.methods.includes(request.method);
    case "router":
      return matcher.router.matchRoutes(request, scope, state);
  }
}

export class RouteBuilder {
  private readonly router: MuxRouter;
  private readonly route: MuxRoute;

  constructor(router: MuxRouter, route: MuxRoute) {
    this.router = router;
    this.route = route;
  }

  methods(...methods: string[]): RouteBuilder {
    if (!this.route.dead) {
      this.route.matchers.push({
        kind: "method",
        methods: methods.map((m) => m.toUpperCase()),
      });
    }
    return this;
  }

  handler(handler: Handler): RouteBuilder {
    if (!this.route.dead) this.route.handler = handler;
    return this;
  }

  handlerFunc(handler: Handler): RouteBuilder {
    return this.handler(handler);
  }

  path(template: string): RouteBuilder {
    this.route.addPath(template, false);
    return this;
  }

  pathPrefix(template: string): RouteBuilder {
    this.route.addPath(template, true);
    return this;
  }

  subrouter(): MuxRouter {
    return this.router.childRouter(this.route);
  }
}

export class MuxRouter {
  private readonly routes: MuxRoute[] = [];
  private readonly middlewares: MiddlewareFunc[] = [];
  // Configuration new routes inherit: the parent route's matchers and
  // merged template, snapshotted when the subrouter was created (Go
  // copyRouteConf).
  private readonly inheritedMatchers: Matcher[];
  private readonly inheritedTemplate: string;
  private readonly inheritedVarsRegex: RegExp | null;
  private readonly inheritedVarNames: string[];
  private skipCleanFlag: boolean;

  constructor(init?: {
    inheritedMatchers?: Matcher[];
    inheritedTemplate?: string;
    inheritedVarsRegex?: RegExp | null;
    inheritedVarNames?: string[];
    skipClean?: boolean;
  }) {
    this.inheritedMatchers = init?.inheritedMatchers ?? [];
    this.inheritedTemplate = init?.inheritedTemplate ?? "";
    this.inheritedVarsRegex = init?.inheritedVarsRegex ?? null;
    this.inheritedVarNames = init?.inheritedVarNames ?? [];
    this.skipCleanFlag = init?.skipClean ?? false;
  }

  skipClean(value: boolean): MuxRouter {
    this.skipCleanFlag = value;
    return this;
  }

  use(...middlewares: MiddlewareFunc[]): void {
    this.middlewares.push(...middlewares);
  }

  childRouter(parentRoute: MuxRoute): MuxRouter {
    const child = new MuxRouter({
      inheritedMatchers: [...parentRoute.matchers],
      inheritedTemplate: parentRoute.template,
      inheritedVarsRegex: parentRoute.varsRegex,
      inheritedVarNames: [...parentRoute.varNames],
      skipClean: this.skipCleanFlag,
    });
    if (!parentRoute.dead) {
      parentRoute.matchers.push({ kind: "router", router: child });
    }
    return child;
  }

  private createRoute(): MuxRoute {
    const route = new MuxRoute({
      matchers: [...this.inheritedMatchers],
      template: this.inheritedTemplate,
      varsRegex: this.inheritedVarsRegex,
      varNames: [...this.inheritedVarNames],
    });
    this.routes.push(route);
    return route;
  }

  handle(path: string, handler: Handler): RouteBuilder {
    const builder = new RouteBuilder(this, this.createRoute());
    builder.path(path);
    builder.handler(handler);
    return builder;
  }

  handleFunc(path: string, handler: Handler): RouteBuilder {
    return this.handle(path, handler);
  }

  path(path: string): RouteBuilder {
    const builder = new RouteBuilder(this, this.createRoute());
    builder.path(path);
    return builder;
  }

  pathPrefix(prefix: string): RouteBuilder {
    const builder = new RouteBuilder(this, this.createRoute());
    builder.pathPrefix(prefix);
    return builder;
  }

  methods(...methods: string[]): RouteBuilder {
    const builder = new RouteBuilder(this, this.createRoute());
    builder.methods(...methods);
    return builder;
  }

  // newRoute mirrors mux Router.NewRoute(): an empty route (inherited
  // matchers only) whose builder creates the subrouter.
  newRoute(): RouteBuilder {
    return new RouteBuilder(this, this.createRoute());
  }

  // routeTemplates is the registered inventory, in registration order
  // (depth-first through subrouters), for the route-pattern lint and
  // the routing-matrix judge. Only routes carrying a handler are
  // listed; a subrouter route itself is not a leaf.
  routeTemplates(): { template: string; methods: string[] | null }[] {
    const out: { template: string; methods: string[] | null }[] = [];
    const walk = (router: MuxRouter): void => {
      for (const route of router.routes) {
        for (const matcher of route.matchers) {
          if (matcher.kind === "router") walk(matcher.router);
        }
        if (route.handler !== null) {
          const methods: string[] = [];
          for (const matcher of route.matchers) {
            if (matcher.kind === "method") methods.push(...matcher.methods);
          }
          out.push({
            template: route.template,
            methods: methods.length === 0 ? null : methods,
          });
        }
      }
    };
    walk(this);
    return out;
  }

  // asHandler exposes the router as a Handler (mountPublicPath's stripped
  // inner router). Matching continues on scope.path.
  asHandler(): Handler {
    return (request: Request, scope: RequestScope): Promise<Response> =>
      this.serve(request, scope);
  }

  // Router.Match: first matching route wins; this router's Use chain
  // wraps the handler only on a clean match.
  matchRoutes(
    request: Request,
    scope: RequestScope,
    state: RouteMatchState,
  ): boolean {
    for (const route of this.routes) {
      if (route.match(request, scope, state)) {
        if (state.err === null) {
          state.middlewareChain = [
            ...this.middlewares,
            ...state.middlewareChain,
          ];
        }
        return true;
      }
    }
    if (state.err === "method") return false;
    state.err = "notfound";
    return false;
  }

  async serve(request: Request, scope: RequestScope): Promise<Response> {
    if (!this.skipCleanFlag) {
      const cleaned = cleanPath(scope.path);
      if (cleaned !== scope.path) {
        // mux ServeHTTP: 301 to the cleaned path, query preserved, no
        // body, no middleware. Go re-encodes through url.URL.String;
        // the decoded path and raw query are joined verbatim here, so
        // a path needing re-escaping (a decoded space, say) is a
        // recorded divergence of the entry shape, not of the rule.
        const location =
          cleaned + (scope.rawQuery === "" ? "" : "?" + scope.rawQuery);
        return new Response(null, {
          status: 301,
          headers: { Location: location },
        });
      }
    }
    const state: RouteMatchState = {
      err: null,
      handler: null,
      middlewareChain: [],
      vars: { ...scope.vars },
    };
    const matched = this.matchRoutes(request, scope, state);
    if (!matched || state.handler === null) {
      // Method mismatch: 405 with an empty body; no match (or a matched
      // route with no handler): Go 404 bytes. Neither runs middleware,
      // so logging does not observe unmatched requests.
      if (matched === false && state.err === "method") {
        return new Response(null, { status: 405 });
      }
      return httpNotFound();
    }
    const matchedScope = withScope(scope, { vars: state.vars });
    let handler: Handler = state.handler;
    for (let i = state.middlewareChain.length - 1; i >= 0; i--) {
      handler = state.middlewareChain[i](handler);
    }
    const response = await handler(request, matchedScope);
    return mergeScopeHeaders(response, matchedScope.responseHeaders);
  }
}

// mux cleanPath: canonical form, trailing slash preserved.
function cleanPath(p: string): string {
  if (p === "") return "/";
  const rooted = p.startsWith("/") ? p : "/" + p;
  let cleaned = pathClean(rooted);
  if (rooted.endsWith("/") && cleaned !== "/") cleaned += "/";
  return cleaned;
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
// Absolute-form with no path (http://host, http://host?x=1) yields the
// empty path Go's url.ParseRequestURI produces, not "/": it matches no
// slash template. Without a raw target (null), the platform-normalized
// Request.url decides: a recorded per-runtime divergence
// (interface-decisions.md section 6), never a reconstructed "raw" target.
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
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(target);
  if (absolute !== null) {
    const rest = target.slice(absolute[0].length);
    const pathStart = rest.search(/[/?]/);
    target = pathStart >= 0 ? rest.slice(pathStart) : "";
  }
  const queryStart = target.indexOf("?");
  const rawPath = queryStart >= 0 ? target.slice(0, queryStart) : target;
  const rawQuery = queryStart >= 0 ? target.slice(queryStart + 1) : "";
  return { path: percentDecodePath(rawPath), rawQuery };
}

// percentDecodePath decodes %XX escapes to bytes, then reads the bytes
// as UTF-8 the way Go's URL.Path holds them. Valid UTF-8 (including a
// literal U+FFFD) decodes to its characters; each byte that is not part
// of a valid sequence maps to U+E000+byte instead of U+FFFD, so
// distinct invalid bytes stay distinct and never collide with a real
// replacement character the way a lossy decoder would let them. The
// recorded divergence: such a path segment carries private-use code
// points where Go carries raw bytes, so it matches no template literal
// and no app id, but it also does not round-trip through TextEncoder.
function percentDecodePath(path: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < path.length; i++) {
    const hex = path.slice(i + 1, i + 3);
    if (path[i] === "%" && /^[0-9a-fA-F]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      // Encode by code point so surrogate pairs stay one character.
      const ch = String.fromCodePoint(path.codePointAt(i) as number);
      for (const b of encoder.encode(ch)) bytes.push(b);
      i += ch.length - 1;
    }
  }
  return decodeUtf8Bytes(bytes);
}

function decodeUtf8Bytes(bytes: number[]): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i++;
      continue;
    }
    let length = 0;
    let codePoint = 0;
    let min = 0;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      length = 2;
      codePoint = b0 & 0x1f;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      length = 3;
      codePoint = b0 & 0x0f;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      length = 4;
      codePoint = b0 & 0x07;
      min = 0x10000;
    }
    let valid = length > 0 && i + length <= bytes.length;
    if (valid) {
      for (let j = 1; j < length; j++) {
        const b = bytes[i + j];
        if (b < 0x80 || b > 0xbf) {
          valid = false;
          break;
        }
        codePoint = (codePoint << 6) | (b & 0x3f);
      }
    }
    if (
      valid &&
      (codePoint < min ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff))
    ) {
      valid = false;
    }
    if (!valid) {
      out += String.fromCharCode(0xe000 + b0);
      i++;
      continue;
    }
    out += String.fromCodePoint(codePoint);
    i += length;
  }
  return out;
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
