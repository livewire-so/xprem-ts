// Port of internal/providers/azure/azure_test.go, plus a golden SAS
// signature produced by the Azure Go SDK (sas.BlobSignatureValues.
// SignWithSharedKey) at fixed start/expiry times.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { FakeClock } from "../../types/clock.ts";
import {
  BlobPermissions,
  getClient,
  initAzureProvider,
  resolveServiceUrl,
  SharedKeyCredential,
  signBlobSas,
} from "./azure.ts";

const env = new Map<string, string>();

function setup(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  // 2026-01-02T03:09:05Z: start = now-5m = 03:04:05, expiry +15m = 03:24:05.
  initAzureProvider({
    clock: new FakeClock({ wallNs: 1767323345n * 1_000_000_000n }),
  });
}

// Azurite well-known development credentials: signing is pure HMAC, so SAS
// generation is fully testable offline.
const azuriteAccountName = "devstoreaccount1";
const azuriteAccountKey =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

function setAzuriteEnv(): void {
  setup({
    AZURE_STORAGE_ACCOUNT_NAME: azuriteAccountName,
    AZURE_STORAGE_ACCOUNT_KEY: azuriteAccountKey,
    AZURE_BLOB_ENDPOINT: "http://127.0.0.1:10000/devstoreaccount1",
  });
}

function sasProtocol(signedUrl: string): string {
  return new URL(signedUrl).searchParams.get("spr") ?? "";
}

test("signBlobSas upload URL shape", () => {
  setAzuriteEnv();
  const signedUrl = signBlobSas(
    "updates",
    "app/branch/1/1674170951/bundles/android.js",
    new BlobPermissions({ create: true, write: true }),
    15n * 60n * 1_000_000_000n,
  );
  const wantPrefix =
    "http://127.0.0.1:10000/devstoreaccount1/updates/app/branch/1/1674170951/bundles/android.js?";
  assert.ok(signedUrl.startsWith(wantPrefix), signedUrl);
  for (const param of ["sig=", "se=", "st=", "sp=cw"]) {
    assert.ok(signedUrl.includes(param), signedUrl);
  }
  assert.equal(sasProtocol(signedUrl), "https,http");
});

test("signBlobSas default endpoint is HTTPS", () => {
  setup({
    AZURE_STORAGE_ACCOUNT_NAME: azuriteAccountName,
    AZURE_STORAGE_ACCOUNT_KEY: azuriteAccountKey,
  });
  const signedUrl = signBlobSas(
    "updates",
    "app/branch/1/1/assets/a.png",
    new BlobPermissions({ read: true }),
    15n * 60n * 1_000_000_000n,
  );
  const wantPrefix =
    "https://devstoreaccount1.blob.core.windows.net/updates/app/branch/1/1/assets/a.png?";
  assert.ok(signedUrl.startsWith(wantPrefix), signedUrl);
  assert.ok(signedUrl.includes("sp=r"), signedUrl);
  // HTTPS-only SAS on the public endpoint, both protocols only for local
  // emulators. Exact match: a missing spr would default to both protocols
  // server side.
  assert.equal(sasProtocol(signedUrl), "https");
});

test("signBlobSas escapes path segments", () => {
  setAzuriteEnv();
  const signedUrl = signBlobSas(
    "updates",
    "app/branch/1/1/assets/my file.png",
    new BlobPermissions({ read: true }),
    15n * 60n * 1_000_000_000n,
  );
  assert.ok(signedUrl.includes("/assets/my%20file.png?"), signedUrl);
});

test("signBlobSas requires credentials", () => {
  setup({});
  assert.throws(() =>
    signBlobSas(
      "updates",
      "a/b",
      new BlobPermissions({ read: true }),
      60n * 1_000_000_000n,
    ),
  );
});

test("signBlobSas golden signature matches the Azure SDK", () => {
  setup({
    AZURE_STORAGE_ACCOUNT_NAME: azuriteAccountName,
    AZURE_STORAGE_ACCOUNT_KEY: azuriteAccountKey,
  });
  const signedUrl = signBlobSas(
    "updates",
    "app/branch/1/1/assets/my file.png",
    new BlobPermissions({ create: true, write: true }),
    15n * 60n * 1_000_000_000n,
  );
  // Go SDK output for start 2026-01-02T03:04:05Z, expiry 03:24:05Z,
  // protocol https, container updates, blob "app/branch/1/1/assets/my
  // file.png", permissions cw.
  assert.equal(
    signedUrl,
    "https://devstoreaccount1.blob.core.windows.net/updates/app/branch/1/1/assets/my%20file.png" +
      "?se=2026-01-02T03%3A24%3A05Z&sig=hmLerP2gJf6sNca6HI8XcoKu%2FB%2B1m8w9yCAQh3okajc%3D" +
      "&sp=cw&spr=https&sr=b&st=2026-01-02T03%3A04%3A05Z&sv=2026-06-06",
  );
});

test("blob permissions string order matches the SDK", () => {
  assert.equal(new BlobPermissions({ read: true }).toString(), "r");
  assert.equal(
    new BlobPermissions({ create: true, write: true }).toString(),
    "cw",
  );
  assert.equal(
    new BlobPermissions({
      read: true,
      add: true,
      create: true,
      write: true,
      delete: true,
      deletePreviousVersion: true,
      list: true,
      tag: true,
      move: true,
      execute: true,
      ownership: true,
      permissions: true,
      setImmutabilityPolicy: true,
    }).toString(),
    "racwdxltmeopi",
  );
});

test("resolveServiceUrl trims endpoint slash and derives default", () => {
  setup({ AZURE_BLOB_ENDPOINT: "https://example.com/" });
  assert.equal(resolveServiceUrl(), "https://example.com");
  setup({ AZURE_STORAGE_ACCOUNT_NAME: "acct" });
  assert.equal(resolveServiceUrl(), "https://acct.blob.core.windows.net");
  setup({});
  assert.equal(resolveServiceUrl(), "");
});

test("signBlobSas rejects empty permissions and signs container SAS", () => {
  setAzuriteEnv();
  assert.throws(
    () =>
      signBlobSas(
        "updates",
        "a/b",
        new BlobPermissions(),
        60n * 1_000_000_000n,
      ),
    /permissions must not be empty/,
  );
  const containerSas = signBlobSas(
    "updates",
    "",
    new BlobPermissions({ read: true, list: true }),
    15n * 60n * 1_000_000_000n,
  );
  assert.equal(new URL(containerSas).searchParams.get("sr"), "c");
  assert.ok(
    containerSas.startsWith(
      "http://127.0.0.1:10000/devstoreaccount1/updates/?",
    ),
    containerSas,
  );
});

test("account key is encapsulated and base64 errors use the SDK wording", () => {
  const cred = new SharedKeyCredential(azuriteAccountName, azuriteAccountKey);
  const exposed = cred as unknown as Record<string, unknown>;
  assert.equal(exposed["accountKey"], undefined);
  assert.ok(!JSON.stringify(cred).includes(azuriteAccountKey));
  assert.throws(
    () => new SharedKeyCredential("acct", "!!!not-base64!!!"),
    /failed to decode account key/,
  );
  setup({
    AZURE_STORAGE_ACCOUNT_NAME: "acct",
    AZURE_STORAGE_ACCOUNT_KEY: "!!!not-base64!!!",
  });
  assert.throws(
    () =>
      signBlobSas(
        "updates",
        "a/b",
        new BlobPermissions({ read: true }),
        60n * 1_000_000_000n,
      ),
    /failed to decode account key/,
  );
});

test("getClient rejects a malformed service URL and defaults to the real client", () => {
  setup({
    AZURE_STORAGE_ACCOUNT_NAME: azuriteAccountName,
    AZURE_STORAGE_ACCOUNT_KEY: azuriteAccountKey,
    AZURE_BLOB_ENDPOINT: "not a url",
  });
  assert.throws(() => getClient(), /failed to parse service URL/);

  setup({
    AZURE_STORAGE_ACCOUNT_NAME: azuriteAccountName,
    AZURE_STORAGE_ACCOUNT_KEY: azuriteAccountKey,
    AZURE_BLOB_ENDPOINT: "ftp://example.com",
  });
  assert.throws(() => getClient(), /invalid service URL/);

  setAzuriteEnv();
  const direct = getClient();
  assert.equal(direct.serviceUrl, "http://127.0.0.1:10000/devstoreaccount1");
  assert.equal(typeof direct.uploadStream, "function");

  initAzureProvider({
    clock: new FakeClock({ wallNs: 1767323345n * 1_000_000_000n }),
    newClient: (serviceUrl, credential) =>
      ({ serviceUrl, credential }) as never,
  });
  assert.equal(
    getClient().serviceUrl,
    "http://127.0.0.1:10000/devstoreaccount1",
  );
});
