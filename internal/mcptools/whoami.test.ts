// Port of internal/mcptools/whoami_test.go, plus the fail-closed
// registration cases (null principal, unwired decision).

import assert from "node:assert/strict";
import { test } from "node:test";
import { declaredPermissions } from "./register.ts";
import {
  callToolRequestFor,
  makePrincipal,
  registeredTools,
  testCtx,
  testDeps,
} from "./test_helpers.ts";
import { whoamiHandler } from "./whoami.ts";

test("whoami", async () => {
  const principal = makePrincipal({ userId: "user-1", email: "a@b.c" });
  const output = await whoamiHandler(testDeps())(
    testCtx,
    callToolRequestFor(principal),
  );
  assert.equal(output.userId, "user-1");
  assert.equal(output.email, "a@b.c");
  // One permission entry per app the fake lister reports, each carrying the
  // full granted/denied picture.
  const permissions = output.permissions;
  assert.equal(permissions.role, "member");
  assert.equal(permissions.apps?.length, 3);
  assert.equal(permissions.apps?.[0].appId, "app-1");
  assert.equal(permissions.apps?.[0].granted?.length, 1);
  assert.equal(permissions.apps?.[0].denied?.length, 1);
});

test("whoamiWithoutPrincipal", async () => {
  for (const [name, req] of Object.entries({
    "no principal": callToolRequestFor(null),
    "malformed principal": callToolRequestFor(
      { userId: 42 } as never,
    ),
  })) {
    await assert.rejects(
      whoamiHandler(testDeps())(testCtx, req),
      /no authenticated account/,
      name,
    );
  }
});

test("configuratorFiltersGatedTools", async () => {
  const deps = testDeps();
  const admin = makePrincipal({ userId: "admin-1", isAdmin: true });
  const member = makePrincipal({ userId: "user-1" });

  const adminTools = await registeredTools(deps, admin);
  assert.ok(adminTools.tools.has("whoami"));
  assert.ok(adminTools.tools.has("rollback_branch"));

  const memberTools = await registeredTools(deps, member);
  assert.ok(memberTools.tools.has("whoami"));
  assert.ok(!memberTools.tools.has("rollback_branch"));
});

test("configuratorNullPrincipalRegistersNothing", async () => {
  const server = await registeredTools(testDeps(), null);
  assert.equal(server.tools.size, 0);
});

test("configuratorUnwiredDecisionHidesGatedTools", async () => {
  const deps = testDeps();
  deps.canUseSomewhere = null;
  const server = await registeredTools(
    deps,
    makePrincipal({ userId: "admin-1", isAdmin: true }),
  );
  assert.ok(server.tools.has("whoami"));
  for (const gated of [
    "get_certificate",
    "create_branch",
    "delete_branch",
    "create_channel",
    "delete_channel",
    "rollback_branch",
    "republish_update",
  ]) {
    assert.ok(!server.tools.has(gated), `${gated} must stay hidden`);
  }
});

test("configuratorThrowingDecisionHidesGatedTools", async () => {
  const deps = testDeps();
  deps.canUseSomewhere = async () => {
    throw new Error("rbac store unreachable: 10.0.0.5");
  };
  const server = await registeredTools(
    deps,
    makePrincipal({ userId: "admin-1", isAdmin: true }),
  );
  assert.ok(server.tools.has("whoami"));
  assert.ok(!server.tools.has("rollback_branch"));
});

test("declaredPermissions", () => {
  assert.deepEqual(declaredPermissions(), [
    "certificate:read",
    "branch:create",
    "branch:delete",
    "channel:create",
    "channel:delete",
    "update:publish",
    "update:publish",
  ]);
});
