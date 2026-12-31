// Judge tests for internal/providers/gcp/gcp.ts: the signed-URL golden
// was produced by signing the V4 canonical request with the Go storage
// SDK's algorithm (canonical form verified against storage.SignedURL
// output) at a fixed time with a throwaway RSA key.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { FakeClock } from "../../types/clock.ts";
import { generateKeyPairSync } from "node:crypto";
import {
  GcsClient,
  getClient,
  initGcpProvider,
  loadGoogleCreds,
  pathEncodeV4,
  signedUrl,
} from "./gcp.ts";

const env = new Map<string, string>();

// Throwaway test keypair credentials (client_email
// svc@proj.iam.gserviceaccount.com); generated for this golden only.
const testCredsB64 =
  "eyJjbGllbnRfZW1haWwiOiAic3ZjQHByb2ouaWFtLmdzZXJ2aWNlYWNjb3VudC5jb20iLCAicHJpdmF0ZV9rZXkiOiAiLS0tLS1CRUdJTiBQUklWQVRFIEtFWS0tLS0tXG5NSUlFdlFJQkFEQU5CZ2txaGtpRzl3MEJBUUVGQUFTQ0JLY3dnZ1NqQWdFQUFvSUJBUURLWmFlZllLdk5YeUhhXG5Hd2RxbFlzQXhPRjJwNW16RzhRZThITTFtbDF2cmUvOVVneEhhN2hPUEM1KzBSdjFQZmUyektFZ0lVL0NoWUtlXG5GZUljd0R5Y0orQ0hYVHBrZWw3ZkFYaW5NMlhYMDBRR0N5VEg2VllNbm04eEE4bFpkS1VSdkhkRGJlYzg5RWZhXG5kYWlUeTFZbUVqdC9qOG1zMkZBMHpKT2tZNVJPWDQ3Wk44NGRaOXU0aWFBNncvYXplclQ1YUpOMkVuSWtNZVFpXG5sYVd2Q0xiL1BOTFc1dFZTZ2tFNjBsV0gvNSs3VCtDWHk3czZtV1ZwM1RnWitqbCtRM1NkV2Q0T0JZeEwxZzc4XG5kZXBHL2pyOHh1SXFKWWpTUml2QllGUmJnb2pEYW1OWWEzbDVKdjVJRXdmWjdTWndaQnpyaTVsVUtTc1RSK0JaXG4xSUM0Y2x3ZkFnTUJBQUVDZ2dFQUR2Tk5XM2QvbVU4Q3FDTEEvSDJKWkFnbkEyWEQ4N2dFVjZpNVNlZGFLWXEyXG5wSWF3QTRLUWZhN3lYRW5ELyt5UTVMN2UxQW5CNDRPTEwzUThYSlZTcE5KSlFwWi9YcmF2VlZlOWV0UlFISTR0XG5neWpGa2NMSnFXcjJtYTlHNjBXemY4amxJbVQyNU1qQ21mK0E4VkhlempjZ2ovNm1EZzk0ZFQzN1ZmUkpHelRRXG5EZVJibEFwUjd0R1VBYmN3OFlrem5jcVBVbmZubTFSRXJFVjkraE5zdnNDVGdFWDBPYm5GVFZyendmS1VNNDArXG5LME82VURHZzBIbUNNZlp6MnAwMXNQSFNMK09XT2UxanZVblpZSmlSNjJ1Yit2ZFh6SXl4ZjMvSjZkNzM5MFEyXG5vMFRtTzQxN1RxRzd2Z1U1cDBESXViNXJBMVprWEE3MWRhSlB4RDVPT1FLQmdRRDRXTGttcGtuM2tSNDFFVUUrXG5wUXIrdE90S1BzemVHRml3WG9EUmRZUnBuZVd1TCs4djVuOXFySlBsS05TZUY5ZjFibEpoK0g5TGVHRHIvbEQ5XG5BQkJ3eTRXWG4xUzQzcnprSFhOQXJ0YlZVTWJVUUZMQzUxNEt2YWFmN054bU5KaFMrZnljb3dyTGFzMUIrdzFTXG5HN2w4YVZnNmY3dXhxb3Q1NkU1eFVwY2Y3UUtCZ1FEUW9teEhoRmV4T0x6ZGxSMUIwOVg2SFhRVUh3bzl1eWhkXG5yQ3VPRXRiT25SUmtwWjhMQmtSYll6ell0bWVuWE5rVHNnVVZrdWgvZUhtcnNYREV0bWk1L1J5M1RCQ3h0cC9FXG4wNXdXKzZDRmoxei93M2VRa05MREk3UWhZdXBjWmVGMUlzRVJLbEFWUHFBZ3UvbGpkTDRXcTgrWWU5UllWWk54XG5RTG5jNjJEeXV3S0JnQTZjcWNnc1lJM0FiQmFUUFZPQ1FuTmFFYjM4ay9FOVhYcURGUEUrQ054dC9lV1J6SEQxXG5EdW9uM1V2T2F6UWlFd0xOeXVzWXcrU2M0SmNDRDZIVEx5UnoxUmhtdDRWcEZaUVdaNEdXeCswbEk0MjVleVVjXG5sOXZwN0xQY0s5dVhuSjdGTnFmQXNCSG41c3ZMQ2EyYkUvN044L0w5TVAzekd1SEJXVnd4ajlMQkFvR0JBSWVJXG5YQ3NCY0M0eW00NmVwY2p6b2xlKzluOXp3cVZqaGMrRVh5OEdVZ0VhemZxc0ZPdUdnTFdWZkJ1VU16WG4vU1RzXG5TcDAvT0VaR3IxTzRDM2ZldjUzRExmcHRNWk1nL2gxUkVsOWp5MTI0U2tQa2FUSEN3d2Y5azdEMG55YXpFSW1WXG5zREpFZUkyMGh6VjhwMy9TZ1FJZFR0alI2Sm9Selp5TzNhOEVRWkN0QW9HQUpseCtZMnZOOGpiNzJLMEJITWJHXG5HdEpObzMyN0dCbFFTanc5bTZMM2hQRW9tQU9zUHlFVXRpeEVJWVRxVVUzM1dialc4dFgzc25FeHBNcXQ0b1B0XG5qRWFqenYvbkRWMjhQaFNqdHpZY01HLy8rRVpURmUraTNST2RvU2xDZm4wRVlSRkhQWUxwNHZ3UjBKSld0TmltXG5MdUlWcjZqUzFmK3dHemRUODFDZDg5ST1cbi0tLS0tRU5EIFBSSVZBVEUgS0VZLS0tLS1cbiJ9";

function setup(values: Record<string, string>): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  // 2026-01-02T03:04:05Z
  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
  });
}

test("signedUrl V4 golden matches the Go SDK signature", async () => {
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: testCredsB64 });
  const url = await signedUrl(
    "my-bucket",
    "app/branch/my file.png",
    "PUT",
    "application/octet-stream",
    15n * 60n * 1_000_000_000n,
  );
  assert.equal(
    url,
    "https://storage.googleapis.com/my-bucket/app/branch/my%20file.png" +
      "?X-Goog-Algorithm=GOOG4-RSA-SHA256" +
      "&X-Goog-Credential=svc%40proj.iam.gserviceaccount.com%2F20260102%2Fauto%2Fstorage%2Fgoog4_request" +
      "&X-Goog-Date=20260102T030405Z&X-Goog-Expires=900" +
      "&X-Goog-Signature=835de31091ea0a091f090ce333e155aa2960f67837b76b4cd5e2b0fdd76bc804e34842be400b025f488013a084aa43b58df37c4957af0b63cc92a7b3451df5a8d5db20fe833fe1e6fb0a87bee2aa99b96a45e23c6e0c4ea9f558ebd25f006adfcfcee5e7c46291302b377d2d64b1e0ba719b1a7f0d3a1146616fc0a0ea16f1cbc33318b36432d6e23270131b98bd940792214de02c3e86f71cd7fe6987e48b52371bc563ef4fd4c95411d0095421d77f3279c97a65127767fb5ee3bd7f1566c14ab54a88179fba395bb5678d9ac2b818b8883bfae3999067e97565b0c697df52aa1d59eda3d9aa4778babc11dbe104adb992dd78ce05b1f10f9c0a48746a99c4" +
      "&X-Goog-SignedHeaders=content-type%3Bhost",
  );
});

test("signedUrl without content type signs host only", async () => {
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: testCredsB64 });
  const url = await signedUrl(
    "my-bucket",
    "a/b.png",
    "GET",
    "",
    15n * 60n * 1_000_000_000n,
  );
  assert.ok(url.includes("X-Goog-SignedHeaders=host"), url);
  assert.ok(!url.includes("content-type"), url);
});

test("loadGoogleCreds failures", () => {
  setup({});
  assert.throws(() => loadGoogleCreds(), /GOOGLE_APPLICATION_CREDENTIALS_B64 not set/);
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: "!!!not-base64!!!" });
  assert.throws(
    () => loadGoogleCreds(),
    /failed to decode GOOGLE_APPLICATION_CREDENTIALS_B64/,
  );
  setup({
    GOOGLE_APPLICATION_CREDENTIALS_B64: btoa(
      JSON.stringify({ client_email: "a@b" }),
    ),
  });
  assert.throws(
    () => loadGoogleCreds(),
    /credentials missing client_email or private_key/,
  );
});

test("signedUrl pathEncodeV4 escapes sub-delims per segment", async () => {
  assert.equal(pathEncodeV4("a+b.png"), "a%2Bb.png");
  assert.equal(pathEncodeV4("a b/c!d'e(f)g*h,i;j=k@l"), "a%20b/c%21d%27e%28f%29g%2Ah%2Ci%3Bj%3Dk%40l");
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: testCredsB64 });
  const url = await signedUrl(
    "my-bucket",
    "dir/a+b.png",
    "get",
    "",
    15n * 60n * 1_000_000_000n,
  );
  assert.ok(url.includes("/my-bucket/dir/a%2Bb.png?"), url);
});

test("signedUrl rejects unsupported methods and expiry past 7 days", async () => {
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: testCredsB64 });
  await assert.rejects(
    signedUrl("b", "k", "PATCH", "", 60n * 1_000_000_000n),
    /not supported for signed URLs/,
  );
  await assert.rejects(
    signedUrl("b", "k", "GET", "", 7n * 24n * 60n * 60n * 1_000_000_000n + 1n),
    /no more than 7 days/,
  );
  const week = await signedUrl(
    "b",
    "k",
    "GET",
    "",
    7n * 24n * 60n * 60n * 1_000_000_000n,
  );
  assert.ok(week.includes("X-Goog-Expires=604800"), week);
});

test("signedUrl collapses content-type whitespace before signing", async () => {
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: testCredsB64 });
  const messy = await signedUrl(
    "b",
    "k",
    "PUT",
    "  text/plain;   charset=utf-8 ",
    60n * 1_000_000_000n,
  );
  const clean = await signedUrl(
    "b",
    "k",
    "PUT",
    "text/plain; charset=utf-8",
    60n * 1_000_000_000n,
  );
  assert.equal(messy, clean);
  const blank = await signedUrl("b", "k", "PUT", "   ", 60n * 1_000_000_000n);
  assert.ok(blank.includes("X-Goog-SignedHeaders=host"), blank);
});

test("signedUrl accepts a PKCS#1 RSA PRIVATE KEY block", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  assert.ok(pem.includes("BEGIN RSA PRIVATE KEY"));
  setup({
    GOOGLE_APPLICATION_CREDENTIALS_B64: btoa(
      JSON.stringify({
        type: "service_account",
        client_email: "svc@proj.iam.gserviceaccount.com",
        private_key: pem,
        private_key_id: "key-1",
        token_uri: "https://oauth2.example.com/token",
      }),
    ),
  });
  const creds = loadGoogleCreds();
  assert.equal(creds.privateKeyId, "key-1");
  assert.equal(creds.tokenUri, "https://oauth2.example.com/token");
  const url = await signedUrl("b", "k", "GET", "", 60n * 1_000_000_000n);
  assert.ok(url.includes("X-Goog-Signature="), url);
});

test("getClient returns the real data-plane client, key stays private", () => {
  setup({ GOOGLE_APPLICATION_CREDENTIALS_B64: testCredsB64 });
  const direct = getClient();
  assert.equal(direct.hasCredentials, true);
  assert.equal(typeof direct.attrs, "function");
  assert.equal(typeof direct.newWriter, "function");

  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
    newClient: (credentialsJson) => new GcsClient(credentialsJson),
  });
  const client = getClient();
  assert.equal(client.hasCredentials, true);
  const exposed = client as unknown as Record<string, unknown>;
  assert.equal(exposed["credentialsJson"], undefined);
  assert.ok(!JSON.stringify(client).includes("PRIVATE KEY"));
});
