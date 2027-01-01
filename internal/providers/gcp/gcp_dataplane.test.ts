// Fake-fetch data-plane tests for the GCS JSON API client and the ADC
// token source in gcp.ts. No live Google calls: every request shape,
// error mapping and retry is asserted against the recorded fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { FakeClock } from "../../types/clock.ts";
import { errorsIs } from "../../types/errors.ts";
import {
  createAccessTokenSource,
  errObjectNotExist,
  GcsClient,
  initGcpProvider,
  type GoogleFetchInit,
} from "./gcp.ts";

const ctx = new AbortController().signal;
const env = new Map<string, string>();

function setup(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  initGcpProvider({
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
  });
}

interface Recorded {
  url: string;
  init: GoogleFetchInit;
}

// authorizedUser credentials JSON: token exchange is a refresh grant,
// no RSA key needed for the fake.
const authorizedUser = new TextEncoder().encode(
  JSON.stringify({
    type: "authorized_user",
    client_id: "cid",
    client_secret: "csecret",
    refresh_token: "rtok",
  }),
);

function makeClient(
  handler: (rec: Recorded, n: number) => Response | Promise<Response>,
): { client: InstanceType<typeof GcsClient>; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const client = new GcsClient(authorizedUser, {
    clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
    sleep: async () => {},
    random: () => 0,
    fetch: async (url, init) => {
      const rec = { url, init: init ?? {} };
      calls.push(rec);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      }
      return handler(rec, calls.length);
    },
  });
  return { client, calls };
}

test("ADC authorized_user refresh grant + token cache/singleflight", async () => {
  setup();
  let tokenCalls = 0;
  const bodies: string[] = [];
  const source = createAccessTokenSource(
    "scope-x",
    {
      clock: new FakeClock({ wallNs: 1767323045n * 1_000_000_000n }),
      fetch: async (_url, init) => {
        tokenCalls++;
        bodies.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      },
    },
    authorizedUser,
  );
  const [a, b] = await Promise.all([source(ctx), source(ctx)]);
  assert.equal(a, "tok");
  assert.equal(b, "tok");
  assert.equal(tokenCalls, 1, "concurrent resolves singleflight");
  assert.equal(await source(ctx), "tok");
  assert.equal(tokenCalls, 1, "cached token reused");
  const form = new URLSearchParams(bodies[0]);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("client_id"), "cid");
  assert.equal(form.get("refresh_token"), "rtok");
});

test("ADC unsupported credential type fails closed", async () => {
  setup();
  const source = createAccessTokenSource(
    "scope-x",
    { fetch: async () => new Response("{}", { status: 200 }) },
    new TextEncoder().encode(
      JSON.stringify({ type: "external_account", audience: "x" }),
    ),
  );
  await assert.rejects(source(ctx), /unsupported credential type/);
});

test("ADC credentials file via readFile seam; missing seam fails closed", async () => {
  setup({ GOOGLE_APPLICATION_CREDENTIALS: "/creds.json" });
  const ok = createAccessTokenSource("scope-x", {
    readFile: async (path) => {
      assert.equal(path, "/creds.json");
      return authorizedUser;
    },
    fetch: async () =>
      new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
        status: 200,
      }),
  }, null);
  assert.equal(await ok(ctx), "tok");
  const noSeam = createAccessTokenSource("scope-x", {
    fetch: async () => new Response("{}", { status: 200 }),
  }, null);
  await assert.rejects(noSeam(ctx), /requires platform file access/);
});

test("attrs 404 is errObjectNotExist identity; reader streams media", async () => {
  setup();
  const { client, calls } = makeClient((rec) => {
    if (rec.url.includes("alt=media")) {
      return new Response("hello", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });
  await assert.rejects(client.attrs(ctx, "bkt", "a/b.txt"), (err: unknown) =>
    errorsIs(err, errObjectNotExist),
  );
  const stream = await client.newReader(ctx, "bkt", "a/b.txt");
  assert.equal(await new Response(stream).text(), "hello");
  const media = calls.find((c) => c.url.includes("alt=media"));
  assert.ok(media?.url.includes("/b/bkt/o/a%2Fb.txt"));
  assert.equal(media?.init.headers?.["Authorization"], "Bearer tok");
});

test("writer resumable commit, empty object, abort cancels session", async () => {
  setup();
  const session =
    "https://storage.googleapis.com/upload/storage/v1/b/bkt/o?upload_id=xyz";
  const ranges: string[] = [];
  let deletes = 0;
  const { client } = makeClient((rec) => {
    if (rec.init.method === "POST") {
      return new Response("{}", {
        status: 200,
        headers: { Location: session },
      });
    }
    if (rec.init.method === "DELETE") {
      deletes++;
      return new Response(null, { status: 204 });
    }
    const range = rec.init.headers?.["Content-Range"] ?? "";
    ranges.push(range);
    if (range.endsWith("/*")) {
      const end = Number(/bytes \d+-(\d+)\//.exec(range)?.[1] ?? 0);
      return new Response(null, {
        status: 308,
        headers: { Range: `bytes=0-${end}` },
      });
    }
    return new Response("{}", { status: 200 });
  });
  const writer = client.newWriter(ctx, "bkt", "k");
  await writer.write(new TextEncoder().encode("abc"));
  await writer.close();
  assert.deepEqual(ranges, ["bytes 0-2/3"]);

  const empty = client.newWriter(ctx, "bkt", "empty");
  await empty.close();
  assert.equal(ranges[1], "bytes */0");

  const aborted = client.newWriter(ctx, "bkt", "nope");
  await aborted.write(new Uint8Array(300 * 1024));
  await aborted.abort();
  assert.equal(deletes, 1, "abort deletes the resumable session");
});

test("copy rewrite token loop and list page token", async () => {
  setup();
  let rewriteCalls = 0;
  const { client } = makeClient((rec) => {
    if (rec.url.includes("rewriteTo")) {
      rewriteCalls++;
      return new Response(
        JSON.stringify(
          rewriteCalls === 1
            ? { done: false, rewriteToken: "rt1" }
            : { done: true },
        ),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        items: [{ name: "p/a" }],
        prefixes: ["p/dir/"],
        nextPageToken: "next1",
      }),
      { status: 200 },
    );
  });
  await client.copyObject(ctx, "bkt", "p/a", "p/b");
  assert.equal(rewriteCalls, 2);
  const page = await client.listObjects(ctx, "bkt", "p/", "/", null);
  assert.deepEqual(page.items, [
    { name: "p/a", prefix: "" },
    { name: "", prefix: "p/dir/" },
  ]);
  assert.equal(page.nextPageToken, "next1");
});

test("retry: 503 then success; 403 single attempt", async () => {
  setup();
  let attempts = 0;
  const flaky = makeClient(() => {
    attempts++;
    return attempts === 1
      ? new Response("{}", { status: 503 })
      : new Response(JSON.stringify({ updated: "2026-01-02T03:04:05Z" }), {
          status: 200,
        });
  });
  const attrs = await flaky.client.attrs(ctx, "bkt", "k");
  assert.equal(attempts, 2);
  assert.ok(attrs.updatedNs > 0n);

  let denied = 0;
  const forbidden = makeClient(() => {
    denied++;
    return new Response("{}", { status: 403 });
  });
  await assert.rejects(forbidden.client.attrs(ctx, "bkt", "k"), /HTTP 403/);
  assert.equal(denied, 1);
});

test("newReader refuses partial and bodyless media responses", async () => {
  setup();
  const partial = makeClient(
    () => new Response("abc", { status: 206 }),
  );
  await assert.rejects(
    partial.client.newReader(ctx, "bkt", "a/b.txt"),
    /unexpected media response status 206/,
  );
  const bodyless = makeClient(
    () => new Response(null, { status: 200 }),
  );
  await assert.rejects(
    bodyless.client.newReader(ctx, "bkt", "a/b.txt"),
    /media response has no body/,
  );
  // A zero-length object with an explicit length still reads empty.
  const empty = makeClient(
    () =>
      new Response(null, {
        status: 200,
        headers: { "content-length": "0" },
      }),
  );
  const reader = await empty.client.newReader(ctx, "bkt", "empty");
  assert.equal(await new Response(reader).text(), "");
});
