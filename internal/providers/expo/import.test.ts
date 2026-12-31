// Judge tests for internal/providers/expo/import.ts (no Go _test.go twin
// in this package; behavior derived from import.go).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
  setTestModeForTest,
} from "../../../config/config.ts";
import { neverAbortingSignal } from "./expo.ts";
import { initExpoProvider, type FetchLike } from "./expo_cache.ts";
import { APIError, fetchAccountApps, fetchProjectStructure } from "./import.ts";

function setup(fetch: FetchLike): void {
  resetConfigForTest();
  initConfigDefaults(() => "");
  setTestModeForTest(true);
  initExpoProvider({ version: "test-version", fetch, logPrintf: () => {} });
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("fetchAccountApps pages until a short page and merges accounts", async () => {
  const fullPageApps = Array.from({ length: 50 }, (_, i) => ({
    id: `app-${i}`,
    name: `App ${i}`,
    fullName: `@acct/app-${i}`,
  }));
  let calls = 0;
  setup(async (_input, init) => {
    calls++;
    const body = JSON.parse(init?.body ?? "{}") as {
      variables: Record<string, unknown>;
    };
    if (body.variables["offset"] === 0) {
      return jsonResponse({
        data: {
          me: {
            id: "u1",
            accounts: [
              { id: "a1", name: "acct", apps: fullPageApps },
              { id: "a2", name: "empty", apps: [] },
            ],
          },
        },
      });
    }
    return jsonResponse({
      data: {
        me: {
          id: "u1",
          accounts: [
            {
              id: "a1",
              name: "acct",
              apps: [{ id: "app-50", name: "App 50", fullName: "@acct/app-50" }],
            },
          ],
        },
      },
    });
  });
  const accounts = await fetchAccountApps(neverAbortingSignal(), {
    token: "t",
    sessionSecret: null,
  });
  assert.equal(calls, 2);
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].apps?.length, 51);
  assert.deepEqual(accounts[1].apps, [], "app-less account serializes as []");
});

test("fetchAccountApps rejects an unrecognized token", async () => {
  setup(async () =>
    jsonResponse({ data: { me: { id: "", accounts: [] } } }),
  );
  await assert.rejects(
    fetchAccountApps(neverAbortingSignal(), {
      token: "bad",
      sessionSecret: null,
    }),
    (err: unknown) =>
      err instanceof APIError &&
      err.statusHint === 400n &&
      err.message === "the Expo API did not recognize this access token",
  );
});

test("fetchProjectStructure resolves plain mappings and unresolved branches", async () => {
  const plain = (branchId: string) =>
    JSON.stringify({
      version: 0,
      data: [{ branchId, branchMappingLogic: "true" }],
    });
  setup(async () =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            name: "My App",
            updateBranches: [{ id: "b1", name: "main" }],
            updateChannels: [
              { id: "c1", name: "production", branchMapping: plain("b1") },
              { id: "c2", name: "preview", branchMapping: plain("missing") },
              { id: "c3", name: "broken", branchMapping: "not json" },
            ],
          },
        },
      },
    }),
  );
  const structure = await fetchProjectStructure(
    neverAbortingSignal(),
    { token: "t", sessionSecret: null },
    "app-1",
  );
  assert.equal(structure.name, "My App");
  assert.deepEqual(structure.branches, ["main"]);
  assert.equal(structure.channels?.[0].branchName, "main");
  assert.equal(structure.channels?.[1].branchName, null);
  assert.equal(structure.channels?.[1].unresolvedBranchId, "missing");
  assert.equal(structure.channels?.[2].branchName, null);
  assert.equal(structure.channels?.[2].unresolvedBranchId, "");
});
