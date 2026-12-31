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
import { generateKeyPairSync } from "node:crypto";
import { FakeClock } from "../../types/clock.ts";
import { initGcpProvider } from "./gcp.ts";
import {
  accessSecretVersion,
  fetchSecret,
  initSecretManager,
  readSecretWithoutRecordingFailure,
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


// metadataResponse answers the ADC metadata probe (/email) and token
// endpoint the way the GCE metadata server does, flavor header included.
function metadataResponse(input: string, token: string): Response {
  if (input.endsWith("/email")) {
    return new Response("svc@example.iam.gserviceaccount.com", {
      status: 200,
      headers: { "Metadata-Flavor": "Google" },
    });
  }
  return new Response(
    JSON.stringify({ access_token: token, expires_in: 3600 }),
    { status: 200, headers: { "Metadata-Flavor": "Google" } },
  );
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

test("accessSecretVersion rejects a non-string payload data", async () => {
  const service = setup(
    async () =>
      new Response(JSON.stringify({ payload: { data: 42 } }), {
        status: 200,
      }),
  );
  await assert.rejects(
    accessSecretVersion(neverAbortingSignal(), service, testVersionName),
    /payload data is not a string/,
  );
  const second = setup(
    async () =>
      new Response(JSON.stringify({ payload: "nope" }), { status: 200 }),
  );
  await assert.rejects(
    accessSecretVersion(neverAbortingSignal(), second, testVersionName),
    /payload is not an object/,
  );
});

test("body read failures classify like request failures", async () => {
  const cases: [string, unknown, boolean][] = [
    ["timeout", new DOMException("timed out", "TimeoutError"), true],
    ["connection break", new TypeError("fetch failed"), true],
    ["seam bug", new Error("programming error"), false],
  ];
  for (const [name, failure, transient] of cases) {
    const service = setup(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(failure);
            },
          }),
          { status: 200 },
        ),
    );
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
    assert.ok(caught !== null, name);
    assert.equal(secretReadIsTransient(caught), transient, name);
  }
});

function serviceAccountCredsB64(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return btoa(
    JSON.stringify({
      type: "service_account",
      client_email: "svc@proj.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      private_key_id: "key-1",
      token_uri: "https://oauth2.example.com/token",
    }),
  );
}

test("token exchange honors token_uri/kid, shares the deadline, singleflights", async () => {
  resetConfigForTest();
  const credsB64 = serviceAccountCredsB64();
  initConfigDefaults((key) =>
    key === "GOOGLE_APPLICATION_CREDENTIALS_B64" ? credsB64 : "",
  );
  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
  });
  let tokenCalls = 0;
  let tokenSignal: AbortSignal | undefined;
  let assertion = "";
  const secretAuth: string[] = [];
  initSecretManager({
    logPrintf: () => {},
    fetch: async (input, init) => {
      if (input === "https://oauth2.example.com/token") {
        tokenCalls++;
        tokenSignal = init?.signal;
        assertion = new URLSearchParams(init?.body ?? "").get("assertion") ?? "";
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      }
      secretAuth.push(init?.headers?.["Authorization"] ?? "");
      return writeSecretPayload("key");
    },
  });
  const [a, b] = await Promise.all([
    fetchSecret(testVersionName),
    fetchSecret("projects/p/secrets/other/versions/1"),
  ]);
  assert.equal(a, "key");
  assert.equal(b, "key");
  assert.equal(tokenCalls, 1, "concurrent lookups share one token fetch");
  assert.ok(tokenSignal instanceof AbortSignal, "deadline signal reaches token fetch");
  assert.deepEqual(secretAuth, ["Bearer tok", "Bearer tok"]);
  const [headerB64, claimsB64] = assertion.split(".");
  const header = JSON.parse(
    Buffer.from(headerB64, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  const claims = JSON.parse(
    Buffer.from(claimsB64, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  assert.equal(header["kid"], "key-1");
  assert.equal(claims["aud"], "https://oauth2.example.com/token");
});

test("metadata token failure classifies and logs through the default cache", async () => {
  resetConfigForTest();
  initConfigDefaults(() => "");
  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
  });
  const logs: string[] = [];
  let calls = 0;
  initSecretManager({
    logPrintf: (message) => logs.push(message),
    fetch: async () => {
      calls++;
      throw new DOMException("timed out", "TimeoutError");
    },
  });
  let caught: unknown = null;
  try {
    await readSecretWithoutRecordingFailure(testVersionName);
  } catch (err) {
    caught = err;
  }
  assert.equal(secretReadIsTransient(caught), true, "token timeout is transient");
  assert.equal(await fetchSecret(testVersionName), "");
  assert.ok(
    logs.some((line) => line.startsWith("Failed to read secret ")),
    logs.join("\n"),
  );
  assert.ok(calls >= 1);
});

test("default cache memoizes and a replaced composition drops the token", async () => {
  resetConfigForTest();
  initConfigDefaults(() => "");
  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
  });
  let tokenCalls = 0;
  let secretCalls = 0;
  const handler: FetchLike = async (input) => {
    if (input.includes("metadata.google.internal")) {
      if (input.endsWith("/token")) tokenCalls++;
      return metadataResponse(input, "tok");
    }
    secretCalls++;
    return writeSecretPayload("key");
  };
  initSecretManager({ fetch: handler, logPrintf: () => {} });
  assert.equal(await fetchSecret(testVersionName), "key");
  assert.equal(await fetchSecret(testVersionName), "key");
  assert.equal(secretCalls, 1, "second read must come from the memo");
  assert.equal(tokenCalls, 1);

  // Re-init is a new process: memo and token are gone.
  initSecretManager({ fetch: handler, logPrintf: () => {} });
  assert.equal(await fetchSecret(testVersionName), "key");
  assert.equal(secretCalls, 2);
  assert.equal(tokenCalls, 2);
});

test("in-flight token fetch from a replaced composition cannot repopulate", async () => {
  resetConfigForTest();
  initConfigDefaults(() => "");
  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
  });
  let releaseToken!: (resp: Response) => void;
  const pendingToken = new Promise<Response>((resolve) => {
    releaseToken = resolve;
  });
  initSecretManager({
    logPrintf: () => {},
    fetch: async (input, init) => {
      if (input.includes("metadata.google.internal")) {
        return input.endsWith("/email")
          ? metadataResponse(input, "old-tok")
          : pendingToken;
      }
      return writeSecretPayload(
        init?.headers?.["Authorization"] === "Bearer old-tok" ? "old" : "new",
      );
    },
  });
  const first = fetchSecret(testVersionName);
  // Let the token fetch start, then replace the composition.
  await new Promise((resolve) => setTimeout(resolve, 10));
  let newTokenCalls = 0;
  initSecretManager({
    logPrintf: () => {},
    fetch: async (input, init) => {
      if (input.includes("metadata.google.internal")) {
        if (input.endsWith("/token")) newTokenCalls++;
        return metadataResponse(input, "new-tok");
      }
      return writeSecretPayload(
        init?.headers?.["Authorization"] === "Bearer old-tok" ? "old" : "new",
      );
    },
  });
  releaseToken(metadataResponse("https://metadata/token", "old-tok"));
  assert.equal(await first, "old");
  // The old token must not be cached in the new composition: the next
  // read mints a fresh one through the new fetch.
  assert.equal(await fetchSecret(testVersionName), "new");
  assert.equal(newTokenCalls, 1);
});
