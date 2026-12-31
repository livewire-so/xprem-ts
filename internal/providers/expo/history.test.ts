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
  downloadAsset,
  fetchServedManifest,
  fetchUpdateGroups,
  HistoryManifest,
  historyManifestExpoClientConfig,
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
    served.assetRequestHeaders?.["bundle"]?.["x-token"],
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
    new HistoryManifest({ extra: { expoClient: "nope" } }).expoClientConfig(),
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
      err.statusHint === 400 &&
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
    (err: unknown) => err instanceof APIError && err.statusHint === 404,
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
      err.statusHint === 502 &&
      err.message.startsWith("could not reach the Expo API:"),
  );
});
