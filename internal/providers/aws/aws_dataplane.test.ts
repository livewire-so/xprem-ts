import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../../config/config.ts";
import { FakeClock } from "../../types/clock.ts";
import {
  AwsApiError, S3NoSuchKeyError, S3NotFoundError, fetchSecret, getS3Client,
  initAwsProvider, signSigV4, type AwsProviderDeps, type FetchLike,
} from "./aws.ts";

const now = 1767323045n * 1_000_000_000n;
const signal = new AbortController().signal;

function configure(env: Record<string, string>, deps: AwsProviderDeps = {}): FakeClock {
  resetConfigForTest();
  initConfigDefaults((key) => env[key] ?? "");
  const clock = new FakeClock({ wallNs: now });
  initAwsProvider({
    clock, random: () => 0.5, sleep: async () => {}, logPrintf: () => {},
    fetch: async () => { throw new Error("unexpected fetch"); },
    ...deps,
  });
  return clock;
}

const staticEnv = {
  AWS_ACCESS_KEY_ID: "AKID",
  AWS_SECRET_ACCESS_KEY: "signing-key",
  AWS_REGION: "eu-west-1",
};

const metadataCreds = (id: string, expires = "2026-01-02T03:09:05Z") => ({
  AccessKeyId: id, SecretAccessKey: "signing-key", Token: "session-token", Expiration: expires,
});

function stsResponse(action: string): Response {
  return new Response(`<${action}Response xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
    <${action}Result><Credentials><AccessKeyId>ASSUMED</AccessKeyId>
      <SecretAccessKey>role-key</SecretAccessKey><SessionToken>role-session</SessionToken>
      <Expiration>2026-01-02T03:09:05Z</Expiration>
    </Credentials></${action}Result>
  </${action}Response>`);
}

test("header SigV4 matches the published IAM ListUsers and S3 GetObject signatures", () => {
  const iam = signSigV4({
    method: "GET", url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: "", service: "iam", region: "us-east-1", nowNs: 1440938160n * 1_000_000_000n,
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", sessionToken: "" },
  });
  assert.match(iam.Authorization, /Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
  const s3 = signSigV4({
    method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { Range: "bytes=0-9", "X-Amz-Content-Sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
    body: "", service: "s3", region: "us-east-1", nowNs: 1369353600n * 1_000_000_000n,
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", sessionToken: "" },
  });
  assert.match(s3.Authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test("S3 static env keeps its Go token policy, while Secrets Manager signs the env token", async () => {
  configure({ ...staticEnv, AWS_SESSION_TOKEN: "env-token" }, {
    fetch: async (url, init) => {
      assert.equal(init?.redirect, "manual");
      const headers = init?.headers;
      if (init?.method === "HEAD") {
        assert.equal(url, "https://example-bucket.s3.eu-west-1.amazonaws.com/one%20two/a%2Bb");
        assert.equal(headers?.["X-Amz-Security-Token"], undefined);
        assert.match(headers?.Authorization ?? "", /Credential=AKID\/20260102\/eu-west-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/);
        return new Response(null);
      }
      assert.equal(headers?.["X-Amz-Security-Token"], "env-token");
      return Response.json({ SecretString: "secret-value" });
    },
  });
  await getS3Client().headObject(signal, "example-bucket", "one two/a+b");
  assert.equal(await fetchSecret("some-key"), "secret-value");
});

test("shared config and credentials merge by profile and sign a path-style request", async () => {
  const read: string[] = [];
  configure({
    AWS_DEFAULT_PROFILE: "named", AWS_CONFIG_FILE: "/config", AWS_SHARED_CREDENTIALS_FILE: "/keys",
    AWS_BASE_ENDPOINT: "https://store.example/api%20prefix/", AWS_S3_FORCE_PATH_STYLE: "true",
  }, {
    readFile: async (path) => {
      read.push(path);
      if (path === "/config") return "[default]\nregion=us-east-1\n[profile named]\nregion=ap-south-1";
      assert.equal(path, "/keys");
      return "[named]\naws_access_key_id=PROFILE\naws_secret_access_key=signing-key\naws_session_token=session-token";
    },
    fetch: async (url, init) => {
      assert.equal(url, "https://store.example/api%20prefix/example-bucket/file");
      assert.equal(init?.headers?.["X-Amz-Security-Token"], "session-token");
      assert.match(init?.headers?.Authorization ?? "", /Credential=PROFILE\/20260102\/ap-south-1\/s3\/aws4_request.*;x-amz-security-token,/);
      return new Response(null);
    },
  });
  await getS3Client().headObject(signal, "example-bucket", "file");
  assert.deepEqual(read, ["/config", "/keys"]);
  assert.equal(getS3Client().region, "ap-south-1");
});

test("IMDSv2 resolves role, credentials and region, and can be disabled", async () => {
  const base = "http://169.254.169.254/latest/";
  const seen: string[] = [];
  configure({}, {
    fetch: async (url, init) => {
      assert.ok(url.startsWith(base));
      const path = url.slice(base.length);
      seen.push(path);
      if (path === "api/token") {
        assert.equal(init?.method, "PUT");
        assert.equal(init?.headers?.["X-aws-ec2-metadata-token-ttl-seconds"], "21600");
        return new Response("metadata-token");
      }
      assert.equal(init?.headers?.["X-aws-ec2-metadata-token"], "metadata-token");
      switch (path) {
        case "meta-data/iam/security-credentials/": return new Response("role-name\n");
        case "meta-data/iam/security-credentials/role-name": return Response.json(metadataCreds("INSTANCE"));
        case "meta-data/placement/region": return new Response("eu-central-1");
        default: throw new Error("unexpected metadata path");
      }
    },
  });
  const resolved = await getS3Client().resolveCredentials();
  assert.equal(resolved.credentials.accessKeyId, "INSTANCE");
  assert.equal(resolved.region, "eu-central-1");
  assert.deepEqual(seen, ["api/token", "meta-data/iam/security-credentials/", "meta-data/iam/security-credentials/role-name", "meta-data/placement/region"]);
  configure({ AWS_EC2_METADATA_DISABLED: "true" }, { fetch: async () => assert.fail("metadata disabled") });
  await assert.rejects(getS3Client().resolveCredentials(), /no AWS credentials available/);
});

test("ECS relative credentials are singleflight and refresh near expiration", async () => {
  let count = 0;
  const clock = configure({
    AWS_DEFAULT_REGION: "eu-west-1", AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/credentials",
    AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/token", AWS_CONTAINER_AUTHORIZATION_TOKEN: "ignored",
  }, {
    readFile: async (path) => {
      assert.equal(path, "/token");
      return "container-token\n";
    },
    fetch: async (url, init) => {
      assert.equal(url, "http://169.254.170.2/credentials");
      assert.equal(init?.headers?.Authorization, "container-token");
      return Response.json(metadataCreds(`ECS${++count}`, count === 1 ? undefined : "2026-01-02T03:20:00Z"));
    },
  });
  const client = getS3Client();
  const [first, second] = await Promise.all([client.resolveCredentials(), client.resolveCredentials()]);
  assert.equal(first.credentials.accessKeyId, "ECS1");
  assert.equal(second.credentials.accessKeyId, "ECS1");
  clock.advance(239n * 1_000_000_000n);
  assert.equal((await client.resolveCredentials()).credentials.accessKeyId, "ECS1");
  clock.advance(1_000_000_000n);
  assert.equal((await client.resolveCredentials()).credentials.accessKeyId, "ECS2");
  assert.equal(count, 2);
});

test("web identity uses an unsigned form POST with the token read via the file seam", async () => {
  configure({
    AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/test", AWS_REGION: "us-west-2",
    AWS_WEB_IDENTITY_TOKEN_FILE: "/web-token", AWS_ROLE_SESSION_NAME: "test-session",
  }, {
    readFile: async (path) => {
      assert.equal(path, "/web-token");
      return "value+/=\n";
    },
    fetch: async (url, init) => {
      assert.equal(url, "https://sts.us-west-2.amazonaws.com/");
      assert.equal(init?.method, "POST");
      assert.equal(init?.headers?.Authorization, undefined);
      assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))), {
        Action: "AssumeRoleWithWebIdentity", RoleArn: "arn:aws:iam::123456789012:role/test",
        RoleSessionName: "test-session", WebIdentityToken: "value+/=", Version: "2011-06-15",
      });
      return stsResponse("AssumeRoleWithWebIdentity");
    },
  });
  assert.equal((await getS3Client().resolveCredentials()).credentials.sessionToken, "role-session");
});

test("assume-role profiles sign STS with the source credentials and return the assumed identity", async () => {
  configure({ AWS_PROFILE: "role", AWS_CONFIG_FILE: "/config", AWS_SHARED_CREDENTIALS_FILE: "/keys" }, {
    readFile: async (path) => path === "/config"
      ? "[profile role]\nrole_arn=arn:aws:iam::123456789012:role/target\nregion=us-west-1\nsource_profile=source\nexternal_id=some-id"
      : "[source]\naws_access_key_id=SOURCE\naws_secret_access_key=source-key\naws_session_token=source-token",
    fetch: async (url, init) => {
      assert.equal(url, "https://sts.us-west-1.amazonaws.com/");
      assert.match(init?.headers?.Authorization ?? "", /Credential=SOURCE\/20260102\/us-west-1\/sts\/aws4_request/);
      assert.equal(init?.headers?.["X-Amz-Security-Token"], "source-token");
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("Action"), "AssumeRole");
      assert.equal(form.get("ExternalId"), "some-id");
      return stsResponse("AssumeRole");
    },
  });
  assert.equal((await getS3Client().resolveCredentials()).credentials.accessKeyId, "ASSUMED");
});

test("SSO and broken assume-role profiles fail closed with no metadata fallback", async () => {
  for (const [profile, error] of [
    ["sso_session=corporate", /SSO profiles are unsupported/],
    ["role_arn=arn:aws:iam::123456789012:role/target\nsource_profile=missing", /no usable source credentials/],
    ["role_arn=arn:aws:iam::123456789012:role/target\nsource_profile=default", /invalid AWS source_profile chain/],
  ] as const) {
    configure({ AWS_CONFIG_FILE: "/config" }, {
      readFile: async () => "[default]\n" + profile,
      fetch: async () => assert.fail("invalid profile must not reach fetch"),
    });
    await assert.rejects(getS3Client().resolveCredentials(), error);
  }
});

test("S3 maps Head 404, NoSuchKey and service errors without retrying a 403", async () => {
  let calls = 0;
  configure(staticEnv, {
    fetch: async (url, init) => {
      calls++;
      if (init?.method === "HEAD") return new Response(null, { status: 404 });
      if (url.endsWith("/missing")) return new Response("<Error><Code>NoSuchKey</Code><Message>Missing</Message></Error>", { status: 404 });
      return new Response("<Error><Code>AccessDenied</Code><Message>Denied &amp; refused</Message></Error>", { status: 403 });
    },
  });
  const client = getS3Client();
  await assert.rejects(client.headObject(signal, "example-bucket", "missing"), S3NotFoundError);
  await assert.rejects(client.getObject(signal, "example-bucket", "missing"), S3NoSuchKeyError);
  await assert.rejects(client.getObject(signal, "example-bucket", "restricted"), (err: unknown) =>
    err instanceof AwsApiError && err.code === "AccessDenied" && err.message === "AccessDenied: Denied & refused");
  assert.equal(calls, 3);
});

test("S3 retries binary Put after 500 and SlowDown, honoring capped retry headers", async () => {
  const delays: number[] = [];
  const bodies: number[][] = [];
  let hash: string | undefined;
  configure(staticEnv, {
    sleep: async (ms) => { delays.push(ms); },
    fetch: async (_url, init) => {
      assert.ok(init?.body instanceof Uint8Array);
      assert.equal(init.method, "PUT");
      bodies.push([...init.body]);
      hash ??= init.headers?.["X-Amz-Content-Sha256"];
      assert.equal(init.headers?.["X-Amz-Content-Sha256"], hash);
      if (bodies.length === 1) return new Response(null, { status: 500, headers: { "Retry-After": "200" } });
      if (bodies.length === 2) return new Response("<Error><Code>SlowDown</Code></Error>", {
        status: 400, headers: { "x-amz-retry-after": "90" },
      });
      return new Response(null);
    },
  });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0, 255, 1]));
      controller.close();
    },
  });
  await getS3Client().putObject(signal, "example-bucket", "file", body);
  assert.deepEqual(bodies, [[0, 255, 1], [0, 255, 1], [0, 255, 1]]);
  assert.deepEqual(delays, [20_000, 90]);
  assert.match(hash ?? "", /^[a-f0-9]{64}$/);
});

test("caller abort cancels retry sleep and prevents subsequent S3 attempts", async () => {
  const controller = new AbortController();
  const canceled = new Error("caller canceled");
  let calls = 0;
  configure(staticEnv, {
    sleep: (_ms, ctx) => {
      assert.equal(ctx, controller.signal);
      controller.abort(canceled);
      return new Promise(() => {});
    },
    fetch: async () => {
      calls++;
      throw new TypeError("disconnected");
    },
  });
  await assert.rejects(getS3Client().deleteObject(controller.signal, "example-bucket", "file"), (err: unknown) => err === canceled);
  assert.equal(calls, 1);
});

test("S3 list and Quiet multi-delete parse XML and copy handles an embedded 200 error", async () => {
  const calls: string[] = [];
  configure(staticEnv, {
    fetch: async (url, init) => {
      const parsed = new URL(url);
      calls.push(init?.method ?? "");
      if (init?.method === "GET") {
        assert.equal(parsed.searchParams.get("continuation-token"), "a+/=");
        assert.equal(parsed.searchParams.get("delimiter"), "/");
        return new Response('<?xml version="1.0"?><ListBucketResult xmlns="urn:s3"><IsTruncated>true</IsTruncated><Contents><Key>dir/&#x61;&amp;b</Key></Contents><CommonPrefixes><Prefix>dir/sub/</Prefix></CommonPrefixes><NextContinuationToken>next+/=</NextContinuationToken></ListBucketResult>');
      }
      if (init?.method === "POST") {
        assert.ok(parsed.searchParams.has("delete"));
        assert.ok(init.body instanceof Uint8Array);
        assert.match(new TextDecoder().decode(init.body), /<Key>a&amp;b<\/Key>.*<Quiet>true<\/Quiet>/);
        assert.match(init.headers?.["Content-MD5"] ?? "", /[A-Za-z0-9+/]{22}==/);
        return new Response("<DeleteResult><Error><Key>a&amp;b</Key><Code>AccessDenied</Code><Message>no &lt;permission&gt;</Message></Error></DeleteResult>");
      }
      assert.equal(init?.headers?.["X-Amz-Copy-Source"], "example-bucket/a%2Bb");
      return calls.length === 3
        ? new Response("<Error><Code>InternalError</Code><Message>try again</Message></Error>")
        : new Response("<CopyObjectResult/>");
    },
  });
  const client = getS3Client();
  assert.deepEqual(await client.listObjectsV2(signal, "example-bucket", "dir/", "/", "a+/="), {
    keys: ["dir/a&b"], commonPrefixes: ["dir/sub/"], nextContinuationToken: "next+/=",
  });
  assert.deepEqual(await client.deleteObjects(signal, "example-bucket", ["a&b"]), [
    { key: "a&b", code: "AccessDenied", message: "no <permission>" },
  ]);
  await client.copyObject(signal, "example-bucket", "example-bucket/a%2Bb", "file");
  assert.deepEqual(calls, ["GET", "POST", "PUT", "PUT"]);
});

test("Secrets Manager retries through three attempts and the home cache memoizes the result", async () => {
  let calls = 0;
  const handler: FetchLike = async () => {
    calls++;
    if (calls === 1) return Response.json({ __type: "InternalServiceError" }, { status: 500 });
    if (calls === 2) return Response.json({ __type: "namespace#ThrottlingException" }, { status: 400 });
    return Response.json({ SecretString: "cached-value" });
  };
  configure(staticEnv, { fetch: handler });
  assert.deepEqual(await Promise.all([fetchSecret("key"), fetchSecret("key")]), ["cached-value", "cached-value"]);
  assert.equal(await fetchSecret("key"), "cached-value");
  assert.equal(calls, 3);
});

test("canceling a credential waiter leaves the shared provider flight available", async () => {
  let finish!: (response: Response) => void;
  let started!: () => void;
  const inFetch = new Promise<void>((resolve) => { started = resolve; });
  const response = new Promise<Response>((resolve) => { finish = resolve; });
  let calls = 0;
  configure({ AWS_REGION: "us-east-1", AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/keys" }, {
    fetch: async () => {
      calls++;
      started();
      return response;
    },
  });
  const controller = new AbortController();
  const client = getS3Client();
  const canceled = client.resolveCredentials(controller.signal);
  const waiting = client.resolveCredentials();
  await inFetch;
  const reason = new Error("canceled waiter");
  controller.abort(reason);
  await assert.rejects(canceled, (err: unknown) => err === reason);
  finish(Response.json(metadataCreds("SHARED")));
  assert.equal((await waiting).credentials.accessKeyId, "SHARED");
  assert.equal(calls, 1);
});

test("a clock-skew error retries S3 with the server time and then stops at three attempts", async () => {
  const dates: string[] = [];
  configure(staticEnv, {
    fetch: async (_url, init) => {
      dates.push(init?.headers?.["X-Amz-Date"] ?? "");
      if (dates.length === 1) {
        return new Response("<Error><Code>RequestTimeTooSkewed</Code></Error>", {
          status: 403, headers: { Date: "Fri, 02 Jan 2026 03:20:05 GMT" },
        });
      }
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(getS3Client().deleteObject(signal, "example-bucket", "file"), AwsApiError);
  assert.deepEqual(dates, ["20260102T030405Z", "20260102T032005Z", "20260102T032005Z"]);
});

test("S3 list refuses malformed documents and truncated pages without a token", async () => {
  for (const xml of [
    '<!DOCTYPE ListBucketResult [<!ENTITY external SYSTEM "https://example.invalid/keys">]><ListBucketResult/>',
    "<ListBucketResult><Contents></ListBucketResult>",
    "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
  ]) {
    configure(staticEnv, { fetch: async () => new Response(xml) });
    await assert.rejects(getS3Client().listObjectsV2(signal, "example-bucket", "", "", null), /invalid AWS XML response/);
  }
});
