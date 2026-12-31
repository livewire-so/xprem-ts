// Port of internal/middleware/cors_middleware_test.go, plus the match-time
// middleware / OPTIONS catch-all behavior from PORTING.md section 11.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { MuxRouter } from "../router/router.ts";
import { newDashboardCorsMiddleware } from "./cors_middleware.ts";
import { newRequestScope } from "./http.ts";

function dashboardCorsRouter(): MuxRouter {
  resetConfigForTest();
  initConfigDefaults(
    (key) => (key === "BASE_URL" ? "https://ota.example.com" : ""),
    {
      logger: {
        printf() {},
        fatalf(format: string): never {
          throw new Error(format);
        },
      },
    },
  );
  const router = new MuxRouter();
  router.skipClean(true);
  const sub = router.pathPrefix("/api").subrouter();
  sub.use(newDashboardCorsMiddleware());
  sub
    .pathPrefix("/")
    .handlerFunc(async () => new Response(null, { status: 200 }))
    .methods("OPTIONS");
  sub
    .handleFunc("/me", async () => new Response(null, { status: 200 }))
    .methods("GET");
  return router;
}

async function serve(
  router: MuxRouter,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return router.serve(
    new Request("http://test" + path, { method, headers }),
    newRequestScope({ path, rawTarget: path }),
  );
}

test("dashboard CORS allowed origins", async () => {
  const router = dashboardCorsRouter();
  for (const origin of [
    "https://ota.example.com",
    "http://localhost:5173",
    "http://127.0.0.1:4000",
    "http://[::1]:4000",
  ]) {
    const response = await serve(router, "OPTIONS", "/api/me", {
      Origin: origin,
    });
    assert.equal(response.status, 204, origin);
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      origin,
    );
    assert.equal(response.headers.get("Vary"), "Origin");
  }
});

test("dashboard CORS foreign origin refused", async () => {
  const router = dashboardCorsRouter();
  const response = await serve(router, "GET", "/api/me", {
    Origin: "https://evil.example.com",
  });
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  // The request itself still runs; CORS only governs what the calling page
  // may read, authentication is the auth middleware's job.
  assert.equal(response.status, 200);
});

test("dashboard CORS no origin", async () => {
  const router = dashboardCorsRouter();
  const response = await serve(router, "GET", "/api/me");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
});

test("preflight to unknown /api path is answered by the catch-all", async () => {
  const router = dashboardCorsRouter();
  const response = await serve(router, "OPTIONS", "/api/unknown", {
    Origin: "http://localhost:5173",
  });
  assert.equal(response.status, 204);
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "http://localhost:5173",
  );
});

test("non-preflight OPTIONS still short-circuits in CORS", async () => {
  // Go: the CORS middleware answers every OPTIONS on the subrouter with
  // 204, origin or not.
  const router = dashboardCorsRouter();
  const response = await serve(router, "OPTIONS", "/api/me");
  assert.equal(response.status, 204);
});
