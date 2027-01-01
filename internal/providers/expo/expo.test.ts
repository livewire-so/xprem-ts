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
  canonicalHeaderName,
  createBranch,
  errNoExpoUser,
  fetchAppName,
  fetchBranches,
  fetchBranchesMapping,
  fetchChannelMapping,
  fetchChannels,
  fetchSelfUsername,
  fetchUserAccountInformations,
  goJsonMarshal,
  makeGraphQLRequest,
  neverAbortingSignal,
  statusText,
  validateAuth,
} from "./expo.ts";
import {
  defaultGraphQLTimeoutMs,
  expoProviderDeps,
  initExpoProvider,
  invalidateChannelMapping,
  type FetchLike,
} from "./expo_cache.ts";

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

function setup(
  fetch: FetchLike,
  cache: Cache | null = null,
  graphQLTimeoutMs?: number,
): void {
  resetConfigForTest();
  initConfigDefaults(() => "");
  setTestModeForTest(true);
  initExpoProvider({
    version: "test-version",
    fetch,
    cache,
    getAccessToken: (appId) => (appId === "app-1" ? "server-token" : ""),
    logPrintf: () => {},
    graphQLTimeoutMs,
  });
}

// hangingFetch never answers; like the real fetch it rejects
// when the request signal aborts.
function hangingFetch(): { fetch: FetchLike; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    fetch: (_input, init) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined) return;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  };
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
  assert.equal(requests[0].headers["Operationname"], "FetchExpoBranches");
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
  assert.equal(requests[0].headers["Operationname"], "CreateBranch");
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

test("GraphQL errors fail closed in branches and createBranch", async () => {
  const { fetch } = fakeFetch(() =>
    jsonResponse({ errors: [{ message: "denied" }], data: null }),
  );
  setup(fetch);
  await assert.rejects(fetchBranches("app-1"), /the Expo API answered: denied/);
  await assert.rejects(
    createBranch("app-1", "feature"),
    /the Expo API answered: denied/,
  );

  const malformed = fakeFetch(() =>
    jsonResponse({ errors: [{ message: 42 }] }),
  );
  setup(malformed.fetch);
  await assert.rejects(createBranch("app-1", "feature"), /cannot unmarshal/);
});

test("header overrides canonicalize and replace case variants", async () => {
  assert.equal(canonicalHeaderName("expo-session"), "Expo-Session");
  assert.equal(canonicalHeaderName("operationName"), "Operationname");
  const { fetch, requests } = fakeFetch(() => jsonResponse({ data: {} }));
  setup(fetch);
  await makeGraphQLRequest(
    neverAbortingSignal(),
    "query {}",
    { appId: "a<b>&c" },
    { token: "original", sessionSecret: "sess" },
    { authorization: "Bearer override", "X-Custom-Header": "1" },
  );
  const headers = requests[0].headers;
  assert.equal(headers["Authorization"], "Bearer override");
  assert.equal(headers["authorization"], undefined);
  assert.equal(headers["Expo-Session"], "sess");
  assert.equal(headers["X-Custom-Header"], "1");
  // Go json.Marshal bytes: sorted keys, <>& HTML-escaped.
  assert.ok(requests[0].body.includes("a\\u003cb\\u003e\\u0026c"), requests[0].body);
  assert.equal(
    goJsonMarshal({ b: 1, a: "<x>" }),
    '{"a":"\\u003cx\\u003e","b":1}',
  );
});

test("statusText synthesizes the Go reason phrase when fetch omits it", () => {
  assert.equal(
    statusText({ status: 503, statusText: "" } as Response),
    "503 Service Unavailable",
  );
  assert.equal(
    statusText({ status: 599, statusText: "" } as Response),
    "599",
  );
});

test("fetchAppName does not negative-cache a caller abort", async () => {
  const cache = new FakeCache();
  let calls = 0;
  const { fetch } = fakeFetch(() => {
    calls++;
    if (calls === 1) {
      throw new DOMException("aborted", "AbortError");
    }
    return jsonResponse({
      data: { app: { byId: { id: "app-1", name: "My App" } } },
    });
  });
  setup(fetch, cache);
  const controller = new AbortController();
  controller.abort();
  assert.equal(await fetchAppName(controller.signal, "app-1"), "");
  assert.equal(
    await fetchAppName(neverAbortingSignal(), "app-1"),
    "My App",
    "aborted lookup must not poison the negative cache",
  );
  assert.equal(calls, 2);
});

test("empty-token account lookups never share a cache entry", async () => {
  const cache = new FakeCache();
  let calls = 0;
  const { fetch } = fakeFetch(() => {
    calls++;
    return jsonResponse({
      data: { me: { id: "u1", username: "alice", email: "" } },
    });
  });
  setup(fetch, cache);
  await fetchUserAccountInformations({ token: "", sessionSecret: null });
  await fetchUserAccountInformations({ token: "", sessionSecret: null });
  assert.equal(calls, 2);
  assert.equal(cache.store.size, 0);
});

test("invalidation is ordered before later reads and writes", async () => {
  class SlowDeleteCache extends FakeCache {
    override async delete(key: string): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 30));
      this.store.delete(key);
    }
  }
  const cache = new SlowDeleteCache();
  const mappingFor = (branchId: string, branchName: string) =>
    jsonResponse({
      data: {
        app: {
          byId: {
            id: "app-1",
            updateBranches: [{ id: branchId, name: branchName }],
            updateChannelByName: {
              id: "c1",
              name: "production",
              branchMapping: JSON.stringify({
                version: 0,
                data: [{ branchId, branchMappingLogic: "true" }],
              }),
            },
          },
        },
      },
    });
  let calls = 0;
  const { fetch } = fakeFetch(() => {
    calls++;
    return calls === 1 ? mappingFor("b1", "main") : mappingFor("b2", "next");
  });
  setup(fetch, cache);
  assert.equal(
    (await fetchChannelMapping("app-1", "production"))?.branchName,
    "main",
  );
  // Fire-and-forget invalidation, then an immediate read: the delete
  // must land before the read (no stale hit) and before the read's
  // write (the fresh value must survive).
  void invalidateChannelMapping("app-1", "production");
  assert.equal(
    (await fetchChannelMapping("app-1", "production"))?.branchName,
    "next",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    (await fetchChannelMapping("app-1", "production"))?.branchName,
    "next",
  );
  assert.equal(calls, 2, "fresh value must still be cached after the delete lands");
});

test("strict envelope decode: wrong-typed field is a decode error", async () => {
  const { asString, asArray, asRecord, followRedirects, goJsonMarshal } =
    await import("./expo.ts");
  assert.throws(() => asString(42), /cannot unmarshal number into string/);
  assert.throws(() => asArray({}), /cannot unmarshal object into slice/);
  assert.throws(() => asRecord([1]), /cannot unmarshal array into struct/);
  assert.equal(asString(null), "");
  assert.deepEqual(asArray(undefined), []);
  // Go float formatting via gostd encoder.
  assert.equal(goJsonMarshal({ n: 1e21 }), '{"n":1e+21}');
  assert.equal(goJsonMarshal({ n: 0.0000001 }), '{"n":1e-7}');
  assert.equal(goJsonMarshal({ n: 100 }), '{"n":100}');
  // Redirect: cross-host strips sensitive headers, 302 POST -> GET.
  const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
  const resp = await followRedirects(
    async (input, init) => {
      seen.push({ url: input, method: init.method, headers: init.headers });
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://other.example/x" },
        });
      }
      return new Response("ok", { status: 200 });
    },
    "https://api.expo.dev/graphql",
    {
      method: "POST",
      headers: { Authorization: "Bearer t", "Expo-Session": "s" },
      body: "{}",
      signal: new AbortController().signal,
    },
  );
  assert.equal(resp.status, 200);
  assert.equal(seen[1].method, "GET");
  assert.equal(seen[1].headers["Authorization"], undefined);
  assert.equal(seen[1].headers["Expo-Session"], undefined);
});

// Stage-10 audit A-3: a hung provider must fail closed at the
// timeout bound instead of hanging stateless dashboard reads.
test("provider timeout defaults to 5s and rejects invalid bounds", () => {
  setup(fakeFetch(() => jsonResponse({})).fetch);
  assert.equal(defaultGraphQLTimeoutMs, 5000);
  assert.equal(expoProviderDeps().graphQLTimeoutMs, 5000);
  assert.throws(
    () => setup(fakeFetch(() => jsonResponse({})).fetch, null, 0),
    /graphQLTimeoutMs must be a positive finite number/,
  );
  assert.throws(
    () =>
      setup(
        fakeFetch(() => jsonResponse({})).fetch,
        null,
        Number.POSITIVE_INFINITY,
      ),
    /graphQLTimeoutMs must be a positive finite number/,
  );
});

test("a hung provider lookup times out fail-closed on read paths", async () => {
  const hanging = hangingFetch();
  setup(hanging.fetch, null, 25);
  const started = Date.now();
  await assert.rejects(
    fetchBranches("app-1"),
    /expo GraphQL request timed out after 25ms/,
  );
  assert.ok(Date.now() - started < 2000, "bounded well under the hang");
  await assert.rejects(
    fetchBranchesMapping("app-1"),
    /expo GraphQL request timed out after 25ms/,
  );
});

test("a hung provider lookup fails auth closed, never as a match", async () => {
  const hanging = hangingFetch();
  setup(hanging.fetch, null, 25);
  // Self-username resolution answers "" on timeout...
  assert.equal(await fetchSelfUsername("app-1"), "");
  // ...so credential validation refuses instead of comparing
  // two unresolved usernames.
  await assert.rejects(
    validateAuth("app-1", { token: "caller-token", sessionSecret: null }),
    /timed out after 25ms|could not resolve/,
  );
});

test("fetchAppName timeout falls back and negative-caches", async () => {
  const hanging = hangingFetch();
  const cache = new FakeCache();
  setup(hanging.fetch, cache, 25);
  assert.equal(
    await fetchAppName(neverAbortingSignal(), "app-1"),
    "",
  );
  assert.equal(hanging.calls(), 1);
  // Second read is served by the negative cache: no second hang.
  assert.equal(
    await fetchAppName(neverAbortingSignal(), "app-1"),
    "",
  );
  assert.equal(hanging.calls(), 1);
});

test("a caller abort is not relabelled as a provider timeout", async () => {
  const hanging = hangingFetch();
  setup(hanging.fetch, null, 60_000);
  const controller = new AbortController();
  const pending = makeGraphQLRequest(
    controller.signal,
    "query { me { id } }",
    null,
    { token: "server-token", sessionSecret: null },
    {},
  );
  controller.abort(new Error("caller went away"));
  await assert.rejects(pending, /caller went away/);
});
