// Port of internal/cdn/cdn_test.go, plus joinPath golden vectors
// from Go's net/url.JoinPath and a CloudFront canned-policy golden
// vector produced with the pinned Go SDK signer
// (feature/cloudfront/sign v1.11.7) at a fixed expiry.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { initObjectStore, resetObjectStoreForTest } from "../objectstore/store.ts";
import { resetS3ConfigForTest } from "../objectstore/s3.ts";
import { FakeClock } from "../types/clock.ts";
import { errorsIs } from "../types/errors.ts";
import { AzureBlobDirectCDN } from "./azure_direct.ts";
import {
  errPatchRedirectUnsupported,
  getCdn,
  initCdn,
  resetCdnDepsForTest,
  resetCdnInstance,
  resolvedType,
  type CDN,
} from "./cdn.ts";
import { CloudfrontCDN, resetCloudfrontForTest } from "./cloudfront.ts";
import { GCSDirectCDN } from "./gcs_direct.ts";
import { GenericCDN, joinPath, resetGenericCdnForTest, resolveCdnBaseUrl } from "./generic.ts";
import { S3DirectCDN } from "./s3_direct.ts";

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

// The aws package builds its S3 client once per process, so every
// s3-direct test must set the exact same AWS env before the first
// presign (resetS3ConfigForTest stands in for the process boundary).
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

test("getCdn returns s3-direct when s3 configured", () => {
  clearCdnEnv(s3CdnEnv());
  const cdn = getCdn();
  assert.ok(cdn instanceof S3DirectCDN, `expected S3DirectCDN, got ${cdn}`);
  assert.equal(resolvedType(), "s3-direct");
});

test("getCdn returns generic with CDN_BASE_URL on s3", () => {
  // s3-direct is always available in s3 mode with credentials, so
  // the explicitly configured base URL must win.
  clearCdnEnv(s3CdnEnv({ CDN_BASE_URL: "https://cdn.example.com" }));
  assert.ok(getCdn() instanceof GenericCDN);
});

test("getCdn skips s3-direct when disabled", () => {
  clearCdnEnv(s3CdnEnv({ DISABLE_S3_DIRECT_CDN: "true" }));
  assert.equal(getCdn(), null);
  assert.equal(resolvedType(), "");
});

test("s3-direct blob URL carries prefix and cas layout", async () => {
  clearCdnEnv(s3CdnEnv({ BUCKET_KEY_PREFIX: "prefix" }));
  const got = await new S3DirectCDN().computeRedirectionUrlForBlob(
    "app-1",
    "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ",
  );
  assert.ok(
    got.startsWith(
      "https://test-bucket.s3.us-east-1.amazonaws.com/prefix/app-1/cas/LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ?",
    ),
    got,
  );
});

test("s3-direct asset URL is presigned for 900s", async () => {
  clearCdnEnv(s3CdnEnv({ BUCKET_KEY_PREFIX: "prefix" }));
  const got = await new S3DirectCDN().computeRedirectionUrlForAsset(
    "app-1",
    "production",
    "1",
    "1674170951",
    "bundles/android.js",
  );
  assert.ok(
    got.startsWith(
      "https://test-bucket.s3.us-east-1.amazonaws.com/prefix/app-1/production/1/1674170951/bundles/android.js?",
    ),
    got,
  );
  for (const param of ["X-Amz-Signature=", "X-Amz-Expires=900", "X-Amz-Credential="]) {
    assert.ok(got.includes(param), `${param} in ${got}`);
  }
});

function azureCdnEnv(values: Record<string, string> = {}): Record<string, string> {
  return {
    STORAGE_MODE: "azure",
    AZURE_BLOB_CONTAINER_NAME: "updates",
    AZURE_STORAGE_ACCOUNT_NAME: "devstoreaccount1",
    AZURE_STORAGE_ACCOUNT_KEY:
      "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
    ...values,
  };
}

test("getCdn returns azure-direct when azure configured", () => {
  clearCdnEnv(azureCdnEnv());
  assert.ok(getCdn() instanceof AzureBlobDirectCDN);
  assert.equal(resolvedType(), "azure-direct");
});

test("getCdn returns generic with CDN_BASE_URL on azure", () => {
  clearCdnEnv(azureCdnEnv({ CDN_BASE_URL: "https://cdn.example.com" }));
  assert.ok(getCdn() instanceof GenericCDN);
});

test("azure-direct blob and asset URLs are SAS-signed read URLs", async () => {
  clearCdnEnv(azureCdnEnv({ BUCKET_KEY_PREFIX: "prefix" }));
  const cdn = new AzureBlobDirectCDN();
  const blob = await cdn.computeRedirectionUrlForBlob(
    "app-1",
    "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ",
  );
  assert.ok(
    blob.startsWith(
      "https://devstoreaccount1.blob.core.windows.net/updates/prefix/app-1/cas/LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ?",
    ),
    blob,
  );
  const asset = await cdn.computeRedirectionUrlForAsset(
    "app-1",
    "production",
    "1",
    "1674170951",
    "bundles/android.js",
  );
  assert.ok(
    asset.startsWith(
      "https://devstoreaccount1.blob.core.windows.net/updates/prefix/app-1/production/1/1674170951/bundles/android.js?",
    ),
    asset,
  );
  for (const param of ["sig=", "se=", "sp=r"]) {
    assert.ok(asset.includes(param), `${param} in ${asset}`);
  }
});

test("getCdn returns gcs-direct when gcs configured", () => {
  clearCdnEnv({
    STORAGE_MODE: "gcs",
    GCS_BUCKET_NAME: "test-bucket",
    GOOGLE_APPLICATION_CREDENTIALS_B64: "e3ZhbHVlOiAxfQ==",
  });
  assert.ok(getCdn() instanceof GCSDirectCDN);
  assert.equal(resolvedType(), "gcs-direct");
});

test("getCdn returns generic with legacy S3_CDN_PREFIX", () => {
  clearCdnEnv({
    STORAGE_MODE: "s3",
    S3_BUCKET_NAME: "test-bucket",
    S3_CDN_PREFIX: "https://cdn.example.com",
  });
  assert.ok(getCdn() instanceof GenericCDN);
});

test("getCdn returns generic with CDN_BASE_URL on gcs", () => {
  clearCdnEnv({
    STORAGE_MODE: "gcs",
    GCS_BUCKET_NAME: "test-bucket",
    GOOGLE_APPLICATION_CREDENTIALS_B64: "e3ZhbHVlOiAxfQ==",
    CDN_BASE_URL: "https://cdn.example.com",
  });
  assert.ok(getCdn() instanceof GenericCDN);
});

test("generic CDN unavailable with local storage", () => {
  clearCdnEnv({
    STORAGE_MODE: "local",
    CDN_BASE_URL: "https://cdn.example.com",
  });
  assert.equal(getCdn(), null);
});

test("getCdn prefers cloudfront over generic", async () => {
  const keyPem = await readFile(
    new URL("../../test/keys/private-key-cloudfront-test.pem", import.meta.url),
    "utf8",
  );
  clearCdnEnv(
    s3CdnEnv({
      CDN_BASE_URL: "https://cdn.example.com",
      CLOUDFRONT_DOMAIN: "https://cloudfront.example.com",
      CLOUDFRONT_KEY_PAIR_ID: "test",
      PRIVATE_CLOUDFRONT_KEY_PATH: "../../test/keys/private-key-cloudfront-test.pem",
    }),
  );
  initCdn({
    clock: new FakeClock({ wallNs: fixedNs }),
    readPemFile: () => keyPem,
  });
  assert.ok(getCdn() instanceof CloudfrontCDN);
  assert.equal(resolvedType(), "cloudfront");
});

test("cloudfront canned-policy golden vector", async () => {
  const keyPem = await readFile(
    new URL("../../test/keys/private-key-cloudfront-test.pem", import.meta.url),
    "utf8",
  );
  clearCdnEnv({
    CLOUDFRONT_DOMAIN: "cdn.example.com",
    CLOUDFRONT_KEY_PAIR_ID: "KEYPAIR",
    BUCKET_KEY_PREFIX: "prefix",
    PRIVATE_CLOUDFRONT_KEY_B64: Buffer.from(keyPem).toString("base64"),
    KEYS_STORAGE_TYPE: "environment",
  });
  // Go vector: resource https://cdn.example.com/prefix/app-1/cas/hash,
  // expiry fixedNs + 10 minutes.
  const got = await new CloudfrontCDN().computeRedirectionUrlForBlob("app-1", "hash");
  assert.equal(
    got,
    "https://cdn.example.com/prefix/app-1/cas/hash?Policy=eyJTdGF0ZW1lbnQiOlt7IlJlc291cmNlIjoiaHR0cHM6Ly9jZG4uZXhhbXBsZS5jb20vcHJlZml4L2FwcC0xL2Nhcy9oYXNoIiwiQ29uZGl0aW9uIjp7IkRhdGVMZXNzVGhhbiI6eyJBV1M6RXBvY2hUaW1lIjoxNzk4NzE5MDAwfX19XX0_&Signature=L7tLOQCAlLAK-s20un22ktynzDejcNSYEsAgu7a62nFAWzsFt-9oXI3XARim3ionvGWlKXfUq2m9W6g842WEdsC8YD0MjaZqR3N4ZUwA0FBVUjjjlexmBlH6GnIqi5yGuno7FNhxXTvYyfAshZ2jHgreOfmf6cReO5x6mbsDEm7W2xSyq~bxzFnvZkqB7EoXNmxRxHY3lCtQ88qn1Wd~QgHYIGp67uHJw7hhTGY~JZkPNYhJlCavlofWfLvERVRpidHnntEWHefTi60aaV2uMSRPzaKpMDFv9SmCg6EoarciEpEo8E5rv93mMty0lQqwItBJT92jCYe6rZZFF5GthA__&Key-Pair-Id=KEYPAIR",
  );
});

test("cloudfront incomplete configuration fails closed", async () => {
  clearCdnEnv({ CLOUDFRONT_DOMAIN: "cdn.example.com" });
  await assert.rejects(
    new CloudfrontCDN().computeRedirectionUrlForBlob("app-1", "hash"),
    /CloudFront configuration is incomplete/,
  );
});

test("generic CDN asset URL table", async () => {
  const cases: {
    name: string;
    baseUrl: string;
    legacyUrl: string;
    keyPrefix: string;
    expected: string;
  }[] = [
    {
      name: "multi segment asset",
      baseUrl: "https://cdn.example.com",
      legacyUrl: "",
      keyPrefix: "",
      expected:
        "https://cdn.example.com/test-app-id/production/1/1674170951/bundles/android-abc.js",
    },
    {
      name: "bucket key prefix included once",
      baseUrl: "https://cdn.example.com",
      legacyUrl: "",
      keyPrefix: "prefix",
      expected:
        "https://cdn.example.com/prefix/test-app-id/production/1/1674170951/bundles/android-abc.js",
    },
    {
      name: "base url with path and trailing slash",
      baseUrl: "https://cdn.example.com/my-bucket/",
      legacyUrl: "",
      keyPrefix: "",
      expected:
        "https://cdn.example.com/my-bucket/test-app-id/production/1/1674170951/bundles/android-abc.js",
    },
    {
      name: "legacy variable drives the url",
      baseUrl: "",
      legacyUrl: "https://legacy.example.com",
      keyPrefix: "",
      expected:
        "https://legacy.example.com/test-app-id/production/1/1674170951/bundles/android-abc.js",
    },
  ];
  for (const tc of cases) {
    clearCdnEnv({
      CDN_BASE_URL: tc.baseUrl,
      S3_CDN_PREFIX: tc.legacyUrl,
      BUCKET_KEY_PREFIX: tc.keyPrefix,
    });
    const got = await new GenericCDN().computeRedirectionUrlForAsset(
      "test-app-id",
      "production",
      "1",
      "1674170951",
      "bundles/android-abc.js",
    );
    assert.equal(got, tc.expected, tc.name);
  }
});

test("generic CDN blob and patch URLs", async () => {
  clearCdnEnv({
    CDN_BASE_URL: "https://cdn.example.com",
    BUCKET_KEY_PREFIX: "prefix",
  });
  const cdn = new GenericCDN();
  assert.equal(
    await cdn.computeRedirectionUrlForBlob(
      "test-app-id",
      "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ",
    ),
    "https://cdn.example.com/prefix/test-app-id/cas/LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ",
  );
  assert.equal(
    await cdn.computeRedirectionUrlForPatch(
      "test-app-id",
      "main",
      "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f",
      "0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
    ),
    "https://cdn.example.com/prefix/test-app-id/bsdiff/main/6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f/0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
  );
});

test("direct CDN modes refuse patch redirect with the sentinel", async () => {
  clearCdnEnv();
  for (const cdn of [new S3DirectCDN(), new GCSDirectCDN(), new AzureBlobDirectCDN()] as CDN[]) {
    await assert.rejects(
      cdn.computeRedirectionUrlForPatch("a", "b", "c", "d"),
      (err: unknown) => errorsIs(err, errPatchRedirectUnsupported),
    );
  }
});

test("resolveCdnBaseUrl prefers the new variable", () => {
  clearCdnEnv({
    CDN_BASE_URL: "https://new.example.com",
    S3_CDN_PREFIX: "https://legacy.example.com",
  });
  assert.equal(resolveCdnBaseUrl(), "https://new.example.com");
  clearCdnEnv({ S3_CDN_PREFIX: "https://legacy.example.com" });
  assert.equal(resolveCdnBaseUrl(), "https://legacy.example.com");
});

test("joinPath golden vectors from Go url.JoinPath", () => {
  const cases: [string[], string][] = [
    [["https://cdn.example.com", "app", "main", "1", "u", "bundles/android.js"], "https://cdn.example.com/app/main/1/u/bundles/android.js"],
    [["https://cdn.example.com/my-bucket/", "app", "main"], "https://cdn.example.com/my-bucket/app/main"],
    [["https://cdn.example.com", "prefix", "app/cas/hash"], "https://cdn.example.com/prefix/app/cas/hash"],
    [["https://cdn.example.com/base?x=1", "a", "b"], "https://cdn.example.com/base/a/b?x=1"],
    [["https://cdn.example.com/base#frag", "a"], "https://cdn.example.com/base/a#frag"],
    [["https://cdn.example.com", "a b", "c+d", "é"], "https://cdn.example.com/a%20b/c+d/%C3%A9"],
    [["https://cdn.example.com", "../escape", "a"], "https://cdn.example.com/escape/a"],
    [["https://cdn.example.com", "a//b", "/c"], "https://cdn.example.com/a/b/c"],
    [["cdn.example.com", "a"], "cdn.example.com/a"],
    [["", "a", "b"], "a/b"],
    [["https://cdn.example.com/", ""], "https://cdn.example.com/"],
    [["https://cdn.example.com/base", "a/"], "https://cdn.example.com/base/a/"],
    [["https://cdn.example.com", "a%2Fb", "c"], "https://cdn.example.com/a%2Fb/c"],
    [["https://cdn.example.com/a%20b", "c"], "https://cdn.example.com/a%20b/c"],
    [["https://user:pass@cdn.example.com:8443/base", "a"], "https://user:pass@cdn.example.com:8443/base/a"],
    [["https://cdn.example.com", ""], "https://cdn.example.com"],
    [["https://cdn.example.com", "."], "https://cdn.example.com"],
    [["https://cdn.example.com", "a", ".."], "https://cdn.example.com"],
    [["https://cdn.example.com", ".."], "https://cdn.example.com"],
    [["https://cdn.example.com", "a;b,c", "d"], "https://cdn.example.com/a;b,c/d"],
    [["https://cdn.example.com", "a?b", "c#d"], "https://cdn.example.com/a%3Fb/c%23d"],
    [["https://cdn.example.com", "a:b@c"], "https://cdn.example.com/a:b@c"],
  ];
  for (const [args, expected] of cases) {
    assert.equal(joinPath(args[0], ...args.slice(1)), expected, JSON.stringify(args));
  }
  assert.throws(() => joinPath("https://cdn.example.com", "%zz"), /invalid URL escape/);
});

test("unsafe bucket key prefix panics like Go", async () => {
  clearCdnEnv({
    CDN_BASE_URL: "https://cdn.example.com",
    BUCKET_KEY_PREFIX: "../escape",
  });
  await assert.rejects(
    new GenericCDN().computeRedirectionUrlForBlob("app", "hash"),
    /bucket key prefix must not contain '..' segments/,
  );
});

test("cloudfront local PEM path without a reader seam stays selected and fails explicitly", async () => {
  for (const mode of ["local", ""]) {
    clearCdnEnv(
      s3CdnEnv({
        CDN_BASE_URL: "https://cdn.example.com",
        CLOUDFRONT_DOMAIN: "https://cloudfront.example.com",
        CLOUDFRONT_KEY_PAIR_ID: "test",
        PRIVATE_CLOUDFRONT_KEY_PATH: "/keys/cloudfront.pem",
        KEYS_STORAGE_TYPE: mode,
      }),
    );
    // No readPemFile wired by setupEnv: selection must not silently
    // fall back to generic or s3-direct.
    assert.ok(getCdn() instanceof CloudfrontCDN, mode);
    assert.equal(resolvedType(), "cloudfront", mode);
    await assert.rejects(
      new CloudfrontCDN().computeRedirectionUrlForBlob("app-1", "hash"),
      /CloudFront configuration is incomplete: PRIVATE_CLOUDFRONT_KEY_PATH is set but the PEM key could not be read/,
    );
  }
});

test("cloudfront EC key is refused fail-closed (recorded divergence from Go)", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  clearCdnEnv({
    CLOUDFRONT_DOMAIN: "cdn.example.com",
    CLOUDFRONT_KEY_PAIR_ID: "KEYPAIR",
    PRIVATE_CLOUDFRONT_KEY_B64: Buffer.from(pem).toString("base64"),
    KEYS_STORAGE_TYPE: "environment",
  });
  await assert.rejects(
    new CloudfrontCDN().computeRedirectionUrlForBlob("app-1", "hash"),
    /error parsing private key: error parsing private key: .*key is not an RSA private key/,
  );
});

test("joinPath matches Go net/url.JoinPath goldens", () => {
  // Expected values produced by the Go original (url.JoinPath).
  const cases: [string, string, string][] = [
    ["https://cdn.example.com/base", "a/b.js", "https://cdn.example.com/base/a/b.js"],
    ["https://cdn.example.com/base/", "a/../b.js", "https://cdn.example.com/base/b.js"],
    ["https://cdn.example.com", "./a.js", "https://cdn.example.com/a.js"],
    ["https://cdn.example.com/base?x=1#frag", "a.js", "https://cdn.example.com/base/a.js?x=1#frag"],
    ["https://cdn.example.com/base", "a%2Fb.js", "https://cdn.example.com/base/a%2Fb.js"],
    ["https://cdn.example.com/base", "a b.js", "https://cdn.example.com/base/a%20b.js"],
    ["https://cdn.example.com/base", "dir/", "https://cdn.example.com/base/dir/"],
    ["https://cdn.example.com", "..", "https://cdn.example.com"],
  ];
  for (const [base, elem, expected] of cases) {
    assert.equal(joinPath(base, elem), expected, `${base} + ${elem}`);
  }
});
