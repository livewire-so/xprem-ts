// Routing-matrix differential for the D-6 gorilla/mux subset. Expected
// values were probed against gorilla/mux v1.8.1 on 2027-01-01, with
// the production registration order for the full-router cases: empty
// segments do not fill a {VAR}, "." / ".." do, PathPrefix matches as a
// string prefix, and the 405 rule is mux's MatchErr state machine -- a
// recorded method mismatch is cleared by ANY later matcher that
// matches (inherited subrouter prefixes included), so most
// wrong-method requests in the production table are 404, not 405. No
// middleware runs on 404/405.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpHandler } from "../mcp/handler.ts";
import { newRequestScope, type Handler } from "../middleware/http.ts";
import type { OAuthHandler } from "../oauth/handler.ts";
import { OAuthService } from "../oauth/service.ts";
import { decodeRawTargetPath, MuxRouter, newRouter } from "./router.ts";
import { makeContainer, serve, setupConfig } from "./test_helpers.ts";

function probeRouter(): MuxRouter {
  const r = new MuxRouter();
  r.skipClean(true);
  r.use((next: Handler): Handler => async (request, scope) => {
    scope.responseHeaders.set("X-Mw", "1");
    return next(request, scope);
  });
  const api = r.pathPrefix("/api").subrouter();
  api
    .pathPrefix("/")
    .handlerFunc(async (_request, scope) =>
      new Response("catchall vars=" + JSON.stringify(scope.vars)),
    )
    .methods("OPTIONS");
  api
    .handleFunc("/apps/{APP_ID}", async (_request, scope) =>
      new Response(`app=${JSON.stringify(scope.vars["APP_ID"])}`),
    )
    .methods("GET");
  api
    .handleFunc("/apps/{APP_ID}/", async (_request, scope) =>
      new Response(`appslash=${JSON.stringify(scope.vars["APP_ID"])}`),
    )
    .methods("GET");
  r.pathPrefix("/dashboard").handlerFunc(async (_request, scope) =>
    new Response("dash " + scope.path),
  );
  r.handleFunc("/x/{V}/y", async (_request, scope) =>
    new Response(`v=${JSON.stringify(scope.vars["V"])}`),
  ).methods("GET");
  r.handleFunc("/only-get", async () => new Response("ok")).methods("GET");
  return r;
}

// [method, rawTarget, status, body]
const matrix: [string, string, number, string][] = [
  ["GET", "/api/apps/", 404, "404 page not found\n"],
  ["GET", "/api/apps//", 404, "404 page not found\n"],
  ["GET", "/api/apps/../", 200, 'appslash=".."'],
  ["GET", "/api/apps/%2e%2e", 200, 'app=".."'],
  ["GET", "/api/apps/.", 200, 'app="."'],
  ["GET", "/dashboardfoo", 200, "dash /dashboardfoo"],
  ["GET", "/x//y", 404, "404 page not found\n"],
  ["GET", "/x/%2F/y", 404, "404 page not found\n"],
  ["POST", "/only-get", 405, ""],
  ["POST", "/api/unknown", 404, "404 page not found\n"],
  ["OPTIONS", "/api/unknown", 200, "catchall vars={}"],
  ["GET", "/api/apps/a%2Fb", 404, "404 page not found\n"],
  ["HEAD", "/only-get", 405, ""],
  ["GET", "//only-get", 404, "404 page not found\n"],
  ["GET", "/./only-get", 404, "404 page not found\n"],
];

test("routing matrix matches gorilla/mux SkipClean semantics", async () => {
  const router = probeRouter();
  for (const [method, target, status, body] of matrix) {
    const response = await serve(router, method, target);
    assert.equal(response.status, status, `${method} ${target}`);
    assert.equal(await response.text(), body, `${method} ${target}`);
    if (status === 404 || status === 405) {
      assert.equal(response.headers.get("X-Mw"), null, `${method} ${target} mw`);
    } else {
      assert.equal(response.headers.get("X-Mw"), "1", `${method} ${target} mw`);
    }
    if (status === 404) {
      assert.equal(
        response.headers.get("Content-Type"),
        "text/plain; charset=utf-8",
      );
      assert.equal(
        response.headers.get("X-Content-Type-Options"),
        "nosniff",
      );
    }
  }
});

test("registration order wins over specificity", async () => {
  const r = new MuxRouter();
  r.skipClean(true);
  r.handleFunc("/things/{ID}", async (_req, scope) =>
    new Response("var " + scope.vars["ID"]),
  ).methods("GET");
  r.handleFunc("/things/special", async () => new Response("special"))
    .methods("GET");
  const response = await serve(r, "GET", "/things/special");
  assert.equal(await response.text(), "var special");
});

test("later method match beats earlier method mismatch", async () => {
  const r = new MuxRouter();
  r.handleFunc("/direct", async () => new Response("get")).methods("GET");
  r.handleFunc("/direct", async () => new Response("post")).methods("POST");
  assert.equal(await (await serve(r, "POST", "/direct")).text(), "post");
  assert.equal((await serve(r, "PUT", "/direct")).status, 405);
});

test("match-time middleware wraps routes registered before Use", async () => {
  const r = new MuxRouter();
  const api = r.pathPrefix("/api").subrouter();
  api
    .pathPrefix("/")
    .handlerFunc(async () => new Response("catchall"))
    .methods("OPTIONS");
  // Use after registration: gorilla applies it at match time, so the
  // catch-all is wrapped too (PORTING.md section 11 R-2).
  api.use((next: Handler): Handler => async (request, scope) => {
    scope.responseHeaders.set("X-Late", "1");
    return next(request, scope);
  });
  const response = await serve(r, "OPTIONS", "/api/anything");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Late"), "1");
});

test("vars merge across prefix chain, outer wins on collision", async () => {
  const r = new MuxRouter();
  const app = r.pathPrefix("/apps/{APP_ID}").subrouter();
  app
    .handleFunc("/branch/{BRANCH}", async (_req, scope) =>
      new Response(JSON.stringify(scope.vars)),
    )
    .methods("GET");
  const response = await serve(r, "GET", "/apps/app-1/branch/production");
  assert.deepEqual(JSON.parse(await response.text()), {
    APP_ID: "app-1",
    BRANCH: "production",
  });
});

test("regex-pattern variable registration throws", () => {
  const r = new MuxRouter();
  assert.throws(
    () => r.handleFunc("/x/{ID:[0-9]+}", async () => new Response("")),
    /regex-pattern variable/,
  );
});

test("full router: infra, client, auth gates, 404/405 shapes", async () => {
  setupConfig({ BASE_URL: "https://ota.example.com" });
  const router = newRouter(makeContainer());

  assert.equal((await serve(router, "GET", "/hc")).status, 200);
  assert.equal((await serve(router, "GET", "/ready")).status, 200);
  assert.equal((await serve(router, "POST", "/hc")).status, 404);
  assert.equal((await serve(router, "GET", "/manifest")).status, 200);
  assert.equal((await serve(router, "GET", "/nope")).status, 404);

  // /api without a session: auth middleware refuses before handlers.
  const unauthenticated = await serve(router, "GET", "/api/me");
  assert.equal(unauthenticated.status, 401);

  // Preflight: CORS answers before auth, catch-all matches unknown paths.
  const preflight = await serve(router, "OPTIONS", "/api/me", {
    Origin: "http://localhost:5173",
  });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Origin"),
    "http://localhost:5173",
  );
  const preflightUnknown = await serve(router, "OPTIONS", "/api/unknown", {
    Origin: "http://localhost:5173",
  });
  assert.equal(preflightUnknown.status, 204);

  // Unknown /api path with a session: 404 (catchall is OPTIONS-only and a
  // prefix mismatch is not a 405).
  const unknown = await serve(router, "POST", "/api/unknown", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(unknown.status, 404);

  // Known path, wrong method: still 404 in the production table --
  // later /api routes' inherited prefix matcher matches and clears
  // the recorded method mismatch (mux MatchErr state machine, probed
  // 2027-01-01). The auth header never gets consulted.
  const wrongMethod = await serve(router, "DELETE", "/api/me", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(wrongMethod.status, 404);

  // Dashboard session reaches account routes; admin-only admits the admin.
  const me = await serve(router, "GET", "/api/me", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(me.status, 200);
  assert.equal(me.headers.get("X-Handler"), "usersHandler.getMeHandler");
  const users = await serve(router, "GET", "/api/users", {
    Authorization: "Bearer member-session",
  });
  assert.equal(users.status, 403);

  // App-scoped AnyViewer route with a session.
  const branches = await serve(router, "GET", "/api/apps/app-1/branches", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(branches.status, 200);
  // Permission route: fail-closed RBAC stub refuses even the admin.
  const createBranch = await serve(
    router,
    "POST",
    "/api/apps/app-1/branches",
    { Authorization: "Bearer valid-session" },
  );
  assert.equal(createBranch.status, 403);
  // Unknown app: resolver 404 problem JSON.
  const unknownApp = await serve(router, "GET", "/api/apps/nope/branches", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(unknownApp.status, 404);
  assert.equal(
    unknownApp.headers.get("Content-Type"),
    "application/problem+json; charset=utf-8",
  );
  // Malformed app id (dot segment fills the var, resolver refuses).
  const dotApp = await serve(router, "GET", "/api/apps/../branches", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(dotApp.status, 400);
});

test("full router: route inventory has no regex variables", () => {
  setupConfig({ BASE_URL: "https://ota.example.com" });
  const router = newRouter(makeContainer());
  const templates = router.routeTemplates();
  assert.equal(templates.length > 100, true);
  for (const { template } of templates) {
    assert.equal(template.includes(":"), false, template);
  }
  const paths = templates.map((t) => t.template);
  assert.equal(paths.includes("/api/apps/{APP_ID}/branches/{BRANCH}"), true);
  assert.equal(paths.includes("/{APP_ID}/requestUploadUrl/{BRANCH}"), true);
  assert.equal(paths.includes("/observe/{APP_ID}/{PROJECT_ID}/v1/logs"), true);
});

test("production order: MatchErr state machine decides 404 vs 405", async () => {
  // Probed against gorilla/mux v1.8.1 with the production registration
  // order (metrics, MCP, OAuth and dashboard assets present) on
  // 2027-01-01. A wrong method is 405 only when no later matcher
  // matches; inherited subrouter prefixes match often, so most of
  // these are 404.
  setupConfig({ BASE_URL: "https://ota.example.com" });
  const handler: Handler = async () => new Response("ok");
  const router = newRouter(
    makeContainer({
      mcpHandler: { globalHandler: handler } as unknown as McpHandler,
      oauthService: new OAuthService(
        {
          insertOAuthClient: async () => undefined,
          getOAuthClient: async () => {
            throw new Error("not found");
          },
        },
        {
          insertOAuthAuthorizationCode: async () => undefined,
          consumeOAuthAuthorizationCode: async () => {
            throw new Error("not found");
          },
          deleteExpiredOAuthAuthorizationCodes: async () => undefined,
        },
        null,
        null,
        { secret: "test-secret" },
      ),
      oauthHandler: {
        protectedResourceMetadata: handler,
        authorizationServerMetadata: handler,
        registerClient: handler,
        token: handler,
        authorize: handler,
        consent: handler,
      } as unknown as OAuthHandler,
      dashboardAssets: {
        enabled: true,
        dashboardPath: "/srv/dashboard",
        readFile: async () => new TextEncoder().encode("<head></head>"),
      },
    }),
  );
  const cases: [string, string, number][] = [
    ["POST", "/hc", 404],
    ["PUT", "/mcp", 404],
    ["GET", "/app1/requestUploadUrl/prod", 404],
    ["DELETE", "/api/me", 404],
    ["DELETE", "/api/apps/x/branches", 404],
    ["POST", "/unknown", 404],
    ["GET", "/auth/login", 404],
    ["DELETE", "/auth/login", 404],
    ["POST", "/api/unknown", 404],
    ["GET", "/observe/a/b/v1/logs", 404],
    ["HEAD", "/hc", 404],
    // No later matcher matches after these recordings: 405 stands.
    ["GET", "/oauth/token", 405],
    ["POST", "/manifest", 405],
  ];
  for (const [method, target, status] of cases) {
    const response = await serve(router, method, target);
    assert.equal(response.status, status, `${method} ${target}`);
    if (status === 405) assert.equal(await response.text(), "");
  }
});

test("405 survives when nothing later matches (synthetic)", async () => {
  const prefix = new MuxRouter();
  prefix.skipClean(true);
  prefix
    .pathPrefix("/dash")
    .methods("GET")
    .handlerFunc(async () => new Response("dash"));
  assert.equal((await serve(prefix, "POST", "/dashfoo")).status, 405);
  assert.equal((await serve(prefix, "GET", "/dashfoo")).status, 200);

  const single = new MuxRouter();
  single.skipClean(true);
  single.handleFunc("/only-get", async () => new Response("ok")).methods("GET");
  assert.equal((await serve(single, "POST", "/only-get")).status, 405);
  assert.equal((await serve(single, "POST", "/unknown")).status, 404);
  // Request method is verbatim; registration upper-cases. (Fetch
  // Request normalizes "get" to "GET" at construction, so the raw
  // method is injected past it: the router itself must not fold case.
  // Whether the entry layer can even deliver a lowercase method is a
  // recorded platform divergence.)
  const rawGet = new Request("http://test/only-get");
  Object.defineProperty(rawGet, "method", { value: "get" });
  const rawResponse = await single.serve(
    rawGet,
    newRequestScope({ path: "/only-get" }),
  );
  assert.equal(rawResponse.status, 405);
  const lower = new MuxRouter();
  lower.handleFunc("/m", async () => new Response("ok")).methods("get");
  assert.equal((await serve(lower, "GET", "/m")).status, 200);
});

test("Methods twice ANDs; zero-matcher route overrides a mismatch", async () => {
  const both = new MuxRouter();
  both.skipClean(true);
  both
    .handleFunc("/m", async () => new Response("ok"))
    .methods("GET")
    .methods("POST");
  assert.equal((await serve(both, "GET", "/m")).status, 405);
  assert.equal((await serve(both, "POST", "/m")).status, 405);

  const catchAll = new MuxRouter();
  catchAll.skipClean(true);
  catchAll.handleFunc("/only", async () => new Response("only")).methods("GET");
  catchAll.newRoute().handlerFunc(async () => new Response("catch"));
  const overridden = await serve(catchAll, "POST", "/only");
  assert.equal(overridden.status, 200);
  assert.equal(await overridden.text(), "catch");
});

test("outer prefix variable wins a name collision", async () => {
  const r = new MuxRouter();
  r.skipClean(true);
  const sub = r.pathPrefix("/apps/{APP_ID}").subrouter();
  sub
    .handleFunc("/x/{APP_ID}", async (_req, scope) =>
      new Response(scope.vars["APP_ID"]),
    )
    .methods("GET");
  const response = await serve(r, "GET", "/apps/outer/x/inner");
  assert.equal(await response.text(), "outer");
  // Within one template the later segment wins (extractVars order).
  const same = new MuxRouter();
  same.handleFunc("/{V}/{V}", async (_req, scope) => new Response(scope.vars["V"]));
  assert.equal(await (await serve(same, "GET", "/first/second")).text(), "second");
});

test("template validation: relaxed names, dead routes for mux errors", async () => {
  for (const [template, target, want] of [
    ["/x/{user-id}", "/x/abc", "abc"],
    ["/x/{유니코드}", "/x/abc", "abc"],
  ] as const) {
    const r = new MuxRouter();
    r.skipClean(true);
    r.handleFunc(template, async (_req, scope) =>
      new Response(Object.values(scope.vars)[0]),
    ).methods("GET");
    const response = await serve(r, "GET", target);
    assert.equal(response.status, 200, template);
    assert.equal(await response.text(), want, template);
  }
  // Templates mux rejects are dead routes, not bootstrap throws.
  for (const template of ["/x/{}", "/x/{V", "noslash", "/x/}y{"]) {
    const r = new MuxRouter();
    r.skipClean(true);
    r.handleFunc(template, async () => new Response("ok")).methods("GET");
    assert.equal((await serve(r, "GET", "/x/abc")).status, 404, template);
    assert.equal((await serve(r, "GET", "/noslash")).status, 404, template);
  }
});

test("SkipClean false redirects to the cleaned path, query preserved", async () => {
  const r = new MuxRouter(); // skipClean defaults false, as in mux
  r.handleFunc("/a/b", async () => new Response("ab")).methods("GET");
  const cases: [string, string, number, string | null][] = [
    ["GET", "/a//b?x=1&y=2", 301, "/a/b?x=1&y=2"],
    ["GET", "/a/./b", 301, "/a/b"],
    ["POST", "/a//b?x=1", 301, "/a/b?x=1"],
    ["GET", "//", 301, "/"],
    ["GET", "/a/../a/b?z=%20", 301, "/a/b?z=%20"],
    ["GET", "/a/b/", 404, null],
    ["GET", "/a/b", 200, null],
  ];
  for (const [method, target, status, location] of cases) {
    const response = await serve(r, method, target);
    assert.equal(response.status, status, `${method} ${target}`);
    assert.equal(response.headers.get("Location"), location, target);
    if (status === 301) assert.equal(await response.text(), "");
  }
});

test("trailing-slash prefix trims when merging child templates", async () => {
  const r = new MuxRouter();
  r.skipClean(true);
  const sub = r.pathPrefix("/api/").subrouter();
  sub.handleFunc("/me", async () => new Response("me")).methods("GET");
  sub.handleFunc("", async () => new Response("empty")).methods("GET");
  assert.equal((await serve(r, "GET", "/api/me")).status, 200);
  assert.equal((await serve(r, "GET", "/api//me")).status, 404);
  assert.equal((await serve(r, "GET", "/api/")).status, 404);
  assert.equal((await serve(r, "GET", "/api")).status, 404);
});

test("decodeRawTargetPath: absolute-form and invalid UTF-8", () => {
  const request = new Request("http://test/");
  const decode = (raw: string) => decodeRawTargetPath(request, raw);
  assert.deepEqual(decode("http://host"), { path: "", rawQuery: "" });
  assert.deepEqual(decode("http://host?x=1"), { path: "", rawQuery: "x=1" });
  assert.deepEqual(decode("http://user@host:8080/a/b?x=1"), {
    path: "/a/b",
    rawQuery: "x=1",
  });
  // "://" inside an origin-form path is not a scheme.
  assert.deepEqual(decode("/redirect/http://example.com"), {
    path: "/redirect/http://example.com",
    rawQuery: "",
  });
  assert.deepEqual(decode("*"), { path: "*", rawQuery: "" });
  // Invalid bytes stay distinct and never collide with U+FFFD.
  const ff = decode("/x/%FF").path;
  const fe = decode("/x/%FE").path;
  const replacement = decode("/x/%EF%BF%BD").path;
  assert.notEqual(ff, fe);
  assert.notEqual(ff, replacement);
  assert.equal(replacement, "/x/�");
  // Overlong encoding of "/" is not a slash.
  assert.notEqual(decode("/x/%C0%AF").path, "/x//");
  assert.equal(decode("/x/%2F").path, "/x//");
});
