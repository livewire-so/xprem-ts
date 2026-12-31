import assert from "node:assert/strict";
import { test } from "node:test";
import {
  branchVar,
  healthCheck,
  maxAPIBody,
  maxPublishBody,
  newRouter,
  type AppContainer,
  type Handler,
  type Middleware,
  type Router,
} from "../src/internal/router/router.ts";

function fixture(geo = false) {
  const events: string[] = [];
  const setup: string[] = [];
  const container: AppContainer = {
    dashboardAuthService: Symbol("dashboard"),
    cliAuthService: Symbol("cli"),
  };
  const trace = (name: string): Middleware => (next) => async (request, vars) => {
    events.push(name);
    const response = await next(request, vars);
    events.push(name + " exit");
    return response;
  };
  const cors: Middleware = (next) => (request, vars) => {
    events.push("cors");
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { "Access-Control-Allow-Origin": "https://dashboard.example" },
      });
    }
    return next(request, vars);
  };
  const handler = (name: string): Handler => () => {
    events.push(name);
    return new Response(name);
  };
  const register = (name: string, routes?: (r: Router) => void) =>
    (r: Router, app?: AppContainer): void => {
      setup.push(name);
      if (app !== undefined) {
        assert.equal(app, container);
      }
      routes?.(r);
    };
  const router = newRouter(container, {
    loggingMiddleware: trace("logging"),
    requestMetaMiddleware: trace("request-meta"),
    getGeoMiddleware() {
      setup.push("geo lookup");
      return geo ? trace("geo") : null;
    },
    registerInfraRoutes: register("infra", (r) => {
      r.handleFunc("/hc", healthCheck).methods("GET");
    }),
    registerMcpRoutes: register("mcp"),
    registerPublishRoutes: register("publish", (r) => {
      const publish = r.pathPrefix("/publish").subrouter();
      publish.use(trace("publish body-limit"));
      publish.use(trace("publish auth"));
      publish.handleFunc("/" + branchVar, (_request, vars) => new Response(vars.BRANCH)).methods("POST");
    }),
    registerIngestRoutes: register("ingest"),
    registerClientRoutes: register("client", (r) => {
      r.handleFunc("/updates/latest", handler("latest")).methods("GET");
    }),
    registerPreAuthRoutes: register("pre-auth", (r) => {
      r.handleFunc("/api/session", handler("public session")).methods("POST");
      r.handleFunc("/api/public-launch", handler("public preflight")).methods("OPTIONS");
    }),
    registerOAuthRoutes: register("oauth"),
    registerDashboardAssets: register("dashboard assets", (r) => {
      r.handleFunc("/", handler("dashboard root")).methods("GET");
    }),
    newDashboardCorsMiddleware() {
      setup.push("new cors");
      return cors;
    },
    newBodyLimitMiddleware(limit) {
      setup.push("new body-limit");
      assert.equal(limit, 1_048_576n);
      return trace("body-limit");
    },
    newAuthMiddleware(dashboard, cli) {
      setup.push("new auth");
      assert.equal(dashboard, container.dashboardAuthService);
      assert.equal(cli, container.cliAuthService);
      return (next) => async (request, vars) => {
        events.push("auth");
        if (request.headers.get("Authorization") === null) {
          return new Response("fixture unauthorized", { status: 401 });
        }
        const response = await next(request, vars);
        events.push("auth exit");
        return response;
      };
    },
    newAdminMiddleware() {
      setup.push("new admin");
      return trace("admin");
    },
    registerOAuthApiRoutes: register("oauth api"),
    registerAccountRoutes(r, app, adminOnly) {
      setup.push("account");
      assert.equal(app, container);
      const account = r.newRoute().subrouter();
      account.handleFunc("/account", handler("account")).methods("GET");
      const admin = account.newRoute().subrouter();
      admin.use(adminOnly);
      admin.handleFunc("/admins", handler("admins")).methods("GET");
    },
    registerAppRoutes: register("app", (r) => {
      r.handleFunc("/apps/{APP_ID}", (_request, vars) => new Response("app " + vars.APP_ID)).methods("GET");
      r.handleFunc("/session", handler("private session")).methods("GET", "POST");
    }),
    mountPublicPath(r, app) {
      setup.push("mount public path");
      assert.equal(app, container);
      return r;
    },
  });

  function request(path: string, method = "GET", authorized = false): Response | Promise<Response> {
    return router.serveHttp(new Request("https://example.test" + path, {
      method,
      headers: authorized ? { Authorization: "fixture credential" } : undefined,
    }), path);
  }
  return { router, setup, events, request };
}

test("NewRouter registers surfaces and middleware constructors in Go order", () => {
  const { setup } = fixture();
  assert.equal(branchVar, "{BRANCH}");
  assert.equal(maxAPIBody, 1_048_576n);
  assert.equal(maxPublishBody, 16_777_216n);
  assert.deepEqual(setup, [
    "geo lookup", "infra", "mcp", "publish", "ingest", "client", "pre-auth", "oauth",
    "dashboard assets", "new cors", "new body-limit", "new auth", "new admin",
    "oauth api", "account", "app", "mount public path",
  ]);
});

test("SkipClean routing matrix preserves raw slashes and dot segments without redirects", async () => {
  const { request } = fixture();
  const matrix = [
    ["/", "GET", 200, "dashboard root"],
    ["/hc", "GET", 200, ""],
    ["/hc/", "GET", 404, "404 page not found\n"],
    ["/updates/latest", "GET", 200, "latest"],
    ["/updates//latest", "GET", 404, "404 page not found\n"],
    ["/updates/./latest", "GET", 404, "404 page not found\n"],
    ["/updates/x/../latest", "GET", 404, "404 page not found\n"],
    ["/updates/%2e/latest", "GET", 404, "404 page not found\n"],
    ["/updates%2Flatest", "GET", 200, "latest"],
    ["/updates/latest/", "GET", 404, "404 page not found\n"],
    ["/publish/a%2Fb", "POST", 404, "404 page not found\n"],
    ["/publish/.", "POST", 200, "."],
    ["/publish/..", "POST", 200, ".."],
    ["//", "GET", 404, "404 page not found\n"],
  ] as const;
  for (const [path, method, status, body] of matrix) {
    const response = await request(path, method);
    assert.equal(response.status, status, path);
    assert.equal(response.headers.get("Location"), null, path);
    assert.equal(await response.text(), body, path);
  }
});

test("route registration order beats specificity and a wrong method leaves later routes eligible", async () => {
  const { router, request } = fixture();
  router.handleFunc("/match/{NAME}", (_request, vars) => new Response("first " + vars.NAME)).methods("GET");
  router.handleFunc("/match/exact", () => new Response("later exact")).methods("GET", "POST");
  assert.equal(await (await request("/match/exact")).text(), "first exact");
  assert.equal(await (await request("/match/exact", "POST")).text(), "later exact");
});

test("publishing extracts the decoded BRANCH segment exactly once", async () => {
  const { request, events } = fixture(true);
  const response = await request("/publish/release%20candidate%252F", "POST");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "release candidate%2F");
  assert.deepEqual(events, [
    "logging", "request-meta", "geo", "publish body-limit", "publish auth",
    "publish auth exit", "publish body-limit exit", "geo exit", "request-meta exit", "logging exit",
  ]);
});

test("method miss and path miss return Go status, headers and body without matched middleware", async () => {
  const { request, events } = fixture(true);
  for (const [path, method] of [
    ["/hc", "HEAD"], ["/api/apps/one", "DELETE"], ["/api/no-such-route", "DELETE"],
  ]) {
    const wrongMethod = await request(path, method);
    assert.equal(wrongMethod.status, 405);
    assert.deepEqual([...wrongMethod.headers], []);
    assert.equal(await wrongMethod.text(), "");
  }

  for (const path of ["/hc/", "/api", "/apix/apps/one"]) {
    const wrongPath = await request(path, "DELETE");
    assert.equal(wrongPath.status, 404);
    assert.deepEqual([...wrongPath.headers], [
      ["content-type", "text/plain; charset=utf-8"],
      ["x-content-type-options", "nosniff"],
    ]);
    assert.equal(await wrongPath.text(), "404 page not found\n");
  }
  const missingHead = await request("/hc/", "HEAD");
  assert.equal(missingHead.status, 404);
  assert.equal(await missingHead.text(), "");
  assert.deepEqual(events, []);
  const health = await request("/hc");
  assert.equal(health.status, 200);
  assert.deepEqual([...health.headers], []);
  assert.equal(await health.text(), "");
});

test("matched middleware is nested in Go order with or without geo", async () => {
  for (const geo of [false, true]) {
    const { request, events } = fixture(geo);
    const response = await request("/api/admins", "GET", true);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "admins");
    assert.deepEqual(events, [
      "logging", "request-meta", ...(geo ? ["geo"] : []),
      "cors", "body-limit", "auth", "admin", "admins", "admin exit", "auth exit", "body-limit exit",
      ...(geo ? ["geo exit"] : []), "request-meta exit", "logging exit",
    ]);
  }
});

test("the API OPTIONS catch-all applies CORS before body-limit or auth", async () => {
  const { request, events } = fixture(true);
  for (const path of ["/api/apps/one", "/api/unknown", "/api/"]) {
    events.length = 0;
    const response = await request(path, "OPTIONS");
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://dashboard.example");
    assert.deepEqual(events, ["logging", "request-meta", "geo", "cors", "geo exit", "request-meta exit", "logging exit"]);
  }
  assert.equal((await request("/api", "OPTIONS")).status, 404);
  assert.equal((await request("/apix/other", "OPTIONS")).status, 404);
});

test("pre-registered public routes bypass the authenticated API middleware", async () => {
  const { request, events } = fixture();
  for (const [path, method, body] of [
    ["/api/session", "POST", "public session"],
    ["/api/public-launch", "OPTIONS", "public preflight"],
  ]) {
    events.length = 0;
    const response = await request(path, method);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
    assert.deepEqual(events, ["logging", "request-meta", body, "request-meta exit", "logging exit"]);
  }
  events.length = 0;
  const privateResponse = await request("/api/session");
  assert.equal(privateResponse.status, 401);
  assert.deepEqual(events, [
    "logging", "request-meta", "cors", "body-limit", "auth",
    "body-limit exit", "request-meta exit", "logging exit",
  ]);
});
