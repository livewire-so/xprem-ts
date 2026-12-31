// Port of internal/middleware/dashboard_only_middleware_test.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newDashboardOnlyMiddleware } from "./auth_middleware.ts";
import {
  newRequestScope,
  type Handler,
  type RequestScope,
} from "./http.ts";

async function runDashboardOnly(scope: RequestScope): Promise<Response> {
  const next: Handler = async () => new Response(null, { status: 200 });
  return newDashboardOnlyMiddleware()(next)(
    new Request("http://test/settings"),
    scope,
  );
}

const principal = {
  userId: "",
  email: "admin@xprem.dev",
  isAdmin: true,
  sessionVersion: 0,
};
const credential = { appId: "test-app-id", keyId: 1n, keyName: "ci" };

test("dashboard only refuses a validated cli credential", async () => {
  const response = await runDashboardOnly(
    newRequestScope({ cliAuth: credential }),
  );
  assert.equal(response.status, 403);
});

test("dashboard only refuses a cli credential even beside a principal", async () => {
  const response = await runDashboardOnly(
    newRequestScope({ cliAuth: credential, principal }),
  );
  assert.equal(response.status, 403);
});

test("dashboard only lets a signed-in account through", async () => {
  const response = await runDashboardOnly(newRequestScope({ principal }));
  assert.equal(response.status, 200);
});

test("dashboard only refuses an unauthenticated context", async () => {
  const response = await runDashboardOnly(newRequestScope());
  assert.equal(response.status, 403);
});
