// Fake-fetch data-plane tests for the SharedKey blob client. The
// Authorization signature is recomputed independently in the test
// from the documented string-to-sign (node:crypto HMAC), so a wrong
// canonicalization turns the test red.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { FakeClock } from "../../types/clock.ts";
import {
  azureHasCode,
  getClient,
  initAzureProvider,
  type AzureBlobClient,
} from "./azure.ts";

const ctx = new AbortController().signal;
const account = "devstoreaccount1";
const accountKey =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const wallNs = 1767323345n * 1_000_000_000n; // 2026-01-02T03:09:05Z

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | Uint8Array | undefined;
}

function makeClient(
  handler: (rec: Recorded, n: number) => Response | Promise<Response>,
): { client: AzureBlobClient; calls: Recorded[] } {
  const env = new Map([
    ["AZURE_STORAGE_ACCOUNT_NAME", account],
    ["AZURE_STORAGE_ACCOUNT_KEY", accountKey],
    ["AZURE_BLOB_ENDPOINT", "http://127.0.0.1:10000/devstoreaccount1"],
  ]);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  const calls: Recorded[] = [];
  initAzureProvider({
    clock: new FakeClock({ wallNs }),
    sleep: async () => {},
    random: () => 0,
    fetch: async (input, init) => {
      const rec: Recorded = {
        url: input,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        body: init?.body,
      };
      calls.push(rec);
      return handler(rec, calls.length);
    },
  });
  return { client: getClient(), calls };
}

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("SharedKey signing: canonical headers/resource recomputed", async () => {
  const { client, calls } = makeClient(
    () => new Response(null, { status: 200, headers: { "x-ms-copy-status": "success" } }),
  );
  const props = await client.getProperties(ctx, "updates", "a/b.txt");
  assert.equal(props.copyStatus, "success");
  const rec = calls[0];
  assert.equal(rec.method, "HEAD");
  const canonicalHeaders =
    `x-ms-date:${rec.headers["x-ms-date"]}\nx-ms-version:${rec.headers["x-ms-version"]}`;
  const resource = `/${account}/devstoreaccount1/updates/a/b.txt`;
  const stringToSign = [
    "HEAD", "", "", "", "", "", "", "", "", "", "", "",
    canonicalHeaders, resource,
  ].join("\n");
  const expected =
    `SharedKey ${account}:` +
    createHmac("sha256", Buffer.from(accountKey, "base64"))
      .update(stringToSign, "utf8")
      .digest("base64");
  assert.equal(rec.headers["Authorization"], expected);
});

test("download 404 maps BlobNotFound code; body + lastModified", async () => {
  const missing = makeClient(
    () =>
      new Response("<Error><Code>BlobNotFound</Code></Error>", {
        status: 404,
        headers: { "x-ms-error-code": "BlobNotFound" },
      }),
  );
  await assert.rejects(
    missing.client.downloadStream(ctx, "updates", "nope"),
    (err: unknown) => azureHasCode(err, "BlobNotFound"),
  );
  const found = makeClient(
    () =>
      new Response("hello", {
        status: 200,
        headers: { "Last-Modified": "Fri, 02 Jan 2026 03:09:05 GMT" },
      }),
  );
  const resp = await found.client.downloadStream(ctx, "updates", "k");
  assert.equal(await new Response(resp.body).text(), "hello");
  assert.equal(resp.lastModifiedNs, wallNs);
});

test("upload small = single Put Blob; empty too; large = blocks + commit", async () => {
  const { client, calls } = makeClient(
    () => new Response(null, { status: 201 }),
  );
  await client.uploadStream(ctx, "updates", "small", streamOf([new TextEncoder().encode("abc")]));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["x-ms-blob-type"], "BlockBlob");
  assert.ok(!calls[0].url.includes("comp="));

  await client.uploadStream(ctx, "updates", "empty", streamOf([]));
  assert.equal(calls.length, 2);
  assert.equal((calls[1].body as Uint8Array).length, 0);

  const big = new Uint8Array(8 * 1024 * 1024 + 5);
  await client.uploadStream(ctx, "updates", "big", streamOf([big]));
  const uploadCalls = calls.slice(2);
  assert.equal(uploadCalls.length, 3, "two blocks + block list commit");
  assert.ok(uploadCalls[0].url.includes("comp=block&blockid="));
  assert.ok(uploadCalls[1].url.includes("comp=block&blockid="));
  assert.ok(uploadCalls[2].url.includes("comp=blocklist"));
  assert.ok(String(uploadCalls[2].body).includes("<BlockList>"));
});

test("upload failure leaves no commit call", async () => {
  const { client, calls } = makeClient((rec) =>
    rec.url.includes("comp=block&")
      ? new Response("<Error><Code>InternalError</Code></Error>", { status: 500 })
      : new Response(null, { status: 201 }),
  );
  const big = new Uint8Array(8 * 1024 * 1024 + 5);
  await assert.rejects(
    client.uploadStream(ctx, "updates", "big", streamOf([big])),
    /InternalError/,
  );
  assert.ok(!calls.some((c) => c.url.includes("comp=blocklist")));
});

test("list flat/hierarchy XML + marker; copy start status", async () => {
  const { client } = makeClient((rec) => {
    if (rec.method === "PUT") {
      return new Response(null, {
        status: 202,
        headers: { "x-ms-copy-status": "pending" },
      });
    }
    return new Response(
      `<?xml version="1.0"?><EnumerationResults><Blobs>` +
        `<Blob><Name>p/a&amp;b</Name></Blob>` +
        `<BlobPrefix><Name>p/dir/</Name></BlobPrefix>` +
        `</Blobs><NextMarker>mark1</NextMarker></EnumerationResults>`,
      { status: 200 },
    );
  });
  const page = await client.listBlobsFlat(ctx, "updates", "p/", null);
  assert.deepEqual(page.names, ["p/a&b", "p/dir/"]);
  assert.equal(page.nextMarker, "mark1");
  const copy = await client.startCopyFromUrl(ctx, "updates", "dst", "https://src/x?sig=y");
  assert.equal(copy.copyStatus, "pending");
});

test("retry 503 then success; 403 single attempt", async () => {
  let attempts = 0;
  const flaky = makeClient(() => {
    attempts++;
    return attempts === 1
      ? new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 })
      : new Response(null, { status: 200 });
  });
  await flaky.client.getProperties(ctx, "updates", "k");
  assert.equal(attempts, 2);

  let denied = 0;
  const forbidden = makeClient(() => {
    denied++;
    return new Response("<Error><Code>AuthenticationFailed</Code></Error>", {
      status: 403,
    });
  });
  await assert.rejects(
    forbidden.client.getProperties(ctx, "updates", "k"),
    (err: unknown) => azureHasCode(err, "AuthenticationFailed"),
  );
  assert.equal(denied, 1);
});
