// Judge tests for get_server_config (no Go _test.go): masking parity with
// /api/settings and the principal gate.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { getServerConfigHandler } from "./get_server_config.ts";
import { marshalGetServerConfigOutput } from "./get_server_config.marshal.ts";
import {
  callToolRequestFor,
  makePrincipal,
  readDeps,
  testCtx,
} from "./test_helpers.ts";

function setupEnv(values: Record<string, string>): void {
  resetConfigForTest();
  initConfigDefaults((key) => values[key] ?? "", {
    logger: {
      printf() {},
      fatalf(format, ...args) {
        throw new Error([format, ...args.map(String)].join(" "));
      },
    },
  });
}

test("getServerConfigMasksSecrets", async () => {
  setupEnv({
    BASE_URL: "https://updates.example.com",
    STORAGE_MODE: "s3",
    S3_BUCKET_NAME: "bucket",
    AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    CLOUDFRONT_KEY_PAIR_ID: "K2JCJMDEHXQW5F",
    PRIVATE_CLOUDFRONT_KEY_B64: "LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQ==",
    REDIS_HOST: "redis.internal",
  });
  const deps = readDeps();
  const output = await getServerConfigHandler(deps)(
    testCtx,
    callToolRequestFor(makePrincipal({ userId: "user-1" })),
  );
  assert.equal(output.baseUrl, "https://updates.example.com");
  assert.equal(output.storageMode, "s3");
  assert.equal(output.s3BucketName, "bucket");
  assert.equal(output.redisHost, "redis.internal");
  // Masked like the dashboard: *** plus the first five bytes, never the
  // secret itself.
  assert.equal(output.awsAccessKeyId, "***AKIAI");
  assert.equal(output.cloudfrontKeyPairId, "***K2JCJ");
  assert.ok(!output.privateCloudfrontKeyB64.includes("CRUdJTiBSU0"));
  const wire = marshalGetServerConfigOutput(output);
  assert.ok(!wire.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(!wire.includes("cacheMode"), "empty omitempty fields stay off the wire");
});

test("getServerConfigWithoutPrincipal", async () => {
  setupEnv({});
  await assert.rejects(
    getServerConfigHandler(readDeps())(testCtx, callToolRequestFor(null)),
    /no authenticated account/,
  );
});

test("getServerConfigUnwiredSsoReadsDisabled", async () => {
  setupEnv({});
  const deps = readDeps();
  deps.ssoEnabled = null;
  const output = await getServerConfigHandler(deps)(
    testCtx,
    callToolRequestFor(makePrincipal({ userId: "user-1" })),
  );
  assert.equal(output.ssoEnabled, false);
});
