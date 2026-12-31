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
  checkSecret,
  fetchSecret,
  initAwsProvider,
  secretReadIsTransient,
  signSigV4,
  type FetchLike,
  type S3Client,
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
  const options: S3Client = {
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
  const options: S3Client = {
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
