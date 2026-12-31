import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { S3Store, type Dependencies, type S3Client } from "../src/internal/objectstore/s3.ts";

const ctx = { signal: new AbortController().signal };
const failure = new Error("unavailable");
class NotFound extends Error {}
class NoSuchKey extends Error {}

function fixture(bucket = "assets") {
  const calls: unknown[][] = [];
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(0, 128, 255));
      controller.close();
    },
  });
  const lastModified = { seconds: 1735689600n, nanos: 123456789 };
  const pages: Awaited<ReturnType<ReturnType<S3Client["newListObjectsV2Paginator"]>["nextPage"]>>[] = [];
  const client: S3Client = {
    async headObject(ctx, input) { calls.push(["head", ctx, input]); },
    async getObject(ctx, input) { calls.push(["get", ctx, input]); return { body, lastModified }; },
    async putObject(ctx, input) { calls.push(["put", ctx, input]); },
    async deleteObject(ctx, input) { calls.push(["delete", ctx, input]); },
    async deleteObjects(ctx, input) { calls.push(["deleteObjects", ctx, input]); return {}; },
    async copyObject(ctx, input) { calls.push(["copy", ctx, input]); },
    newListObjectsV2Paginator(input) {
      calls.push(["paginator", input]);
      let index = 0;
      return {
        hasMorePages() { return index < pages.length; },
        async nextPage(ctx) {
          calls.push(["nextPage", ctx, index]);
          return pages[index++];
        },
      };
    },
  };
  const dependencies: Dependencies = {
    getS3Client() { calls.push(["client"]); return client; },
    notFound: NotFound,
    noSuchKey: NoSuchKey,
    requirePrefix(prefix) {
      calls.push(["requirePrefix", prefix]);
      if (prefix === "" || prefix === "/") {
        throw new Error("refusing to delete every object of the store");
      }
    },
    async resolveSigning(ctx, client, bucket) {
      calls.push(["resolveSigning", ctx, client, bucket]);
      return {
        endpoint: new URL("https://objects.example.test:8443/data/assets"),
        region: "us-west-2",
        credentials: {
          accessKeyId: "AKIDEXAMPLE",
          secretAccessKey: "fake-secret-key",
          sessionToken: "temp+/= token",
        },
      };
    },
    clock: { now: () => new Date("2025-01-02T03:04:05.987Z") },
  };
  return { store: new S3Store(bucket, dependencies), client, dependencies, calls, pages, body, lastModified };
}

test("empty bucket fails before client acquisition and provider errors pass through", async () => {
  const f = fixture("");
  await assert.rejects(f.store.exists(ctx, "key"), { message: "s3 store: bucket name not set" });
  await assert.rejects(f.store.presignPut(ctx, "key"), { message: "s3 store: bucket name not set" });
  assert.deepEqual(f.calls, []);
  const g = fixture();
  g.dependencies.getS3Client = () => { throw failure; };
  await assert.rejects(g.store.exists(ctx, "key"), (err) => err === failure);
  await assert.rejects(g.store.presignPut(ctx, "key"), (err) => err === failure);
});

test("exists distinguishes typed NotFound and NoSuchKey from other failures", async () => {
  const f = fixture();
  assert.equal(await f.store.exists(ctx, "a+b"), true);
  assert.deepEqual(f.calls, [["client"], ["head", ctx, { bucket: "assets", key: "a+b" }]]);
  for (const err of [new NotFound("404"), new NoSuchKey("missing"), Object.assign(new Error("joined"), {
    causes: [failure, new Error("nested", { cause: new NotFound("404") })],
  })]) {
    f.client.headObject = async () => { throw err; };
    assert.equal(await f.store.exists(ctx, "missing"), false);
  }
  const unrelated = new Error("missing");
  f.client.headObject = async () => { throw unrelated; };
  await assert.rejects(f.store.exists(ctx, "missing"), { message: "HeadObject error: missing", cause: unrelated });
});

test("get returns the stream and exact timestamp, and only NoSuchKey becomes null", async () => {
  const f = fixture();
  const file = await f.store.get(ctx, "a");
  assert.ok(file);
  assert.equal(file.reader, f.body);
  assert.deepEqual(file.createdAt, { seconds: 1735689600n, nanos: 123456789 });
  assert.notEqual(file.createdAt, f.lastModified);
  assert.deepEqual(f.calls, [["client"], ["get", ctx, { bucket: "assets", key: "a" }]]);
  assert.deepEqual(new Uint8Array(await new Response(file.reader).arrayBuffer()), Uint8Array.of(0, 128, 255));

  const missing = new NoSuchKey("not found");
  f.client.getObject = async () => { throw new Error("nested", { cause: missing }); };
  assert.equal(await f.store.get(ctx, "a"), null);

  const notFound = new NotFound("404");
  f.client.getObject = async () => { throw notFound; };
  await assert.rejects(f.store.get(ctx, "a"), { message: "GetObject error: 404", cause: notFound });
});

test("nil pointer fields in successful S3 responses fail at the Go dereferences", async () => {
  const f = fixture();
  f.client.getObject = async () => ({ body: f.body, lastModified: null });
  f.pages.push({ contents: [{ key: null }], commonPrefixes: [{ prefix: null }] });
  for (const operation of ["get", "list", "listPrefixes"] as const) {
    await assert.rejects(f.store[operation](ctx, "p/"), {
      message: "runtime error: invalid memory address or nil pointer dereference",
    });
  }
});

test("put and delete send the original key and put forwards the body stream", async () => {
  const f = fixture();
  await f.store.put(ctx, "a+b", f.body);
  await f.store.delete(ctx, "a+b");
  assert.deepEqual(f.calls, [
    ["client"], ["put", ctx, { bucket: "assets", key: "a+b", body: f.body }],
    ["client"], ["delete", ctx, { bucket: "assets", key: "a+b" }],
  ]);
  assert.equal((f.calls[1][2] as { body: typeof f.body }).body, f.body);
  f.client.putObject = async () => { throw failure; };
  f.client.deleteObject = async () => { throw failure; };
  await assert.rejects(f.store.put(ctx, "a+b", f.body), { message: "PutObject error: unavailable", cause: failure });
  await assert.rejects(f.store.delete(ctx, "a+b"), { message: "DeleteObject error: unavailable", cause: failure });
});

test("copy escapes each source segment with Go QueryEscape", async () => {
  const f = fixture();
  const from = "/a+b c//ü😀/!~*'()%#?/";
  await f.store.copy(ctx, from, "raw+destination");
  assert.deepEqual(f.calls, [
    ["client"],
    ["copy", ctx, {
      bucket: "assets",
      copySource: "assets//a%2Bb+c//%C3%BC%F0%9F%98%80/%21~%2A%27%28%29%25%23%3F/",
      key: "raw+destination",
    }],
  ]);
  f.client.copyObject = async () => { throw failure; };
  await assert.rejects(f.store.copy(ctx, "a+b", "dest"), { message: "copy a+b -> dest: unavailable", cause: failure });
});

test("deletePrefix validates both forbidden prefixes before acquiring a client", async () => {
  const f = fixture("");
  for (const prefix of ["", "/"]) {
    await assert.rejects(f.store.deletePrefix(ctx, prefix), { message: "refusing to delete every object of the store" });
  }
  assert.deepEqual(f.calls, [["requirePrefix", ""], ["requirePrefix", "/"]]);
});

test("deletePrefix lists then deletes in quiet batches of up to 1000 and aggregates refusals", async () => {
  const f = fixture();
  const keys = Array.from({ length: 2001 }, (_, i) => ({ key: `p/${i}` }));
  f.pages.push({ contents: keys.slice(0, 1111) }, { contents: keys.slice(1111) });
  const batches: Parameters<S3Client["deleteObjects"]>[1][] = [];
  f.client.deleteObjects = async (signal, input) => {
    assert.equal(signal, ctx);
    batches.push(input);
    if (batches.length === 1) return { errors: [{ key: "p/999", code: "Denied", message: "locked" }] };
    if (batches.length === 3) return { errors: [{ key: "p/2000", code: "Denied", message: "locked" }] };
    return { errors: null };
  };
  await assert.rejects(f.store.deletePrefix(ctx, "p/"), {
    message: "DeleteObjects error: 2 of 2001 objects not deleted, first p/999: Denied: locked",
  });
  assert.deepEqual(f.calls, [
    ["requirePrefix", "p/"], ["client"], ["client"], ["paginator", { bucket: "assets", prefix: "p/" }],
    ["nextPage", ctx, 0], ["nextPage", ctx, 1],
  ]);
  assert.deepEqual(batches, [
    { bucket: "assets", delete: { objects: keys.slice(0, 1000), quiet: true } },
    { bucket: "assets", delete: { objects: keys.slice(1000, 2000), quiet: true } },
    { bucket: "assets", delete: { objects: keys.slice(2000), quiet: true } },
  ]);
});

test("deletePrefix skips empty lists and stops batching at a request error", async () => {
  const f = fixture();
  f.pages.push({ contents: [] });
  await f.store.deletePrefix(ctx, "p/");
  assert.equal(f.calls.some(([step]) => step === "deleteObjects"), false);
  f.pages.push({ contents: Array.from({ length: 2001 }, (_, i) => ({ key: `p/${i}` })) });
  let count = 0;
  f.client.deleteObjects = async () => {
    count += 1;
    if (count === 2) throw failure;
    return { errors: [{ key: null, code: null, message: null }] };
  };
  await assert.rejects(f.store.deletePrefix(ctx, "p/"), { message: "DeleteObjects error: unavailable", cause: failure });
  assert.equal(count, 2);
  f.pages.length = 1;
  f.pages[0] = { contents: [{ key: "p/1" }] };
  f.client.deleteObjects = async () => ({ errors: [{}] });
  await assert.rejects(f.store.deletePrefix(ctx, "p/"), {
    message: "DeleteObjects error: 1 of 1 objects not deleted, first : : ",
  });
});

test("list accumulates all pages in order and preserves nil for an empty listing", async () => {
  const f = fixture();
  f.pages.push({ contents: [{ key: "p/z" }] }, {}, { contents: [{ key: "p/a" }, { key: "p/z" }] });
  assert.deepEqual(await f.store.list(ctx, "p/"), ["p/z", "p/a", "p/z"]);
  assert.deepEqual(f.calls, [
    ["client"], ["paginator", { bucket: "assets", prefix: "p/" }],
    ["nextPage", ctx, 0], ["nextPage", ctx, 1], ["nextPage", ctx, 2],
  ]);
  f.pages.splice(0, f.pages.length, { contents: [] });
  assert.equal(await f.store.list(ctx, "p/"), null);
});

test("listPrefixes passes the delimiter and trims the prefix and one suffix across pages", async () => {
  const f = fixture();
  f.pages.push(
    { commonPrefixes: [{ prefix: "p/z//" }, { prefix: "other/" }] },
    { commonPrefixes: [{ prefix: "p/" }, { prefix: "p/é" }], contents: [{ key: "p/ignored" }] },
  );
  assert.deepEqual(await f.store.listPrefixes(ctx, "p/"), ["z/", "other", "", "é"]);
  assert.deepEqual(f.calls, [
    ["client"], ["paginator", { bucket: "assets", prefix: "p/", delimiter: "/" }],
    ["nextPage", ctx, 0], ["nextPage", ctx, 1],
  ]);
  f.pages.length = 0;
  assert.equal(await f.store.listPrefixes(ctx, "p/"), null);
});

test("listing errors discard earlier pages and prevent prefix deletion", async () => {
  const f = fixture();
  f.client.newListObjectsV2Paginator = () => {
    let first = true;
    return {
      hasMorePages: () => true,
      async nextPage() {
        if (!first) throw failure;
        first = false;
        return { contents: [{ key: "p/1" }], commonPrefixes: [{ prefix: "p/1/" }] };
      },
    };
  };
  for (const operation of ["list", "listPrefixes", "deletePrefix"] as const) {
    await assert.rejects(f.store[operation](ctx, "p/"), { message: "ListObjectsV2 error: unavailable", cause: failure });
  }
  assert.equal(f.calls.some(([step]) => step === "deleteObjects"), false);
});

test("presignPut matches the SigV4 canonical request, key chain, and final query", async (t) => {
  const f = fixture();
  const path = "/data/assets/a//b%20%2B/%C3%A9%21%25";
  const scope = "20250102/us-west-2/s3/aws4_request";
  const query = [
    "X-Amz-Algorithm=AWS4-HMAC-SHA256",
    "X-Amz-Credential=AKIDEXAMPLE%2F20250102%2Fus-west-2%2Fs3%2Faws4_request",
    "X-Amz-Date=20250102T030405Z",
    "X-Amz-Expires=900",
    "X-Amz-Security-Token=temp%2B%2F%3D%20token",
    "X-Amz-SignedHeaders=host",
    "x-id=PutObject",
  ].join("&");
  const canonicalRequest = `PUT\n${path}\n${query}\nhost:objects.example.test:8443\n\nhost\nUNSIGNED-PAYLOAD`;
  const hash = createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = `AWS4-HMAC-SHA256\n20250102T030405Z\n${scope}\n${hash}`;
  const inputs = ["20250102", "us-west-2", "s3", "aws4_request", stringToSign];
  const keys = [Buffer.from("AWS4fake-secret-key")];
  for (const input of inputs) {
    keys.push(createHmac("sha256", keys[keys.length - 1]).update(input).digest());
  }
  const signature = keys[keys.length - 1].toString("hex");

  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  const digestInputs: string[] = [];
  const importedKeys: Uint8Array[] = [];
  const hmacInputs: string[] = [];
  const hmacOutputs: Uint8Array[] = [];
  t.mock.method(crypto.subtle, "digest", (algorithm: string, data: BufferSource) => {
    assert.equal(algorithm, "SHA-256");
    digestInputs.push(new TextDecoder().decode(data));
    return digest(algorithm, data);
  });
  t.mock.method(crypto.subtle, "importKey", (format: "raw", data: BufferSource, algo: HmacImportParams, extractable: boolean, usages: KeyUsage[]) => {
    assert.equal(format, "raw");
    assert.deepEqual(algo, { name: "HMAC", hash: "SHA-256" });
    assert.equal(extractable, false);
    assert.deepEqual(usages, ["sign"]);
    importedKeys.push(Uint8Array.from(bufferSourceBytes(data)));
    return importKey(format, data, algo, extractable, usages);
  });
  t.mock.method(crypto.subtle, "sign", async (algorithm: string, key: CryptoKey, data: BufferSource) => {
    assert.equal(algorithm, "HMAC");
    hmacInputs.push(new TextDecoder().decode(data));
    const result = await sign(algorithm, key, data);
    hmacOutputs.push(new Uint8Array(result));
    return result;
  });

  const result = await f.store.presignPut(ctx, "a//b +/é!%");
  assert.deepEqual(digestInputs, [canonicalRequest]);
  assert.deepEqual(hmacInputs, inputs);
  assert.deepEqual(importedKeys.map((bytes) => Buffer.from(bytes)), keys.slice(0, -1));
  assert.deepEqual(hmacOutputs.map((bytes) => Buffer.from(bytes)), keys.slice(1));
  assert.deepEqual(result, {
    url: `https://objects.example.test:8443${path}?${query}&X-Amz-Signature=${signature}`,
    method: "PUT",
  });
  assert.deepEqual(f.calls, [["client"], ["resolveSigning", ctx, f.client, "assets"]]);
});

test("presignPut supports bucket hosts and preserves key segments in the returned URL", async () => {
  const f = fixture();
  f.dependencies.resolveSigning = async () => ({
    endpoint: new URL("https://assets.example.test/"), region: "us-east-1",
    credentials: { accessKeyId: "AKID", secretAccessKey: "fake-secret" },
  });
  const { url } = await f.store.presignPut(ctx, "/a/.././b");
  assert.ok(url.startsWith("https://assets.example.test//a/.././b?"));
  const query = new URLSearchParams(url.split("?")[1]);
  assert.equal(query.has("X-Amz-Security-Token"), false);
  assert.equal(query.get("X-Amz-Credential"), "AKID/20250102/us-east-1/s3/aws4_request");
  f.dependencies.resolveSigning = async () => { throw failure; };
  await assert.rejects(f.store.presignPut(ctx, "a"), { message: "error presigning URL: unavailable", cause: failure });
});

function bufferSourceBytes(data: BufferSource): Uint8Array {
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}
