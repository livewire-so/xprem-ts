// Port of internal/cdn/patch_redirect_test.go.
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { initObjectStore, resetObjectStoreForTest } from "../objectstore/store.ts";
import { resetS3ConfigForTest } from "../objectstore/s3.ts";
import { FakeClock } from "../types/clock.ts";
import { errorsIs } from "../types/errors.ts";
import {
  errPatchRedirectUnsupported,
  getCdn,
  initCdn,
  resetCdnDepsForTest,
  resetCdnInstance,
  resolvedType,
  supportsPatchRedirect,
} from "./cdn.ts";
import { resetCloudfrontForTest } from "./cloudfront.ts";
import { resetGenericCdnForTest } from "./generic.ts";

const env = new Map<string, string>();
const fixedNs = BigInt(Date.UTC(2026, 11, 31, 12, 0, 0)) * 1_000_000n;

function setupEnv(values: Record<string, string> = {}): void {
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
  initCdn({ clock: new FakeClock({ wallNs: fixedNs }) });
}

function clearCdnEnv(values: Record<string, string> = {}): void {
  setupEnv({
    STORAGE_MODE: "",
    S3_BUCKET_NAME: "",
    GCS_BUCKET_NAME: "",
    GOOGLE_APPLICATION_CREDENTIALS_B64: "",
    CDN_BASE_URL: "",
    S3_CDN_PREFIX: "",
    BUCKET_KEY_PREFIX: "",
    S3_KEY_PREFIX: "",
    KEYS_STORAGE_TYPE: "",
    CLOUDFRONT_DOMAIN: "",
    CLOUDFRONT_KEY_PAIR_ID: "",
    PRIVATE_CLOUDFRONT_KEY_PATH: "",
    PRIVATE_CLOUDFRONT_KEY_B64: "",
    AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID: "",
    AZURE_BLOB_CONTAINER_NAME: "",
    AZURE_STORAGE_ACCOUNT_NAME: "",
    AZURE_STORAGE_ACCOUNT_KEY: "",
    AZURE_BLOB_ENDPOINT: "",
    DISABLE_S3_DIRECT_CDN: "",
    AWS_BASE_ENDPOINT: "",
    AWS_S3_FORCE_PATH_STYLE: "",
    ...values,
  });
}

function s3CdnEnv(values: Record<string, string> = {}): Record<string, string> {
  return {
    STORAGE_MODE: "s3",
    S3_BUCKET_NAME: "test-bucket",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
    ...values,
  };
}

test("supportsPatchRedirect only with an edge", () => {
  clearCdnEnv();
  assert.equal(supportsPatchRedirect(), false, "no CDN");

  clearCdnEnv(s3CdnEnv());
  assert.equal(
    supportsPatchRedirect(),
    false,
    `s3 direct (resolved ${resolvedType()})`,
  );

  clearCdnEnv(s3CdnEnv({ CDN_BASE_URL: "https://cdn.example.com" }));
  assert.equal(supportsPatchRedirect(), true, "generic");
});

test("generic computeRedirectionUrlForPatch", async () => {
  clearCdnEnv(
    s3CdnEnv({
      CDN_BASE_URL: "https://cdn.example.com/",
      BUCKET_KEY_PREFIX: "prefix/",
    }),
  );
  const url = await getCdn()?.computeRedirectionUrlForPatch(
    "app",
    "main",
    "target-uuid",
    "source-uuid",
  );
  assert.equal(
    url,
    "https://cdn.example.com/prefix/app/bsdiff/main/target-uuid/source-uuid",
  );
});

test("s3-direct refuses patch redirect", async () => {
  clearCdnEnv(s3CdnEnv());
  await assert.rejects(
    getCdn()?.computeRedirectionUrlForPatch("app", "main", "target-uuid", "source-uuid") as Promise<string>,
    (err: unknown) => errorsIs(err, errPatchRedirectUnsupported),
  );
});
