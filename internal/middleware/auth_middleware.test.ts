// Port of internal/middleware/auth_middleware_test.go. The dashboard/cli
// services are fakes at the seam this shard declares (the Go test logs in
// through the real DashboardAuthService, which is the services shard).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PortError } from "../types/errors.ts";
import {
  newAdminMiddleware,
  newAuthMiddleware,
  type CliAuthService,
  type DashboardAuthService,
} from "./auth_middleware.ts";
import {
  errAuthUnavailable,
  newRequestScope,
  type Handler,
  type RequestScope,
} from "./http.ts";

const dashboardAuth: DashboardAuthService = {
  async authenticateSession(_scope, token) {
    if (token === "valid-session") {
      return {
        userId: "",
        email: "admin@example.com",
        isAdmin: true,
        sessionVersion: 0,
      };
    }
    if (token === "outage") {
      throw new PortError("wrapped", { causes: [errAuthUnavailable] });
    }
    throw new PortError("invalid token");
  },
};

const cliAuth: CliAuthService = {
  async authenticateCliCredential(_scope, appId) {
    return { appId, keyId: 0n, keyName: "" };
  },
};

async function runAuth(
  configure: (headers: Headers) => void,
  vars: Record<string, string> = {},
): Promise<{ response: Response; scope: RequestScope | null }> {
  let seen: RequestScope | null = null;
  const next: Handler = async (_request, scope) => {
    seen = scope;
    return new Response(null, { status: 200 });
  };
  const headers = new Headers();
  configure(headers);
  const request = new Request("http://test/settings", { headers });
  const response = await newAuthMiddleware(dashboardAuth, cliAuth)(next)(
    request,
    newRequestScope({ path: "/settings", vars }),
  );
  return { response, scope: seen };
}

test("cli auth rejected on a non-app-scoped route", async () => {
  const { response } = await runAuth((headers) => {
    headers.set("Use-Cli-Auth", "true");
    headers.set("Authorization", "Bearer some-token");
  });
  assert.equal(response.status, 401);
  assert.equal(
    await response.text(),
    "Use-Cli-Auth requires an app-scoped route\n",
  );
});

test("valid dashboard session is accepted", async () => {
  const { response, scope } = await runAuth((headers) => {
    headers.set("Authorization", "Bearer valid-session");
  });
  assert.equal(response.status, 200);
  assert.equal(scope?.principal?.email, "admin@example.com");
  assert.equal(scope?.principal?.isAdmin, true);
  assert.equal(scope?.cliAuth, null);
});

test("invalid bearer token is rejected", async () => {
  const { response } = await runAuth((headers) => {
    headers.set("Authorization", "Bearer not-a-real-token");
  });
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "Invalid token\n");
});

test("missing Authorization header is rejected", async () => {
  const { response } = await runAuth(() => {});
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "No Authorization header provided\n");
});

test("account store outage is a 500, not a dead session", async () => {
  const { response } = await runAuth((headers) => {
    headers.set("Authorization", "Bearer outage");
  });
  assert.equal(response.status, 500);
  assert.equal(await response.text(), "Could not verify the account\n");
});

test("cli branch stamps the validated app marker", async () => {
  const { response, scope } = await runAuth(
    (headers) => {
      headers.set("Use-Cli-Auth", "true");
      headers.set("Authorization", "Bearer some-token");
    },
    { APP_ID: "my-app" },
  );
  assert.equal(response.status, 200);
  assert.equal(scope?.cliAuth?.appId, "my-app");
  assert.equal(scope?.principal, null);
});

test("admin middleware refuses member and anonymous, admits admin", async () => {
  const next: Handler = async () => new Response(null, { status: 201 });
  const handler = newAdminMiddleware()(next);
  const request = new Request("http://test/signing-keys", { method: "POST" });
  const member = await handler(
    request,
    newRequestScope({
      principal: {
        userId: "member-1",
        email: "",
        isAdmin: false,
        sessionVersion: 0,
      },
    }),
  );
  assert.equal(member.status, 403);
  const anonymous = await handler(request, newRequestScope());
  assert.equal(anonymous.status, 403);
  const admin = await handler(
    request,
    newRequestScope({
      principal: {
        userId: "admin-1",
        email: "",
        isAdmin: true,
        sessionVersion: 0,
      },
    }),
  );
  assert.equal(admin.status, 201);
});

test("empty bearer token is refused before the session service", async () => {
  for (const header of ["Bearer ", "Bearer", "Basic abc"]) {
    const { response, scope } = await runAuth((headers) => {
      headers.set("Authorization", header);
    });
    assert.equal(response.status, 401, header);
    assert.equal(scope, null, header);
  }
});

test("cli credential for another app is refused", async () => {
  const wrongApp: CliAuthService = {
    async authenticateCliCredential() {
      return { appId: "other-app", keyId: 0n, keyName: "" };
    },
  };
  const response = await newAuthMiddleware(dashboardAuth, wrongApp)(
    async () => new Response(null, { status: 200 }),
  )(
    new Request("http://test/api/apps/app-1/branches", {
      headers: { "Use-Cli-Auth": "true", Authorization: "Bearer x" },
    }),
    newRequestScope({
      path: "/api/apps/app-1/branches",
      vars: { APP_ID: "app-1" },
    }),
  );
  assert.equal(response.status, 401);
});
