// Port of internal/providers/gcp/secretmanager_test.go (the
// secretcache-timing cases belong to the secretcache shard; here the
// fetch seam stands in for the fake Secret Manager).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { neverAbortingSignal } from "../expo/expo.ts";
import {
  accessSecretVersion,
  fetchSecret,
  initSecretManager,
  secretReadIsTransient,
  type FetchLike,
  type SecretManagerService,
} from "./secretmanager.ts";

const testVersionName = "projects/p/secrets/xprem-private/versions/3";

function fakeService(
  handler: FetchLike,
): { service: SecretManagerService; fetch: FetchLike } {
  return {
    fetch: handler,
    service: {
      endpoint: "http://127.0.0.1:9999",
      getAccessToken: async () => "",
    },
  };
}

function setup(handler: FetchLike): SecretManagerService {
  resetConfigForTest();
  initConfigDefaults(() => "");
  const { service, fetch } = fakeService(handler);
  initSecretManager({ fetch, service });
  return service;
}

function writeSecretPayload(value: string): Response {
  return new Response(
    JSON.stringify({
      payload: { data: btoa(value) },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function writeSecretManagerError(status: number): Response {
  return new Response(JSON.stringify({ error: { code: status } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("accessSecretVersion decodes payload", async () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n";
  let seenPath = "";
  const service = setup(async (input) => {
    seenPath = new URL(input).pathname;
    return new Response(
      JSON.stringify({
        name: testVersionName,
        payload: { data: btoa(pem) },
      }),
      { status: 200 },
    );
  });
  const value = await accessSecretVersion(
    neverAbortingSignal(),
    service,
    testVersionName,
  );
  assert.equal(value, pem);
  assert.equal(seenPath, "/v1/" + testVersionName + ":access");
});

test("accessSecretVersion fails without payload", async () => {
  const service = setup(
    async () =>
      new Response(JSON.stringify({ name: testVersionName }), { status: 200 }),
  );
  await assert.rejects(
    accessSecretVersion(neverAbortingSignal(), service, testVersionName),
    /has no payload/,
  );
});

test("accessSecretVersion returns API errors", async () => {
  const service = setup(
    async () =>
      new Response(
        JSON.stringify({
          error: { code: 403, message: "Permission denied" },
        }),
        { status: 403 },
      ),
  );
  await assert.rejects(
    accessSecretVersion(neverAbortingSignal(), service, testVersionName),
    /Permission denied/,
  );
});

test("fetchSecret reads through the service", async () => {
  setup(async () => writeSecretPayload("key"));
  assert.equal(await fetchSecret(testVersionName), "key");
  setup(async () => writeSecretManagerError(404));
  assert.equal(await fetchSecret(testVersionName), "");
});

test("secretReadIsTransient only for an outage", async () => {
  const answers: Record<string, { handler: FetchLike; transient: boolean }> =
    {
      "server error": {
        handler: async () => writeSecretManagerError(503),
        transient: true,
      },
      throttling: {
        handler: async () => writeSecretManagerError(429),
        transient: true,
      },
      "connection closed": {
        handler: async () => {
          throw new TypeError("fetch failed");
        },
        transient: true,
      },
      "access denied": {
        handler: async () => writeSecretManagerError(403),
        transient: false,
      },
      "version deleted": {
        handler: async () => writeSecretManagerError(404),
        transient: false,
      },
      "no payload": {
        handler: async () =>
          new Response(JSON.stringify({ name: testVersionName }), {
            status: 200,
          }),
        transient: false,
      },
      "empty answer": {
        handler: async () => new Response("", { status: 200 }),
        transient: false,
      },
    };
  for (const [name, answer] of Object.entries(answers)) {
    const service = setup(answer.handler);
    let caught: unknown = null;
    try {
      await accessSecretVersion(
        neverAbortingSignal(),
        service,
        testVersionName,
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught !== null, `${name}: expected an error`);
    assert.equal(secretReadIsTransient(caught), answer.transient, name);
  }

  // No answer in time.
  const service = setup(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      }),
  );
  let caught: unknown = null;
  try {
    await accessSecretVersion(
      AbortSignal.timeout(50),
      service,
      testVersionName,
    );
  } catch (err) {
    caught = err;
  }
  assert.equal(secretReadIsTransient(caught), true, "timeout is transient");
});
