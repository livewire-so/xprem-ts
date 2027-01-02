// Dashboard asset boundary tests: the PathPrefix matcher is a string
// prefix, so boundary, method and traversal checks live in the
// handler. Expectations are the hardening divergences recorded in
// routes_dashboard_assets.ts, not Go behavior.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newRouter } from "./router.ts";
import { makeContainer, serve, setupConfig } from "./test_helpers.ts";

function dashboardRouter(): ReturnType<typeof newRouter> {
  setupConfig({ BASE_URL: "https://ota.example.com" });
  const files = new Map<string, string>([
    ["/srv/dashboard/index.html", "<head><title>dash</title>"],
    ["/srv/dashboard/assets/app.js", "console.log(1)"],
    ["/srv/dashboard/assets/index-AbCd1234.js", "console.log(2)"],
    ["/srv/dashboard/xprem.svg", "<svg/>"],
  ]);
  return newRouter(
    makeContainer({
      dashboardAssets: {
        enabled: true,
        dashboardPath: "/srv/dashboard",
        readFile: async (path) => {
          const body = files.get(path);
          return body === undefined ? null : new TextEncoder().encode(body);
        },
      },
    }),
  );
}

test("dashboard boundary: /dashboardfoo is not the dashboard", async () => {
  const router = dashboardRouter();
  assert.equal((await serve(router, "GET", "/dashboardfoo")).status, 404);
  assert.equal(
    (await serve(router, "GET", "/dashboardfoo/assets/app.js")).status,
    404,
  );
  assert.equal((await serve(router, "GET", "/dashboard/")).status, 200);
  const asset = await serve(router, "GET", "/dashboard/assets/app.js");
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), "console.log(1)");
});

test("dashboard assets refuse write methods", async () => {
  const router = dashboardRouter();
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    assert.equal(
      (await serve(router, method, "/dashboard/assets/app.js")).status,
      405,
      method,
    );
    assert.equal(
      (await serve(router, method, "/dashboard/")).status,
      405,
      method,
    );
  }
});

test("dashboard assets refuse traversal spellings", async () => {
  const router = dashboardRouter();
  for (const target of [
    "/dashboard/../secret.js",
    "/dashboard/assets/../../secret.js",
    "/dashboard/%2e%2e/secret.js",
    "/dashboard/..%5csecret.js",
    "/dashboard/assets/..\\secret.js",
    "/dashboard//etc/passwd.js",
  ]) {
    const response = await serve(router, "GET", target);
    assert.equal(response.status, 403, target);
  }
  // A missing asset inside the boundary is a plain 404.
  assert.equal(
    (await serve(router, "GET", "/dashboard/assets/missing.js")).status,
    404,
  );
});

test("dashboard cache policy: hashed immutable, index/env/unhashed no-cache", async () => {
  const router = dashboardRouter();
  const hashed = await serve(router, "GET", "/dashboard/assets/index-AbCd1234.js");
  assert.equal(hashed.status, 200);
  assert.equal(
    hashed.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  for (const target of [
    "/dashboard/",
    "/dashboard/env.js",
    "/dashboard/assets/app.js",
    "/dashboard/xprem.svg",
    "/dashboard/some/deep/route",
  ]) {
    const response = await serve(router, "GET", target);
    assert.equal(response.status, 200, target);
    assert.equal(response.headers.get("cache-control"), "no-cache", target);
  }
});
