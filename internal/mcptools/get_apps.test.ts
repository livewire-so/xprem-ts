// Port of internal/mcptools/get_apps_test.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import { AppDescriptor } from "../../config/apps.ts";
import { getAppsHandler } from "./get_apps.ts";
import { marshalGetAppsOutput } from "./get_apps.marshal.ts";
import {
  callToolRequestFor,
  makePrincipal,
  testCtx,
  testDeps,
} from "./test_helpers.ts";

test("getApps", async () => {
  const deps = testDeps();
  deps.apps = {
    async getApps() {
      return [
        new AppDescriptor({ id: "app-1", name: "One" }),
        new AppDescriptor({ id: "app-2", name: "Two" }),
      ];
    },
  };
  const principal = makePrincipal({ userId: "user-1" });

  // Unrestricted: every app.
  let output = await getAppsHandler(deps)(
    testCtx,
    callToolRequestFor(principal),
  );
  assert.equal(output.apps?.length, 2);
  assert.equal(output.apps?.[0].id, "app-1");
  assert.equal(output.apps?.[0].name, "One");

  // Restricted to app-2: the list only carries it.
  deps.visibleApps = async () => [true, new Map([["app-2", true]])];
  output = await getAppsHandler(deps)(testCtx, callToolRequestFor(principal));
  assert.equal(output.apps?.length, 1);
  assert.equal(output.apps?.[0].id, "app-2");
});

test("getAppsWithoutPrincipal", async () => {
  await assert.rejects(
    getAppsHandler(testDeps())(testCtx, callToolRequestFor(null)),
    /no authenticated account/,
  );
});

test("getAppsMarshalOmitsEmptyName", async () => {
  const deps = testDeps();
  const output = await getAppsHandler(deps)(
    testCtx,
    callToolRequestFor(makePrincipal({ userId: "user-1" })),
  );
  // Go omitempty: an unnamed app carries no name key on the wire.
  assert.equal(
    marshalGetAppsOutput(output),
    '{"apps":[{"id":"app-1"},{"id":"app-visible"},{"id":"app-hidden"}]}',
  );
});

test("getAppsMasksInternalFailure", async () => {
  const deps = testDeps();
  deps.apps = {
    async getApps() {
      throw new Error("dial tcp 10.0.0.5:5432: connection refused");
    },
  };
  await assert.rejects(
    getAppsHandler(deps)(
      testCtx,
      callToolRequestFor(makePrincipal({ userId: "user-1" })),
    ),
    (err: Error) =>
      err.message === "could not list the apps, try again later" &&
      !err.message.includes("10.0.0.5"),
  );
});
