// Judge tests for internal/providers/expo/expo.ts (no Go _test.go twin;
// behavior derived from expo.go and the test-mock operationName contract).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
  setTestModeForTest,
} from "../../../config/config.ts";
import type { Cache } from "../../cache/cache.ts";
import { errorsIs } from "../../types/errors.ts";
import {
  createBranch,
  errNoExpoUser,
  fetchAppName,
  fetchBranches,
  fetchBranchesMapping,
  fetchChannelMapping,
  fetchChannels,
  fetchSelfUsername,
  fetchUserAccountInformations,
  makeGraphQLRequest,
  neverAbortingSignal,
  validateAuth,
} from "./expo.ts";
import { initExpoProvider, type FetchLike } from "./expo_cache.ts";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function fakeFetch(
  handler: (req: RecordedRequest) => Response,
): { fetch: FetchLike; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    fetch: async (input, init) => {
      const req: RecordedRequest = {
        url: input,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        body: init?.body ?? "",
      };
      requests.push(req);
      return handler(req);
    },
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

class FakeCache implements Cache {
  store = new Map<string, string>();
  async get(key: string): Promise<string> {
    return this.store.get(key) ?? "";
  }
  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  async clear(): Promise<void> {
    this.store.clear();
  }
  async tryLock(): Promise<boolean> {
    return true;
  }
  async sadd(): Promise<void> {}
  async scard(): Promise<bigint> {
    return 0n;
  }
  async incr(): Promise<bigint> {
    return 0n;
  }
}

function setup(fetch: FetchLike, cache: Cache | null = null): void {
  resetConfigForTest();
  initConfigDefaults(() => "");
  setTestModeForTest(true);
  initExpoProvider({
    version: "test-version",
    fetch,
    cache,
    getAccessToken: (appId) => (appId === "app-1" ? "server-token" : ""),
    logPrintf: () => {},
  });
}

test("fetchBranches returns branch names and sends operationName in test mode", async () => {
  const { fetch, requests } = fakeFetch(() =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            updateBranches: [
              { id: "b1", name: "main" },
              { id: "b2", name: "staging" },
            ],
          },
        },
      },
    }),
  );
  setup(fetch);
  assert.deepEqual(await fetchBranches("app-1"), ["main", "staging"]);
  assert.equal(requests[0].url, "https://api.expo.dev/graphql");
  assert.equal(requests[0].headers["operationName"], "FetchExpoBranches");
  assert.equal(requests[0].headers["Authorization"], "Bearer server-token");
  const body = JSON.parse(requests[0].body) as {
    query: string;
    variables: Record<string, unknown>;
  };
  assert.deepEqual(body.variables, { appId: "app-1" });
  assert.ok(body.query.includes("updateBranches(offset: 0, limit: 10000)"));
});

test("createBranch posts the mutation", async () => {
  const { fetch, requests } = fakeFetch(() => jsonResponse({ data: {} }));
  setup(fetch);
  await createBranch("app-1", "feature");
  assert.equal(requests[0].headers["operationName"], "CreateBranch");
  const body = JSON.parse(requests[0].body) as {
    variables: Record<string, unknown>;
  };
  assert.deepEqual(body.variables, { appId: "app-1", name: "feature" });
});

test("fetchChannels maps channels, nil slice stays null", async () => {
  const { fetch } = fakeFetch(() =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            updateChannels: [{ id: "c1", name: "production" }],
          },
        },
      },
    }),
  );
  setup(fetch);
  const channels = await fetchChannels("app-1");
  assert.equal(channels?.length, 1);
  assert.equal(channels?.[0].name, "production");

  const empty = fakeFetch(() =>
    jsonResponse({ data: { app: { byId: { id: "app-1" } } } }),
  );
  setup(empty.fetch);
  assert.equal(await fetchChannels("app-1"), null);
});

test("makeGraphQLRequest surfaces non-200 with Go message shape", async () => {
  const { fetch } = fakeFetch(
    () => new Response("nope", { status: 503, statusText: "Service Unavailable" }),
  );
  setup(fetch);
  await assert.rejects(
    makeGraphQLRequest(
      neverAbortingSignal(),
      "query {}",
      null,
      { token: "t", sessionSecret: null },
      {},
    ),
    /GraphQL request failed with status: 503 Service Unavailable message: nope/,
  );
});

test("fetchUserAccountInformations rejects me:null as errNoExpoUser", async () => {
  const { fetch } = fakeFetch(() => jsonResponse({ data: { me: null } }));
  setup(fetch);
  await assert.rejects(
    fetchUserAccountInformations({ token: "robot", sessionSecret: null }),
    (err: unknown) => errorsIs(err, errNoExpoUser),
  );
});

test("fetchUserAccountInformations surfaces GraphQL errors and caches", async () => {
  const cache = new FakeCache();
  let calls = 0;
  const { fetch } = fakeFetch(() => {
    calls++;
    return jsonResponse({
      data: { me: { id: "u1", username: "alice", email: "a@example.com" } },
    });
  });
  setup(fetch, cache);
  const account = await fetchUserAccountInformations({
    token: "t",
    sessionSecret: null,
  });
  assert.equal(account.username, "alice");
  const again = await fetchUserAccountInformations({
    token: "t",
    sessionSecret: null,
  });
  assert.equal(again.username, "alice");
  assert.equal(calls, 1, "second read must come from the cache");

  const failing = fakeFetch(() =>
    jsonResponse({ errors: [{ message: "bad token" }] }),
  );
  setup(failing.fetch);
  await assert.rejects(
    fetchUserAccountInformations({ token: "t", sessionSecret: null }),
    /expo rejected the credential: bad token/,
  );
});

test("validateAuth requires matching usernames, never empty==empty", async () => {
  const { fetch } = fakeFetch((req) => {
    const auth = req.headers["Authorization"];
    const username = auth === "Bearer server-token" ? "alice" : "bob";
    return jsonResponse({
      data: { me: { id: "u", username, email: "" } },
    });
  });
  setup(fetch);
  await assert.rejects(
    validateAuth("app-1", { token: "caller", sessionSecret: null }),
    /expo account does not match self expo username/,
  );
  await assert.rejects(
    validateAuth("app-1", { token: null, sessionSecret: null }),
    /no valid Expo auth provided/,
  );
  // Unknown app: no server token, self username unresolvable.
  await assert.rejects(
    validateAuth("unknown", { token: "caller", sessionSecret: null }),
    /could not resolve the Expo user of the server access token/,
  );
});

test("fetchSelfUsername returns empty without a server token", async () => {
  const { fetch, requests } = fakeFetch(() => jsonResponse({}));
  setup(fetch);
  assert.equal(await fetchSelfUsername("unknown"), "");
  assert.equal(requests.length, 0);
});

test("fetchAppName negative-caches failures", async () => {
  const cache = new FakeCache();
  let calls = 0;
  const { fetch } = fakeFetch(() => {
    calls++;
    return new Response("down", { status: 500, statusText: "Internal Server Error" });
  });
  setup(fetch, cache);
  assert.equal(
    await fetchAppName(neverAbortingSignal(), "app-1"),
    "",
  );
  assert.equal(
    await fetchAppName(neverAbortingSignal(), "app-1"),
    "",
  );
  assert.equal(calls, 1, "failure must be negative-cached");
});

test("fetchChannelMapping resolves plain mapping, rollout stays null", async () => {
  const mapping = JSON.stringify({
    version: 0,
    data: [{ branchId: "b1", branchMappingLogic: "true" }],
  });
  const { fetch } = fakeFetch(() =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            updateBranches: [{ id: "b1", name: "main" }],
            updateChannelByName: {
              id: "c1",
              name: "production",
              branchMapping: mapping,
            },
          },
        },
      },
    }),
  );
  setup(fetch);
  const resolution = await fetchChannelMapping("app-1", "production");
  assert.equal(resolution?.id, "c1");
  assert.equal(resolution?.branchName, "main");

  const rollout = JSON.stringify({
    version: 0,
    data: [
      {
        branchId: "b1",
        branchMappingLogic: { clientKey: "rollout", branchMappingLogic: "true" },
      },
    ],
  });
  const second = fakeFetch(() =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            updateBranches: [{ id: "b1", name: "main" }],
            updateChannelByName: {
              id: "c1",
              name: "production",
              branchMapping: rollout,
            },
          },
        },
      },
    }),
  );
  setup(second.fetch);
  assert.equal(await fetchChannelMapping("app-1", "production"), null);
});

test("fetchBranchesMapping fans out channels per branch", async () => {
  const plain = (branchId: string) =>
    JSON.stringify({
      version: 0,
      data: [{ branchId, branchMappingLogic: "true" }],
    });
  const { fetch } = fakeFetch(() =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            updateBranches: [
              { id: "b1", name: "main" },
              { id: "b2", name: "orphan" },
            ],
            updateChannels: [
              { id: "c1", name: "production", branchMapping: plain("b1") },
              { id: "c2", name: "preview", branchMapping: plain("b1") },
            ],
          },
        },
      },
    }),
  );
  setup(fetch);
  const mappings = await fetchBranchesMapping("app-1");
  assert.deepEqual(
    mappings?.map((m) => [m.branchName, m.channelName]),
    [
      ["main", "production"],
      ["main", "preview"],
      ["orphan", null],
    ],
  );
});
