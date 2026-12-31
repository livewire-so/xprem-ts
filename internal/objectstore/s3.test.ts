// Port of internal/objectstore/s3_test.go, plus SigV4 presign
// golden vectors produced with the pinned Go SDK signer
// (aws-sdk-go-v2 v1.42.1, service/s3 v1.105.2) at the fixed signing
// time 2026-12-31T12:00:00Z, and store semantics over a fake seam
// client.
import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { FakeClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import {
  S3NoSuchKeyError,
  S3NotFoundError,
  S3Store,
  deleteS3Objects,
  escapeCopySourceKey,
  presignS3Url,
  resetS3ConfigForTest,
  type S3Client,
  type S3DeleteError,
  type S3ListPage,
} from "./s3.ts";
import { initObjectStore, resetObjectStoreForTest } from "./store.ts";

const ctx = new AbortController().signal;
const fixedNs = BigInt(Date.UTC(2026, 11, 31, 12, 0, 0)) * 1_000_000n;
const credentials = {
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
  sessionToken: "",
};

const env = new Map<string, string>();
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetObjectStoreForTest();
  resetS3ConfigForTest();
}

test("escapeCopySourceKey escapes per segment", () => {
  // CopySource is decoded like a query string, segment by segment: a
  // space travels as "+" and a literal "+" as %2B, the slashes stay.
  assert.equal(escapeCopySourceKey("a/b/c"), "a/b/c");
  assert.equal(escapeCopySourceKey("foo bar/a+b"), "foo+bar/a%2Bb");
  assert.equal(
    escapeCopySourceKey("branch/1/12345/update-metadata.json"),
    "branch/1/12345/update-metadata.json",
  );
});

test("deleteS3Objects reports the keys the store refused", async () => {
  const answers: S3DeleteError[][] = [
    [{ key: "locked", code: "AccessDenied", message: "Access Denied" }],
    [],
  ];
  const batchSizes: number[] = [];
  const client = {
    deleteObjects: async (
      _ctx: AbortSignal,
      _bucket: string,
      keys: string[],
    ): Promise<S3DeleteError[]> => {
      batchSizes.push(keys.length);
      return answers.shift() as S3DeleteError[];
    },
  } as S3Client;
  const keys = Array.from({ length: 1001 }, () => "");
  await assert.rejects(
    deleteS3Objects(ctx, client, "bucket", keys),
    /1 of 1001 objects not deleted, first locked: AccessDenied/,
  );
  assert.deepEqual(batchSizes, [1000, 1], "a refused key kept the next batch from being deleted");
  assert.deepEqual(answers, []);
});

test("presignS3Url golden: virtual-host GET", () => {
  assert.equal(
    presignS3Url({
      method: "GET",
      bucket: "test-bucket",
      key: "prefix/app-1/cas/abc",
      expiresSeconds: 900,
      region: "us-east-1",
      baseEndpoint: "",
      usePathStyle: false,
      credentials,
      nowNs: fixedNs,
    }),
    "https://test-bucket.s3.us-east-1.amazonaws.com/prefix/app-1/cas/abc?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-access-key%2F20261231%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261231T120000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&x-id=GetObject&X-Amz-Signature=d77b58368bdc0509cda8c7c1f5f6526ab46bf8085a67e9007c6ae2092107f3fd",
  );
});

test("presignS3Url golden: PUT escapes space, plus and non-ASCII in the key", () => {
  assert.equal(
    presignS3Url({
      method: "PUT",
      bucket: "test-bucket",
      key: "a b/c+d/é.js",
      expiresSeconds: 900,
      region: "eu-west-3",
      baseEndpoint: "",
      usePathStyle: false,
      credentials,
      nowNs: fixedNs,
    }),
    "https://test-bucket.s3.eu-west-3.amazonaws.com/a%20b/c%2Bd/%C3%A9.js?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-access-key%2F20261231%2Feu-west-3%2Fs3%2Faws4_request&X-Amz-Date=20261231T120000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&x-id=PutObject&X-Amz-Signature=1c80cdcb87b802407f0fb8a67784a7692e5cb3f2660daef31298a14cf3666cd2",
  );
});

test("presignS3Url golden: path-style endpoint", () => {
  assert.equal(
    presignS3Url({
      method: "GET",
      bucket: "test-bucket",
      key: "prefix/app-1/production/1/1674170951/bundles/android.js",
      expiresSeconds: 900,
      region: "us-east-1",
      baseEndpoint: "http://localhost:9000",
      usePathStyle: true,
      credentials,
      nowNs: fixedNs,
    }),
    "http://localhost:9000/test-bucket/prefix/app-1/production/1/1674170951/bundles/android.js?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-access-key%2F20261231%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261231T120000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&x-id=GetObject&X-Amz-Signature=e38255cc9938ae51d734aeb2839a9a13cbd5d75a66d529d8d3f88ba769135b4d",
  );
});

test("presignS3Url golden: custom endpoint keeps virtual-host and path prefix", () => {
  assert.equal(
    presignS3Url({
      method: "GET",
      bucket: "test-bucket",
      key: "x/y.js",
      expiresSeconds: 900,
      region: "eu-west-3",
      baseEndpoint: "https://s3.example.com/prefix",
      usePathStyle: false,
      credentials,
      nowNs: fixedNs,
    }),
    "https://test-bucket.s3.example.com/prefix/x/y.js?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-access-key%2F20261231%2Feu-west-3%2Fs3%2Faws4_request&X-Amz-Date=20261231T120000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&x-id=GetObject&X-Amz-Signature=5f1f1e045ef0fb02bbf1047b9179b825f477fa7208d7fedecd734616c4042de6",
  );
});

test("presignS3Url golden: dotted bucket falls back to path style", () => {
  assert.equal(
    presignS3Url({
      method: "GET",
      bucket: "my.bucket.name",
      key: "x/y.js",
      expiresSeconds: 900,
      region: "eu-west-3",
      baseEndpoint: "",
      usePathStyle: false,
      credentials,
      nowNs: fixedNs,
    }),
    "https://s3.eu-west-3.amazonaws.com/my.bucket.name/x/y.js?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-access-key%2F20261231%2Feu-west-3%2Fs3%2Faws4_request&X-Amz-Date=20261231T120000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&x-id=GetObject&X-Amz-Signature=db3f4c0d3a73047fca392135ccf7031ea3156e864124895360095704f655e703",
  );
});

test("presignS3Url golden: session token is signed into the query", () => {
  assert.equal(
    presignS3Url({
      method: "PUT",
      bucket: "test-bucket",
      key: "k",
      expiresSeconds: 900,
      region: "us-east-1",
      baseEndpoint: "",
      usePathStyle: false,
      credentials: {
        accessKeyId: "AKID",
        secretAccessKey: "SECRET",
        sessionToken: "tok/en+=",
      },
      nowNs: fixedNs,
    }),
    "https://test-bucket.s3.us-east-1.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKID%2F20261231%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261231T120000Z&X-Amz-Expires=900&X-Amz-Security-Token=tok%2Fen%2B%3D&X-Amz-SignedHeaders=host&x-id=PutObject&X-Amz-Signature=9e2a93ce56b10a6ef4eaa38fd3c35c12947dca1eeb93b047d85c0e133939296e",
  );
});

function fakeClient(overrides: Partial<S3Client>): S3Client {
  const missing = async (): Promise<never> => {
    throw new PortError("not implemented in fake");
  };
  return {
    headObject: missing,
    getObject: missing,
    putObject: missing,
    deleteObject: missing,
    deleteObjects: missing,
    copyObject: missing,
    listObjectsV2: missing,
    ...overrides,
  };
}

test("s3 store exists/get treat NotFound and NoSuchKey as absence", async () => {
  setupEnv();
  for (const err of [
    new S3NotFoundError("NotFound"),
    new S3NoSuchKeyError("NoSuchKey"),
  ]) {
    initObjectStore({
      s3Client: fakeClient({
        headObject: async () => {
          throw err;
        },
      }),
    });
    assert.equal(await new S3Store({ bucket: "b" }).exists(ctx, "k"), false);
  }
  initObjectStore({
    s3Client: fakeClient({
      headObject: async () => {
        throw new PortError("AccessDenied");
      },
      getObject: async () => {
        throw new S3NoSuchKeyError("NoSuchKey");
      },
    }),
  });
  const store = new S3Store({ bucket: "b" });
  await assert.rejects(store.exists(ctx, "k"), /HeadObject error: AccessDenied/);
  assert.equal(await store.get(ctx, "k"), null);
});

test("s3 store list paginates and listPrefixes trims", async () => {
  setupEnv();
  const pages: S3ListPage[] = [
    { keys: ["app/a"], commonPrefixes: [], nextContinuationToken: "t1" },
    { keys: ["app/b"], commonPrefixes: [], nextContinuationToken: null },
  ];
  const prefixPages: S3ListPage[] = [
    { keys: [], commonPrefixes: ["app/main/", "app/cas/"], nextContinuationToken: null },
  ];
  initObjectStore({
    s3Client: fakeClient({
      listObjectsV2: async (_ctx, _bucket, _prefix, delimiter) =>
        delimiter === "/" ? (prefixPages.shift() as S3ListPage) : (pages.shift() as S3ListPage),
    }),
  });
  const store = new S3Store({ bucket: "b" });
  assert.deepEqual(await store.list(ctx, "app/"), ["app/a", "app/b"]);
  assert.deepEqual(await store.listPrefixes(ctx, "app/"), ["main", "cas"]);
});

test("s3 deletePrefix refuses the whole store before any client call", async () => {
  setupEnv();
  let called = false;
  initObjectStore({
    s3Client: fakeClient({
      listObjectsV2: async () => {
        called = true;
        return { keys: [], commonPrefixes: [], nextContinuationToken: null };
      },
    }),
  });
  for (const prefix of ["", "/", ".", ".//", "./.", "././", "//", "/./", "a/.."]) {
    await assert.rejects(
      new S3Store({ bucket: "b" }).deletePrefix(ctx, prefix),
      /refusing to delete every object/,
      prefix,
    );
  }
  assert.equal(called, false);
});

test("s3 presignPut signs with env credentials and the injected clock", async () => {
  setupEnv({
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
  });
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  const req = await new S3Store({ bucket: "test-bucket" }).presignPut(
    ctx,
    "prefix/app-1/cas/abc",
  );
  assert.equal(req.method, "PUT");
  assert.equal(req.headers, null);
  assert.match(req.url, /x-id=PutObject&X-Amz-Signature=[0-9a-f]{64}$/);
  assert.ok(req.url.includes("X-Amz-Date=20261231T120000Z"));
});

test("s3 presignPut without credentials fails closed with the Go wrap", async () => {
  setupEnv({ AWS_REGION: "us-east-1", AWS_EC2_METADATA_DISABLED: "true" });
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  await assert.rejects(
    new S3Store({ bucket: "test-bucket" }).presignPut(ctx, "k"),
    /error presigning URL: no AWS credentials available/,
  );
});

test("s3 store without a bucket name refuses before the seam", async () => {
  setupEnv();
  await assert.rejects(
    new S3Store({ bucket: "" }).exists(ctx, "k"),
    /s3 store: bucket name not set/,
  );
});

test("presignS3Url fail-closed validation table", () => {
  const base = {
    method: "GET" as const,
    bucket: "test-bucket",
    key: "x/y.js",
    expiresSeconds: 900,
    region: "us-east-1",
    baseEndpoint: "",
    usePathStyle: false,
    credentials,
    nowNs: fixedNs,
  };
  for (const region of ["", "US-EAST-1", "us east 1", "us/east", "-us-east-1", "us-east-1-", "us_east_1"]) {
    assert.throws(
      () => presignS3Url({ ...base, region, baseEndpoint: "https://s3.example.com" }),
      /region is not set or invalid/,
      region,
    );
  }
  assert.throws(() => presignS3Url({ ...base, key: "" }), /input member Key must not be empty/);
  assert.throws(() => presignS3Url({ ...base, bucket: "" }), /input member Bucket must not be empty/);
  for (const expiresSeconds of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => presignS3Url({ ...base, expiresSeconds }),
      /expires must not be negative/,
      String(expiresSeconds),
    );
  }
  assert.ok(presignS3Url({ ...base, expiresSeconds: 0 }).includes("X-Amz-Expires=900"));
  // SigV4 caps X-Amz-Expires at 604800; fractional values are
  // refused, never truncated into a different lifetime.
  assert.ok(
    presignS3Url({ ...base, expiresSeconds: 604800 }).includes("X-Amz-Expires=604800"),
  );
  for (const expiresSeconds of [604801, 1.5, 0.5, 900.25]) {
    assert.throws(
      () => presignS3Url({ ...base, expiresSeconds }),
      /expires must be an integer no greater than 604800 seconds/,
      String(expiresSeconds),
    );
  }
  for (const baseEndpoint of [
    "s3.example.com",
    "https://s3.example.com?x=1",
    "https://s3.example.com?",
    "https://s3.example.com#frag",
    "https://user:pass@s3.example.com",
    "ftp://s3.example.com",
    "https://",
  ]) {
    assert.throws(
      () => presignS3Url({ ...base, baseEndpoint }),
      /invalid base endpoint/,
      baseEndpoint,
    );
  }
});

test("presignS3Url IP endpoints sign path-style; endpoint prefix escaping is preserved", () => {
  const base = {
    method: "GET" as const,
    bucket: "test-bucket",
    key: "x/y.js",
    expiresSeconds: 900,
    region: "us-east-1",
    usePathStyle: false,
    credentials,
    nowNs: fixedNs,
  };
  assert.ok(
    presignS3Url({ ...base, baseEndpoint: "http://127.0.0.1:9000" }).startsWith(
      "http://127.0.0.1:9000/test-bucket/x/y.js?",
    ),
  );
  assert.ok(
    presignS3Url({ ...base, baseEndpoint: "http://[::1]:9000" }).startsWith(
      "http://[::1]:9000/test-bucket/x/y.js?",
    ),
  );
  // Abbreviated IPv4 spellings resolvers accept for 127.0.0.1 sign
  // path style too: bucket.127.1 would not name the endpoint.
  for (const baseEndpoint of [
    "http://127.1:9000",
    "http://127.0.1:9000",
    "http://0x7f.1:9000",
    "http://2130706433:9000",
  ]) {
    const host = baseEndpoint.slice("http://".length);
    assert.ok(
      presignS3Url({ ...base, baseEndpoint }).startsWith(
        `http://${host}/test-bucket/x/y.js?`,
      ),
      baseEndpoint,
    );
  }
  assert.ok(
    presignS3Url({ ...base, baseEndpoint: "https://s3.example.com/my%20prefix" }).startsWith(
      "https://test-bucket.s3.example.com/my%20prefix/x/y.js?",
    ),
  );
  assert.ok(
    presignS3Url({ ...base, baseEndpoint: "https://s3.example.com/my prefix" }).startsWith(
      "https://test-bucket.s3.example.com/my%20prefix/x/y.js?",
    ),
  );
});

test("s3 list pagination guard, put body cancel, BucketFile close contract", async () => {
  setupEnv();
  initObjectStore({
    s3Client: fakeClient({
      listObjectsV2: async (): Promise<S3ListPage> => ({
        keys: ["app/a"],
        commonPrefixes: [],
        nextContinuationToken: "t1",
      }),
    }),
  });
  await assert.rejects(
    new S3Store({ bucket: "b" }).list(ctx, "app/"),
    /ListObjectsV2 error: pagination token repeated/,
  );
  initObjectStore({
    s3Client: fakeClient({
      listObjectsV2: async (): Promise<S3ListPage> => ({
        keys: ["app/a"],
        commonPrefixes: [],
        nextContinuationToken: "",
      }),
    }),
  });
  assert.deepEqual(await new S3Store({ bucket: "b" }).list(ctx, "app/"), ["app/a"]);

  let putCancelled = false;
  const putBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x"));
    },
    cancel() {
      putCancelled = true;
    },
  });
  initObjectStore({
    s3Client: fakeClient({
      putObject: async () => {
        throw new PortError("seam refused");
      },
    }),
  });
  await assert.rejects(new S3Store({ bucket: "b" }).put(ctx, "k", putBody), /PutObject error: seam refused/);
  assert.equal(putCancelled, true);

  let getCancelled = false;
  initObjectStore({
    s3Client: fakeClient({
      getObject: async () => ({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data"));
          },
          cancel() {
            getCancelled = true;
          },
        }),
        lastModifiedNs: 0n,
      }),
    }),
  });
  const file = await new S3Store({ bucket: "b" }).get(ctx, "k");
  assert.notEqual(file, null);
  await file?.close();
  await file?.close();
  assert.equal(getCancelled, true);
});

test("the default S3 store uses injected file and fetch seams for listing, streaming and presigning", async () => {
  setupEnv({ AWS_CONFIG_FILE: "/config", AWS_SHARED_CREDENTIALS_FILE: "/keys" });
  const urls: string[] = [];
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    readFile: async (path) => path === "/config"
      ? "[default]\nregion=eu-west-2"
      : "[default]\naws_access_key_id=PROFILE\naws_secret_access_key=profile-key\naws_session_token=profile-token",
    fetch: async (url, init) => {
      urls.push(url);
      assert.equal(new URL(url).hostname, "test-bucket.s3.eu-west-2.amazonaws.com");
      assert.equal(init?.headers?.["X-Amz-Security-Token"], "profile-token");
      assert.equal(init?.signal, ctx);
      const params = new URL(url).searchParams;
      if (!params.has("list-type")) {
        return new Response("object contents", { headers: { "Last-Modified": "Thu, 31 Dec 2026 12:00:00 GMT" } });
      }
      if (params.has("continuation-token")) {
        assert.equal(params.get("continuation-token"), "page+/=");
        return new Response("<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>dir/b</Key></Contents></ListBucketResult>");
      }
      return new Response("<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>dir/a</Key></Contents><NextContinuationToken>page+/=</NextContinuationToken></ListBucketResult>");
    },
  });
  const store = new S3Store({ bucket: "test-bucket" });
  assert.deepEqual(await store.list(ctx, "dir/"), ["dir/a", "dir/b"]);
  const file = await store.get(ctx, "dir/a");
  assert.ok(file);
  assert.equal(file.createdAt, fixedNs);
  assert.equal(await new Response(file.reader).text(), "object contents");
  await file.close();
  const presigned = new URL((await store.presignPut(ctx, "dir/c")).url);
  assert.equal(presigned.hostname, "test-bucket.s3.eu-west-2.amazonaws.com");
  assert.equal(presigned.searchParams.get("X-Amz-Security-Token"), "profile-token");
  assert.equal(urls.length, 3);
});

test("S3 presigning gives the existing injected credentials override precedence over the default chain", async () => {
  setupEnv({ AWS_REGION: "us-east-1", AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/credentials" });
  initObjectStore({
    awsCredentialsProvider: async () => ({ ...credentials, sessionToken: "override-token" }),
    fetch: async () => assert.fail("credential override must not contact metadata"),
  });
  const store = new S3Store({ bucket: "test-bucket" });
  const req = new URL((await store.presignPut(ctx, "file")).url);
  assert.equal(req.searchParams.get("X-Amz-Security-Token"), "override-token");
});
