// Port of internal/cdn/cloudfront_secret_test.go: the Secrets
// Manager read is the fetchSecret seam, denied first and readable
// after, exactly as the Go test's fake manager behaves.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { initObjectStore, resetObjectStoreForTest } from "../objectstore/store.ts";
import { resetS3ConfigForTest } from "../objectstore/s3.ts";
import { FakeClock } from "../types/clock.ts";
import {
  getCdn,
  initCdn,
  resetCdnDepsForTest,
  resetCdnInstance,
  resolvedType,
} from "./cdn.ts";
import { resetCloudfrontForTest } from "./cloudfront.ts";
import { resetGenericCdnForTest } from "./generic.ts";

const env = new Map<string, string>();
const fixedNs = BigInt(Date.UTC(2026, 11, 31, 12, 0, 0)) * 1_000_000n;

test("cloudfront stays selected while its secret is denied", async () => {
  const keyPem = await readFile(
    new URL("../../test/keys/private-key-cloudfront-test.pem", import.meta.url),
    "utf8",
  );
  let denied = true;
  const values: Record<string, string> = {
    // Another CDN mode is available, and must not take over.
    STORAGE_MODE: "s3",
    S3_BUCKET_NAME: "test-bucket",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
    CLOUDFRONT_DOMAIN: "cdn.example.com",
    CLOUDFRONT_KEY_PAIR_ID: "KEYPAIR",
    AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID: "cloudfront-key-secret",
    CDN_BASE_URL: "",
    S3_CDN_PREFIX: "",
    BUCKET_KEY_PREFIX: "",
    S3_KEY_PREFIX: "",
    KEYS_STORAGE_TYPE: "",
    PRIVATE_CLOUDFRONT_KEY_PATH: "",
    PRIVATE_CLOUDFRONT_KEY_B64: "",
    GCS_BUCKET_NAME: "",
    GOOGLE_APPLICATION_CREDENTIALS_B64: "",
    AZURE_BLOB_CONTAINER_NAME: "",
    AZURE_STORAGE_ACCOUNT_NAME: "",
    AZURE_STORAGE_ACCOUNT_KEY: "",
    AZURE_BLOB_ENDPOINT: "",
    DISABLE_S3_DIRECT_CDN: "",
    AWS_BASE_ENDPOINT: "",
    AWS_S3_FORCE_PATH_STYLE: "",
  };
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetObjectStoreForTest();
  resetS3ConfigForTest();
  resetCdnDepsForTest();
  resetGenericCdnForTest();
  resetCloudfrontForTest();
  resetCdnInstance();
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  initCdn({
    clock: new FakeClock({ wallNs: fixedNs }),
    // FetchSecret returns "" when the secret cannot be read.
    fetchSecret: () => (denied ? "" : keyPem),
  });

  assert.equal(resolvedType(), "cloudfront");
  await assert.rejects(
    getCdn()?.computeRedirectionUrlForBlob("app-1", "hash") as Promise<string>,
    /CloudFront configuration is incomplete/,
  );

  denied = false;
  const url = await getCdn()?.computeRedirectionUrlForBlob("app-1", "hash");
  assert.ok(url?.includes("https://cdn.example.com/app-1/cas/hash?"), url);
  assert.ok(url?.includes("Signature="), url);
});
