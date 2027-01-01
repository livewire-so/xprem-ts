// Port of internal/router/access_app_test.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newRequestScope } from "../middleware/http.ts";
import { errCliAccessDenied } from "../services/cli_auth_service.ts";
import { PortError } from "../types/errors.ts";
import {
  actionRead,
  adminOnlyAccess,
  anyViewer,
  anyViewerOrToken,
  fallbackAdminOnly,
  fallbackAnyMember,
  needsPermission,
  permBranchCreate,
  AppAccess,
  AppGroup,
  FailClosedRbacService,
  type CliAccessPolicy,
  type CliRequest,
} from "./access_app.ts";
import { MuxRouter } from "./router.ts";
import { serve, setupConfig } from "./test_helpers.ts";

class RecordingPolicy implements CliAccessPolicy {
  requests: CliRequest[] = [];
  deny: unknown = null;

  async authorize(
    _scope: Parameters<CliAccessPolicy["authorize"]>[0],
    req: CliRequest,
  ): Promise<void> {
    this.requests.push(req);
    if (this.deny !== null) throw this.deny;
  }
}

async function serveTokenRequest(
  path: string,
  requestPath: string,
  access: AppAccess,
  policy: CliAccessPolicy,
  keyId = 42n,
): Promise<{ response: Response; seenKeyId: bigint | null }> {
  setupConfig();
  const router = new MuxRouter();
  const group = new AppGroup({
    router: router.pathPrefix("/apps/{APP_ID}").subrouter(),
    rbacService: new FailClosedRbacService(),
    apiKeyAccess: policy,
  });
  let seenKeyId: bigint | null = null;
  group.route(
    "GET",
    path,
    async (_request, scope) => {
      seenKeyId = scope.cliAuth?.keyId ?? null;
      return new Response(null, { status: 200 });
    },
    access,
  );
  const response = await serve(router, "GET", requestPath, {}, {
    cliAuth: { appId: "app-1", keyId, keyName: "" },
  });
  return { response, seenKeyId };
}

test("token route must name a branch", () => {
  for (const path of [
    "/apiKeys",
    "/branch/{BRANCH_ID}/updateChannelBranchMapping",
  ]) {
    const group = new AppGroup({
      router: new MuxRouter(),
      rbacService: new FailClosedRbacService(),
      apiKeyAccess: new RecordingPolicy(),
    });
    assert.throws(
      () =>
        group.route(
          "GET",
          path,
          async () => new Response(null),
          anyViewerOrToken(actionRead),
        ),
      /names no \{BRANCH\}/,
      path,
    );
  }
});

test("route without token refuses cli credential", async () => {
  const policy = new RecordingPolicy();
  const { response } = await serveTokenRequest(
    "/branch/{BRANCH}/runtimeVersions",
    "/apps/app-1/branch/production/runtimeVersions",
    anyViewer(),
    policy,
  );
  assert.equal(response.status, 403);
  assert.equal(policy.requests.length, 0);
});

test("token route asks the policy with its branch and action", async () => {
  const policy = new RecordingPolicy();
  const { response, seenKeyId } = await serveTokenRequest(
    "/branch/{BRANCH}/runtimeVersions",
    "/apps/app-1/branch/production/runtimeVersions",
    anyViewerOrToken(actionRead),
    policy,
  );
  assert.equal(response.status, 200);
  assert.equal(policy.requests.length, 1);
  const request = policy.requests[0];
  assert.equal(request.branch, "production");
  assert.equal(request.action, actionRead);
  assert.equal(request.apiKeyId, 42n);
  assert.equal(request.appId, "app-1");
  assert.equal(seenKeyId, 42n);
});

test("token route refuses what the policy denies", async () => {
  const policy = new RecordingPolicy();
  policy.deny = new PortError("access denied", {
    causes: [errCliAccessDenied],
  });
  const { response } = await serveTokenRequest(
    "/branch/{BRANCH}/runtimeVersions",
    "/apps/app-1/branch/production/runtimeVersions",
    anyViewerOrToken(actionRead),
    policy,
  );
  assert.equal(response.status, 403);
});

test("stateless credential skips the policy", async () => {
  const policy = new RecordingPolicy();
  policy.deny = new Error("must not be called");
  const { response } = await serveTokenRequest(
    "/branch/{BRANCH}/runtimeVersions",
    "/apps/app-1/branch/production/runtimeVersions",
    anyViewerOrToken(actionRead),
    policy,
    0n,
  );
  assert.equal(response.status, 200);
  assert.equal(policy.requests.length, 0);
});

test("undeclared access is refused at boot", () => {
  const group = new AppGroup({
    router: new MuxRouter(),
    rbacService: new FailClosedRbacService(),
    apiKeyAccess: new RecordingPolicy(),
  });
  assert.throws(
    () =>
      group.route(
        "GET",
        "/branches",
        async () => new Response(null),
        new AppAccess(),
      ),
    /without an AppAccess declaration/,
  );
});

test("admin only route refuses a member who is not admin", async () => {
  setupConfig();
  const router = new MuxRouter();
  const group = new AppGroup({
    router: router.pathPrefix("/apps/{APP_ID}").subrouter(),
    rbacService: new FailClosedRbacService(),
    apiKeyAccess: new RecordingPolicy(),
  });
  group.route(
    "POST",
    "/signing-keys",
    async () => new Response(null, { status: 201 }),
    adminOnlyAccess(),
  );
  const member = await serve(router, "POST", "/apps/app-1/signing-keys", {}, {
    principal: {
      userId: "member-1",
      email: "",
      isAdmin: false,
      sessionVersion: 0,
    },
  });
  assert.equal(member.status, 403);
  const admin = await serve(router, "POST", "/apps/app-1/signing-keys", {}, {
    principal: {
      userId: "admin-1",
      email: "",
      isAdmin: true,
      sessionVersion: 0,
    },
  });
  assert.equal(admin.status, 201);
});

test("unknown action and missing fallback panic at declaration", () => {
  assert.throws(() => anyViewerOrToken("delete"), /unknown action delete/);
  assert.equal(newRequestScope().principal, null);
});

test("app visibility refuses without evidence, admits with a seam", async () => {
  setupConfig();
  const principal = {
    userId: "member-1",
    email: "",
    isAdmin: false,
    sessionVersion: 0,
  };
  const build = (service: FailClosedRbacService) => {
    const router = new MuxRouter();
    const sub = router.pathPrefix("/apps/{APP_ID}").subrouter();
    sub.use(service.requireAppVisible());
    sub
      .handleFunc("/branches", async () => new Response("ok"))
      .methods("GET");
    return router;
  };
  // No seam: an authenticated account alone is not evidence it may
  // see this app.
  const noSeam = build(new FailClosedRbacService());
  assert.equal(
    (await serve(noSeam, "GET", "/apps/app-1/branches", {}, { principal }))
      .status,
    403,
  );
  assert.equal(
    (await serve(noSeam, "GET", "/apps/app-1/branches")).status,
    403,
  );
  // A CLI credential for exactly this app is evidence; another app's
  // credential is not.
  assert.equal(
    (
      await serve(noSeam, "GET", "/apps/app-1/branches", {}, {
        cliAuth: { appId: "app-1", keyId: 0n, keyName: "" },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await serve(noSeam, "GET", "/apps/app-1/branches", {}, {
        cliAuth: { appId: "other-app", keyId: 0n, keyName: "" },
      })
    ).status,
    403,
  );
  // Single-tenant seam: explicit assertion admits the principal, and
  // a seam that says no (or throws) still refuses.
  const withSeam = build(
    new FailClosedRbacService({
      appVisibility: async (_scope, appId) => appId === "app-1",
    }),
  );
  assert.equal(
    (await serve(withSeam, "GET", "/apps/app-1/branches", {}, { principal }))
      .status,
    200,
  );
  assert.equal(
    (await serve(withSeam, "GET", "/apps/app-2/branches", {}, { principal }))
      .status,
    403,
  );
  const throwing = build(
    new FailClosedRbacService({
      appVisibility: async () => {
        throw new Error("db down");
      },
    }),
  );
  assert.equal(
    (await serve(throwing, "GET", "/apps/app-1/branches", {}, { principal }))
      .status,
    403,
  );
});

test("adminOnly plus permission must satisfy both", async () => {
  setupConfig();
  const router = new MuxRouter();
  const group = new AppGroup({
    router: router.pathPrefix("/apps/{APP_ID}").subrouter(),
    rbacService: new FailClosedRbacService(),
    apiKeyAccess: new RecordingPolicy(),
  });
  const both = new AppAccess({
    declared: true,
    perm: "app.delete",
    fallback: "admin_only",
    adminOnly: true,
  });
  group.route(
    "DELETE",
    "/branches/{BRANCH}",
    async () => new Response(null, { status: 200 }),
    both,
  );
  // Even an admin is refused: the permission gate cannot verify, and
  // adminOnly must not replace it.
  const admin = await serve(
    router,
    "DELETE",
    "/apps/app-1/branches/production",
    {},
    {
      principal: {
        userId: "admin-1",
        email: "",
        isAdmin: true,
        sessionVersion: 0,
      },
    },
  );
  assert.equal(admin.status, 403);
});

test("single-tenant fallbacks judge the principal, default refuses", async () => {
  setupConfig();
  const build = (service: FailClosedRbacService, fallback: string) => {
    const router = new MuxRouter();
    const group = new AppGroup({
      router: router.pathPrefix("/apps/{APP_ID}").subrouter(),
      rbacService: service,
      apiKeyAccess: new RecordingPolicy(),
    });
    group.route(
      "POST",
      "/branches",
      async () => new Response(null, { status: 201 }),
      needsPermission(permBranchCreate, fallback),
    );
    return router;
  };
  const admin = {
    principal: { userId: "admin-1", email: "", isAdmin: true, sessionVersion: 0 },
  };
  const member = {
    principal: { userId: "member-1", email: "", isAdmin: false, sessionVersion: 0 },
  };
  const asserted = new FailClosedRbacService({ singleTenantFallbacks: true });
  // admin_only: admin admitted, member and anonymous refused.
  const adminOnly = build(asserted, fallbackAdminOnly);
  assert.equal((await serve(adminOnly, "POST", "/apps/app-1/branches", {}, admin)).status, 201);
  assert.equal((await serve(adminOnly, "POST", "/apps/app-1/branches", {}, member)).status, 403);
  assert.equal((await serve(adminOnly, "POST", "/apps/app-1/branches")).status, 403);
  // any_member: any signed-in account admitted.
  const anyMember = build(asserted, fallbackAnyMember);
  assert.equal((await serve(anyMember, "POST", "/apps/app-1/branches", {}, member)).status, 201);
  assert.equal((await serve(anyMember, "POST", "/apps/app-1/branches")).status, 403);
  // Without the assertion even an admin is refused (fail-closed).
  const unasserted = build(new FailClosedRbacService(), fallbackAdminOnly);
  assert.equal((await serve(unasserted, "POST", "/apps/app-1/branches", {}, admin)).status, 403);
});
