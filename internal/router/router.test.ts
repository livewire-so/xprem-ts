// Routing-matrix differential for the D-6 gorilla/mux subset. Expected
// values were probed against the Go original (gorilla/mux v1.8.1,
// SkipClean(true)) on 2027-01-01: empty segments do not fill a {VAR},
// "." / ".." do, PathPrefix matches as a string prefix, a method mismatch
// on an exact template is 405 with an empty body, a mismatch on the
// PathPrefix OPTIONS catch-all is 404, and no middleware runs on 404/405.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newRequestScope, type Handler } from "../middleware/http.ts";
import { MuxRouter, newRouter } from "./router.ts";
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

test("vars merge across prefix chain, inner wins on collision", async () => {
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
  assert.equal((await serve(router, "POST", "/hc")).status, 405);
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

  // Known path, wrong method: 405 empty body.
  const wrongMethod = await serve(router, "DELETE", "/api/me", {
    Authorization: "Bearer valid-session",
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(await wrongMethod.text(), "");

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
