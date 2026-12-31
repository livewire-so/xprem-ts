// Port of internal/providers/aws/aws_test.go (the secretcache-timing
// cases belong to the secretcache shard; here the fetch seam stands in
// for the fake Secrets Manager), plus a SigV4 golden produced by the AWS
// Go SDK signer at a fixed time.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { FakeClock } from "../../types/clock.ts";
import {
  applyS3ClientOptions,
  AwsApiError,
  checkSecret,
  fetchSecret,
  getS3Client,
  initAwsProvider,
  secretReadIsTransient,
  signSigV4,
  uriEncode,
  type FetchLike,
  type S3ClientConfig,
} from "./aws.ts";

const env = new Map<string, string>();

function setup(
  values: Record<string, string>,
  fetch: FetchLike,
  secretAccessTimeoutNs?: bigint,
): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  initAwsProvider({
    fetch,
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
    logPrintf: () => {},
    secretAccessTimeoutNs,
  });
}

const testSecretName = "xprem/private-key";

function useFakeSecretsManager(handler: FetchLike): void {
  setup(
    {
      AWS_ENDPOINT_URL_SECRETS_MANAGER: "http://127.0.0.1:9999",
      AWS_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
    },
    handler,
  );
}

function writeSecretString(value: string): Response {
  return new Response(
    JSON.stringify({ Name: testSecretName, SecretString: value }),
    {
      status: 200,
      headers: { "Content-Type": "application/x-amz-json-1.1" },
    },
  );
}

function writeSecretsManagerError(status: number, code: string): Response {
  return new Response(JSON.stringify({ __type: code, message: code }), {
    status,
    headers: { "Content-Type": "application/x-amz-json-1.1" },
  });
}

test("applyS3ClientOptions uses path style when enabled", () => {
  setup({ AWS_S3_FORCE_PATH_STYLE: "true" }, async () => writeSecretString(""));
  const options: S3ClientConfig = {
    region: "",
    credentials: null,
    baseEndpoint: null,
    usePathStyle: false,
  };
  applyS3ClientOptions(options);
  assert.equal(options.usePathStyle, true);
});

test("applyS3ClientOptions uses virtual-host style by default", () => {
  setup({}, async () => writeSecretString(""));
  const options: S3ClientConfig = {
    region: "",
    credentials: null,
    baseEndpoint: null,
    usePathStyle: true,
  };
  applyS3ClientOptions(options);
  assert.equal(options.usePathStyle, false);
});

test("fetchSecret reads the secret string", async () => {
  let seenTarget = "";
  let seenAuth = "";
  useFakeSecretsManager(async (_input, init) => {
    seenTarget = init?.headers?.["X-Amz-Target"] ?? "";
    seenAuth = init?.headers?.["Authorization"] ?? "";
    return writeSecretString("key");
  });
  assert.equal(await fetchSecret(testSecretName), "key");
  assert.equal(seenTarget, "secretsmanager.GetSecretValue");
  assert.match(seenAuth, /^AWS4-HMAC-SHA256 Credential=test\//);
});

test("fetchSecret returns nothing when the first read times out", async () => {
  setup(
    {
      AWS_ENDPOINT_URL_SECRETS_MANAGER: "http://127.0.0.1:9999",
      AWS_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
    },
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      }),
    50n * 1_000_000n,
  );
  assert.equal(await fetchSecret(testSecretName), "");
});

test("fetchSecret returns nothing when the first read is denied", async () => {
  useFakeSecretsManager(async () =>
    writeSecretsManagerError(400, "AccessDeniedException"),
  );
  assert.equal(await fetchSecret(testSecretName), "");
});

test("checkSecret fails on a refusal, not on an outage", async () => {
  let status = 400;
  let code = "AccessDeniedException";
  useFakeSecretsManager(async () => writeSecretsManagerError(status, code));
  await assert.rejects(checkSecret(testSecretName), new RegExp(testSecretName));
  status = 500;
  code = "InternalServiceError";
  await checkSecret(testSecretName);
});

test("secretReadIsTransient only for an outage", async () => {
  const answers: Record<
    string,
    { handler: FetchLike; transient: boolean }
  > = {
    "server error": {
      handler: async () =>
        writeSecretsManagerError(500, "InternalServiceError"),
      transient: true,
    },
    throttling: {
      handler: async () =>
        writeSecretsManagerError(400, "ThrottlingException"),
      transient: true,
    },
    "connection closed": {
      handler: async () => {
        throw new TypeError("fetch failed");
      },
      transient: true,
    },
    "access denied": {
      handler: async () =>
        writeSecretsManagerError(400, "AccessDeniedException"),
      transient: false,
    },
    "secret deleted": {
      handler: async () =>
        writeSecretsManagerError(400, "ResourceNotFoundException"),
      transient: false,
    },
    "no secret string": {
      handler: async () =>
        new Response(JSON.stringify({ Name: testSecretName }), {
          status: 200,
          headers: { "Content-Type": "application/x-amz-json-1.1" },
        }),
      transient: false,
    },
    "empty secret string": {
      handler: async () => writeSecretString(""),
      transient: false,
    },
  };
  for (const [name, answer] of Object.entries(answers)) {
    useFakeSecretsManager(answer.handler);
    let caught: unknown = null;
    try {
      await checkSecret(testSecretName);
    } catch (err) {
      caught = err;
    }
    if (answer.transient) {
      assert.equal(caught, null, `${name}: outage must not fail checkSecret`);
    } else {
      assert.ok(caught !== null, `${name}: refusal must fail checkSecret`);
      assert.equal(
        secretReadIsTransient(
          (caught as { causes: unknown[] }).causes[0],
        ),
        false,
        name,
      );
    }
  }
});

test("signSigV4 golden matches the AWS Go SDK signer", () => {
  const headers = signSigV4({
    method: "POST",
    url: "https://secretsmanager.eu-west-1.amazonaws.com/",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": "secretsmanager.GetSecretValue",
    },
    body: '{"SecretId":"xprem/private-key"}',
    service: "secretsmanager",
    region: "eu-west-1",
    credentials: {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      sessionToken: "",
    },
    nowNs: 1767323045n * 1_000_000_000n, // 2026-01-02T03:04:05Z
  });
  assert.equal(headers["X-Amz-Date"], "20260102T030405Z");
  assert.equal(
    headers["Authorization"],
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260102/eu-west-1/secretsmanager/aws4_request, " +
      "SignedHeaders=content-length;content-type;host;x-amz-date;x-amz-target, " +
      "Signature=fa387e418faeb3abee140d10b28b21a306df372a33e3e6569d1bc351bc6618e6",
  );
});

test("signSigV4 canonicalizes query, headers, and empty body", () => {
  assert.equal(uriEncode("a!'()*b c"), "a%21%27%28%29%2Ab%20c");
  const base = {
    method: "GET",
    service: "s3",
    region: "eu-west-1",
    credentials: {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret",
      sessionToken: "",
    },
    nowNs: 1767323045n * 1_000_000_000n,
  };
  const dup = signSigV4({
    ...base,
    url: "https://example.com/?b=2&b=1&a=!'()*",
    headers: { "X-Test": "  a   b ", "x-test": "c" },
    body: "",
  });
  const equivalent = signSigV4({
    ...base,
    url: "https://example.com/?a=%21%27%28%29%2A&b=1&b=2",
    headers: { "x-test": "a b,c" },
    body: "",
  });
  assert.equal(dup["Authorization"], equivalent["Authorization"]);
  assert.ok(
    dup["Authorization"].includes("SignedHeaders=host;x-amz-date;x-test,"),
    dup["Authorization"],
  );
  assert.ok(!dup["Authorization"].includes("content-length"));
  assert.throws(
    () =>
      signSigV4({
        ...base,
        url: "https://example.com/",
        headers: {},
        body: "",
        credentials: { accessKeyId: "", secretAccessKey: "s", sessionToken: "" },
      }),
    /empty credentials/,
  );
  assert.throws(
    () =>
      signSigV4({
        ...base,
        url: "https://example.com/",
        headers: {},
        body: "",
        region: "",
      }),
    /empty credentials/,
  );
});

test("secretReadIsTransient follows the Go standard retryer sets", () => {
  const cases: [number, string, boolean][] = [
    [500, "InternalServiceError", true],
    [502, "Whatever", true],
    [503, "ServiceUnavailable", true],
    [504, "Whatever", true],
    [501, "InternalServiceError", false],
    [505, "InternalError", false],
    [400, "ThrottlingException", true],
    [400, "ConnectionError", true],
    [400, "InternalError", false],
    [400, "ServiceUnavailable", false],
    [403, "AccessDeniedException", false],
  ];
  for (const [status, code, want] of cases) {
    assert.equal(
      secretReadIsTransient(new AwsApiError(status, code, code)),
      want,
      `${status} ${code}`,
    );
  }
});

test("default secret cache memoizes, pauses failures, and logs", async () => {
  let calls = 0;
  let fail = false;
  const logs: string[] = [];
  env.clear();
  for (const [k, v] of Object.entries({
    AWS_ENDPOINT_URL_SECRETS_MANAGER: "http://127.0.0.1:9999",
    AWS_REGION: "eu-west-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
  })) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  initAwsProvider({
    fetch: async () => {
      calls++;
      return fail
        ? writeSecretsManagerError(400, "AccessDeniedException")
        : writeSecretString("key");
    },
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
    logPrintf: (message) => logs.push(message),
  });
  assert.equal(await fetchSecret(testSecretName), "key");
  assert.equal(await fetchSecret(testSecretName), "key");
  assert.equal(calls, 1, "second read must come from the memo");
  // checkSecret passes on the known value without a read, even though
  // the manager would now refuse.
  fail = true;
  await checkSecret(testSecretName);
  assert.equal(calls, 1);

  // A fresh composition: the first failure is logged and answered from
  // the failure pause without another read.
  initAwsProvider({
    fetch: async () => {
      calls++;
      return writeSecretsManagerError(400, "AccessDeniedException");
    },
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
    logPrintf: (message) => logs.push(message),
  });
  const before = calls;
  assert.equal(await fetchSecret(testSecretName), "");
  assert.equal(await fetchSecret(testSecretName), "");
  assert.equal(calls, before + 1, "failure pause must absorb the retry");
  assert.ok(
    logs.some((line) => line.startsWith("Failed to read secret ")),
    logs.join("\n"),
  );
});

test("fetch rejection classification is explicit", async () => {
  useFakeSecretsManager(async () => {
    throw new Error("programming error in seam");
  });
  await assert.rejects(checkSecret(testSecretName), /not readable/);

  // Body read timeout is transient, like the request timeout.
  useFakeSecretsManager(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(
              new DOMException("timed out", "TimeoutError"),
            );
          },
        }),
        { status: 200 },
      ),
  );
  await checkSecret(testSecretName);
});

test("getS3Client drops the session token for static env credentials", () => {
  setup(
    {
      AWS_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      AWS_SESSION_TOKEN: "session-token",
    },
    async () => writeSecretString("key"),
  );
  assert.equal(getS3Client().credentials?.sessionToken, "");
});

test("initAwsProvider restores the default secret timeout", async () => {
  const slow: FetchLike = (_input, init) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(writeSecretString("key")), 120);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    });
  setup(
    {
      AWS_ENDPOINT_URL_SECRETS_MANAGER: "http://127.0.0.1:9999",
      AWS_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
    },
    slow,
    30n * 1_000_000n,
  );
  assert.equal(await fetchSecret(testSecretName), "");
  // Re-init without the override: the 30ms test timeout must not leak.
  useFakeSecretsManager(slow);
  assert.equal(await fetchSecret(testSecretName), "key");
});
