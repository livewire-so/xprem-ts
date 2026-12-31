// Judge tests for internal/providers/expo/history.ts (no Go _test.go
// twin in this package; behavior derived from history.go).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
  setTestModeForTest,
} from "../../../config/config.ts";
import { neverAbortingSignal } from "./expo.ts";
import { initExpoProvider, type FetchLike } from "./expo_cache.ts";
import {
  decodeAssetRequestHeaders,
  downloadAsset,
  fetchServedManifest,
  fetchUpdateGroups,
  HistoryManifest,
  historyManifestExpoClientConfig,
  readBodyCapped,
  splitMultipart,
} from "./history.ts";
import { APIError } from "./import.ts";

function setup(fetch: FetchLike): void {
  resetConfigForTest();
  initConfigDefaults(() => "");
  setTestModeForTest(true);
  initExpoProvider({ version: "test-version", fetch, logPrintf: () => {} });
}

const manifestJson = JSON.stringify({
  launchAsset: {
    key: "bundle",
    hash: "abc",
    contentType: "application/javascript",
    fileExtension: ".bundle",
    url: "https://assets.example.com/bundle",
  },
  assets: [],
  extra: { expoClient: { name: "app" } },
});

test("fetchServedManifest parses multipart manifest + extensions", async () => {
  const boundary = "----test-boundary";
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="manifest"\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    manifestJson +
    `\r\n--${boundary}\r\n` +
    `Content-Disposition: form-data; name="extensions"\r\n\r\n` +
    JSON.stringify({
      assetRequestHeaders: { bundle: { "x-token": "secret" } },
    }) +
    `\r\n--${boundary}--\r\n`;
  setup(
    async () =>
      new Response(body, {
        status: 200,
        headers: {
          "Content-Type": `multipart/mixed; boundary="${boundary}"`,
        },
      }),
  );
  const served = await fetchServedManifest(
    neverAbortingSignal(),
    "https://u.expo.dev/update/manifest",
  );
  assert.equal(served.manifest.launchAsset.key, "bundle");
  assert.equal(
    served.assetRequestHeaders?.get("bundle")?.get("x-token"),
    "secret",
  );
  assert.deepEqual(served.manifest.expoClientConfig(), { name: "app" });
});

test("fetchServedManifest parses plain JSON and rejects missing part", async () => {
  setup(
    async () =>
      new Response(manifestJson, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  const served = await fetchServedManifest(
    neverAbortingSignal(),
    "https://u.expo.dev/update/manifest",
  );
  assert.equal(served.manifest.launchAsset.hash, "abc");
  assert.equal(served.assetRequestHeaders, null);

  const boundary = "b";
  setup(
    async () =>
      new Response(
        `--${boundary}\r\nContent-Disposition: form-data; name="extensions"\r\n\r\n{}\r\n--${boundary}--\r\n`,
        {
          status: 200,
          headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
        },
      ),
  );
  await assert.rejects(
    fetchServedManifest(neverAbortingSignal(), "https://u.expo.dev/x"),
    /carries no manifest part/,
  );

  setup(
    async () =>
      new Response("gone", { status: 404, statusText: "Not Found" }),
  );
  await assert.rejects(
    fetchServedManifest(neverAbortingSignal(), "https://u.expo.dev/x"),
    /the server answered 404 Not Found/,
  );
});

test("expoClientConfig nil cases", () => {
  assert.equal(historyManifestExpoClientConfig(null), null);
  assert.equal(new HistoryManifest().expoClientConfig(), null);
  assert.equal(
    new HistoryManifest({ extra: new Map([["expoClient", "nope"]]) }).expoClientConfig(),
    null,
  );
});

test("downloadAsset returns bytes and surfaces CDN errors", async () => {
  setup(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
  assert.deepEqual(
    await downloadAsset(neverAbortingSignal(), "https://cdn.example.com/a", {}),
    new Uint8Array([1, 2, 3]),
  );
  setup(
    async () =>
      new Response("no", { status: 403, statusText: "Forbidden" }),
  );
  await assert.rejects(
    downloadAsset(neverAbortingSignal(), "https://cdn.example.com/a", {}),
    /could not download https:\/\/cdn\.example\.com\/a: the CDN answered 403 Forbidden/,
  );
});

test("fetchUpdateGroups clamps limit and maps updates", async () => {
  let seenLimit: unknown = null;
  setup(async (_input, init) => {
    const body = JSON.parse(init?.body ?? "{}") as {
      variables: Record<string, unknown>;
    };
    seenLimit = body.variables["limit"];
    return new Response(
      JSON.stringify({
        data: {
          app: {
            byId: {
              id: "app-1",
              updateGroups: [
                [
                  {
                    id: "u1",
                    group: "g1",
                    message: null,
                    createdAt: "2026-01-01T00:00:00Z",
                    platform: "ios",
                    manifestPermalink: "https://u.expo.dev/update/1",
                    isRollBackToEmbedded: false,
                    gitCommitHash: null,
                    codeSigningInfo: { keyid: "main" },
                    runtime: { id: "r1", version: "1.0.0" },
                    branch: { id: "b1", name: "main" },
                  },
                ],
                [],
              ],
            },
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  const groups = await fetchUpdateGroups(
    neverAbortingSignal(),
    { token: "t", sessionSecret: null },
    "app-1",
    500,
  );
  assert.equal(seenLimit, 50, "limit clamps to the Expo API maximum");
  assert.equal(groups.length, 1, "empty groups are dropped");
  assert.equal(groups[0][0].branchName, "main");
  assert.equal(groups[0][0].codeSigned, true);
  assert.equal(groups[0][0].message, "");
});

test("fetchUpdateGroups maps GraphQL errors and missing project to APIError", async () => {
  setup(
    async () =>
      new Response(JSON.stringify({ errors: [{ message: "denied" }] }), {
        status: 200,
      }),
  );
  await assert.rejects(
    fetchUpdateGroups(
      neverAbortingSignal(),
      { token: "t", sessionSecret: null },
      "app-1",
      10,
    ),
    (err: unknown) =>
      err instanceof APIError &&
      err.statusHint === 400n &&
      err.message === "the Expo API answered: denied",
  );

  setup(
    async () =>
      new Response(
        JSON.stringify({ data: { app: { byId: { id: "" } } } }),
        { status: 200 },
      ),
  );
  await assert.rejects(
    fetchUpdateGroups(
      neverAbortingSignal(),
      { token: "t", sessionSecret: null },
      "app-1",
      10,
    ),
    (err: unknown) => err instanceof APIError && err.statusHint === 404n,
  );

  setup(async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(
    fetchUpdateGroups(
      neverAbortingSignal(),
      { token: "t", sessionSecret: null },
      "app-1",
      10,
    ),
    (err: unknown) =>
      err instanceof APIError &&
      err.statusHint === 502n &&
      err.message.startsWith("could not reach the Expo API:"),
  );
});

test("splitMultipart is line-oriented and rejects an empty boundary", () => {
  const boundary = "bnd";
  // The boundary string inside part content (not on its own line) must
  // not split the part.
  const body = new TextEncoder().encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="manifest"\r\n\r\n` +
      `{"note":"--${boundary} inside"}\r\n` +
      `--${boundary}--\r\n`,
  );
  const parts = splitMultipart(body, boundary);
  assert.equal(parts.length, 1);
  assert.equal(
    new TextDecoder().decode(parts[0].body),
    `{"note":"--${boundary} inside"}`,
  );
  assert.throws(() => splitMultipart(body, ""), /multipart: boundary is empty/);
});

test("fetchServedManifest wraps empty boundary and body read failures", async () => {
  setup(
    async () =>
      new Response("whatever", {
        status: 200,
        headers: { "Content-Type": "multipart/mixed" },
      }),
  );
  await assert.rejects(
    fetchServedManifest(neverAbortingSignal(), "https://u.expo.dev/x"),
    /malformed multipart manifest response: multipart: boundary is empty/,
  );

  setup(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException("timed out", "TimeoutError"));
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  );
  await assert.rejects(
    fetchServedManifest(neverAbortingSignal(), "https://u.expo.dev/x"),
    /could not fetch the update manifest:/,
  );
});

test("assetRequestHeaders values must be strings", async () => {
  assert.equal(decodeAssetRequestHeaders(null), null);
  assert.deepEqual(
    decodeAssetRequestHeaders({ a: { h: "v" } }),
    new Map([["a", new Map([["h", "v"]])]]),
  );
  assert.throws(
    () => decodeAssetRequestHeaders({ a: { h: 42 } }),
    /not a string/,
  );
  assert.throws(() => decodeAssetRequestHeaders({ a: "nope" }), /not an object/);

  const boundary = "bnd";
  const body =
    `--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n` +
    manifestJson +
    `\r\n--${boundary}\r\nContent-Disposition: form-data; name="extensions"\r\n\r\n` +
    JSON.stringify({ assetRequestHeaders: { bundle: { "x-token": 42 } } }) +
    `\r\n--${boundary}--\r\n`;
  setup(
    async () =>
      new Response(body, {
        status: 200,
        headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
      }),
  );
  await assert.rejects(
    fetchServedManifest(neverAbortingSignal(), "https://u.expo.dev/x"),
    /malformed update manifest extensions:/,
  );
});

test("readBodyCapped stops at the cap without draining the body", async () => {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(1024).fill(65));
      if (pulled > 1000) {
        controller.close();
      }
    },
  });
  const data = await readBodyCapped(new Response(stream), 4096);
  assert.equal(data.length, 4096);
  assert.ok(pulled <= 6, `reader must stop at the cap, pulled ${pulled} chunks`);
});

test("fetchUpdateGroups rejects a non-integer limit and bad error message", async () => {
  setup(async () => new Response("{}", { status: 200 }));
  await assert.rejects(
    fetchUpdateGroups(
      neverAbortingSignal(),
      { token: "t", sessionSecret: null },
      "app-1",
      2.5,
    ),
    (err: unknown) => err instanceof APIError && err.statusHint === 400n,
  );
  await assert.rejects(
    fetchUpdateGroups(
      neverAbortingSignal(),
      { token: "t", sessionSecret: null },
      "app-1",
      Number.NaN,
    ),
    (err: unknown) => err instanceof APIError && err.statusHint === 400n,
  );

  setup(
    async () =>
      new Response(JSON.stringify({ errors: [{ message: 42 }] }), {
        status: 200,
      }),
  );
  await assert.rejects(
    fetchUpdateGroups(
      neverAbortingSignal(),
      { token: "t", sessionSecret: null },
      "app-1",
      10,
    ),
    (err: unknown) =>
      err instanceof APIError &&
      err.statusHint === 502n &&
      err.message.startsWith("could not reach the Expo API:"),
  );
});
