// Judge tests for the handlers package port: Go _test.go assertions
// (manifest_params, publish_group_params, branch_list, errors) plus
// golden bytes for framing/headers and fail-closed paths.

import assert from "node:assert/strict";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { FileUploadRequest } from "../bucket/bucket.ts";
import { SurfableBranchList, Update } from "../types/types.ts";
import { PortError } from "../types/errors.ts";
import { handleAssets } from "./assets_handler.ts";
import {
  BranchListHandler,
  branchListErrorResponse,
} from "./branch_list_handler.ts";
import {
  activeRolloutConflictMessage,
  renderCliAuthError,
  renderError,
  renderThrottled,
} from "./errors.ts";
import {
  decodeJsonBody,
  formValues,
  httpError,
  newRequestScope,
  readBodyCapped,
  type RequestScope,
} from "./http_seam.ts";
import {
  ExpoProtocolHandler,
  manifestParams,
  requestedBranch,
  requestedSigningKey,
} from "./manifest_handler.ts";
import { RepublishHandler } from "./republish_handler.ts";
import { RollbackHandler } from "./rollback_handler.ts";
import {
  ExpoAssetResult,
  ExpoProtocolError,
  GroupOperationResult,
  ManifestRequestParams,
  RequestUploadUrlResponse,
  UpdateDecision,
  errActiveRolloutBlocksPublish,
  errCliAccessDenied,
  errNoChangesDetected,
  errPublishGroupNotFound,
} from "./services_seam.ts";
import type {
  ChannelService,
  DeploymentService,
  ExpoProtocolService,
} from "./services_seam.ts";
import {
  UploadHandler,
  parsePublishGroup,
  parsePublishGroupTarget,
  validateUploadFiles,
} from "./upload_handler.ts";
import { setUploadedContentHeaders } from "./uploaded_content.ts";
import { FileUploadItem } from "./services_seam.ts";

function initConfig(env: Record<string, string> = {}): void {
  resetConfigForTest();
  initConfigDefaults((key) => env[key] ?? "", {
    logger: {
      printf: () => {},
      fatalf: (format: string) => {
        throw new Error(format);
      },
    },
  });
}

initConfig({ SKIP_LEGACY_APP_ID_FALLBACK: "true", JWT_SECRET: "test-secret" });

function scope(init?: Partial<RequestScope>): RequestScope {
  return newRequestScope({
    logger: { printf: () => {}, fatalf: (format: string) => { throw new Error(format); } },
    randomBytes: (n) => new Uint8Array(n).fill(7),
    ...init,
  });
}

async function bodyText(response: Response): Promise<string> {
  return await response.text();
}

// --- errors.go / uploaded_content.go ---

test("renderError is problem JSON with Encoder newline and HTML escaping", async () => {
  const response = renderError(scope(), 400, "bad <input> & co");
  assert.equal(response.status, 400);
  assert.equal(
    response.headers.get("content-type"),
    "application/problem+json; charset=utf-8",
  );
  assert.equal(
    await bodyText(response),
    '{"title":"Bad Request","status":400,"detail":"bad \\u003cinput\\u003e \\u0026 co"}\n',
  );
});

test("renderThrottled floors Retry-After at one second, fixed detail", async () => {
  const response = renderThrottled(scope(), 1_500_000_000n);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "1");
  assert.match(await bodyText(response), /Too many attempts\. Try again later\./);
  const longer = renderThrottled(scope(), 61_900_000_000n);
  assert.equal(longer.headers.get("retry-after"), "61");
});

test("renderCliAuthError distinguishes denied, unavailable, invalid", async () => {
  const denied = renderCliAuthError(scope(), errCliAccessDenied);
  assert.equal(denied.status, 403);
  assert.equal(await bodyText(denied), "access denied\n");
  const invalid = renderCliAuthError(scope(), new PortError("nope"));
  assert.equal(invalid.status, 401);
  assert.equal(await bodyText(invalid), "Error validating auth\n");
  assert.equal(
    invalid.headers.get("content-type"),
    "text/plain; charset=utf-8",
  );
  assert.equal(invalid.headers.get("x-content-type-options"), "nosniff");
});

test("httpError preserves preset headers, drops Content-Length", async () => {
  const preset = new Headers({
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Content-Length": "999",
    "X-Custom": "kept",
  });
  const response = httpError("boom", 500, preset);
  assert.equal(
    response.headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );
  assert.equal(response.headers.get("x-custom"), "kept");
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(await bodyText(response), "boom\n");
});

test("setUploadedContentHeaders sets CSP sandbox and nosniff", () => {
  const headers = new Headers();
  setUploadedContentHeaders(headers);
  assert.equal(
    headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );
  assert.equal(headers.get("x-content-type-options"), "nosniff");
});

// --- manifest_params_test.go port ---

const paramsTestAppId = "d3a60200-4574-4781-9734-c174b511fb55";

function validManifestRequest(target = "http://x/manifest"): Request {
  return new Request(target, {
    headers: {
      "expo-app-id": paramsTestAppId,
      "expo-channel-name": "qa",
      "expo-protocol-version": "1",
      "expo-platform": "ios",
      "expo-runtime-version": "3.0.0",
    },
  });
}

test("manifestParams reads every header", () => {
  const request = validManifestRequest();
  request.headers.set("xprem-branch", "pr-482");
  request.headers.set("xprem-surf-blocked", "pr-482@200");
  request.headers.set("EAS-Client-ID", "device-1");
  request.headers.set(
    "expo-current-update-id",
    "11111111-1111-4111-8111-111111111111",
  );
  request.headers.set(
    "expo-embedded-update-id",
    "33333333-3333-4333-8333-333333333333",
  );
  request.headers.set("expo-expect-signature", "true");
  request.headers.set("expo-fatal-error", "boom");
  request.headers.set(
    "Expo-Recent-Failed-Update-Ids",
    '"22222222-2222-4222-8222-222222222222"',
  );
  const params = manifestParams(request, scope(), "req-1");
  assert.equal(params.requestId, "req-1");
  assert.equal(params.appId, paramsTestAppId);
  assert.equal(params.channelName, "qa");
  assert.equal(params.platform, "ios");
  assert.equal(params.runtimeVersion, "3.0.0");
  assert.equal(params.protocolVersion, 1n);
  assert.equal(params.xpremBranch, "pr-482");
  assert.equal(params.surfBlockTokens, "pr-482@200");
  assert.equal(params.clientId, "device-1");
  assert.equal(params.currentUpdateId, "11111111-1111-4111-8111-111111111111");
  assert.equal(params.embeddedUpdateId, "33333333-3333-4333-8333-333333333333");
  assert.equal(params.signingKeyId, "main");
  assert.equal(params.expoFatalError, "boom");
  assert.equal(
    params.recentFailedUpdateIds,
    '"22222222-2222-4222-8222-222222222222"',
  );
});

test("manifestParams leaves absent headers empty, no signature asked", () => {
  const params = manifestParams(validManifestRequest(), scope(), "req-1");
  assert.equal(params.xpremBranch, "");
  assert.equal(params.surfBlockTokens, "");
  assert.equal(params.clientId, "");
  assert.equal(params.signingKeyId, "");
});

test("signing key negotiation fails closed to the original key", () => {
  const cases: Array<[string[], string]> = [
    [["true"], "main"],
    [["sig"], "main"],
    [['sig, keyid="main", alg="rsa-v1_5-sha256"'], "main"],
    [['sig, example="a, b"', 'keyid="next"'], "next"],
    [["1"], "main"],
    [["?1"], "main"],
    [["?0"], "main"],
    [["Sig"], "main"],
    [['keyid="broken'], "main"],
    [['sig, keyid=""'], "main"],
    [["sig, keyid"], "main"],
    [["sig, keyid=next"], "main"],
    [['keyid="next", x="' + "x".repeat(1024) + '"'], "main"],
    [[], ""],
    [[""], ""],
    [['keyid="next"'], "next"],
    [['keyid="a\\"b"'], 'a"b'],
    [["keyid=(\"next\")"], "main"],
  ];
  for (const [header, want] of cases) {
    assert.equal(requestedSigningKey(header), want, JSON.stringify(header));
  }
});

test("manifestParams falls back to the query string", () => {
  const request = new Request(
    "http://x/manifest?platform=android&runtimeVersion=2.0.0",
    {
      headers: {
        "expo-app-id": paramsTestAppId,
        "expo-channel-name": "qa",
        "expo-protocol-version": "1",
      },
    },
  );
  const params = manifestParams(request, scope(), "req-1");
  assert.equal(params.platform, "android");
  assert.equal(params.runtimeVersion, "2.0.0");
});

test("manifestParams rejects with the Go messages", () => {
  const breakers: Array<[string, (h: Headers) => void, string]> = [
    ["no app id", (h) => h.delete("expo-app-id"), "No app id provided"],
    ["no channel", (h) => h.delete("expo-channel-name"), "No channel name provided"],
    ["no protocol", (h) => h.delete("expo-protocol-version"), "Invalid protocol version"],
    ["bad protocol", (h) => h.set("expo-protocol-version", "not-a-number"), "Invalid protocol version"],
    ["unknown platform", (h) => h.set("expo-platform", "blackberry"), "Invalid platform"],
    ["no runtime", (h) => h.delete("expo-runtime-version"), "No runtime version provided"],
  ];
  for (const [name, breakIt, message] of breakers) {
    const request = validManifestRequest();
    breakIt(request.headers);
    assert.throws(
      () => manifestParams(request, scope(), "req-1"),
      (err: unknown) => err instanceof Error && err.message === message,
      name,
    );
  }
});

test("requestedBranch is bounded at 128 bytes", () => {
  const atMax = new Request("http://x/manifest", {
    headers: { "xprem-branch": "b".repeat(128) },
  });
  assert.equal(requestedBranch(atMax).length, 128);
  const over = new Request("http://x/manifest", {
    headers: { "xprem-branch": "b".repeat(129) },
  });
  assert.equal(requestedBranch(over), "");
});

// --- manifest handler ---

function fakeProtocol(
  overrides: Partial<ExpoProtocolService>,
): ExpoProtocolService {
  return {
    resolveUpdateForDevice: async () => new UpdateDecision(),
    resolveAsset: async () => new ExpoAssetResult({ statusCode: 200 }),
    putUpdateInResponse: async () => new Response("update"),
    putRollbackInResponse: async () => new Response("rollback"),
    putNoUpdateAvailableInResponse: async () => new Response("none"),
    putResponse: async () => new Response("raw"),
    putRawResponse: async () => new Response("raw"),
    signContentBytes: async () => "",
    ...overrides,
  };
}

test("handleManifest merges preset CSP under the service response", async () => {
  const handler = new ExpoProtocolHandler(
    fakeProtocol({
      resolveUpdateForDevice: async () =>
        new UpdateDecision({
          update: new Update({ updateId: "42" }),
          branchName: "main",
        }),
      putUpdateInResponse: async () =>
        new Response("signed", {
          headers: { "expo-signature": "sig", vary: "Accept" },
        }),
    }),
  );
  const response = await handler.handleManifest(
    validManifestRequest(),
    scope({ responseHeaders: new Headers({ vary: "Origin" }) }),
  );
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );
  assert.equal(response.headers.get("expo-signature"), "sig");
  assert.equal(response.headers.get("vary"), "Origin, Accept");
  assert.equal(await bodyText(response), "signed");
});

test("handleManifest service error keeps CSP; 5xx reports rejected crash", async () => {
  const checkIns: unknown[] = [];
  const handler = new ExpoProtocolHandler(
    fakeProtocol({
      resolveUpdateForDevice: async () => {
        throw new ExpoProtocolError({
          statusCode: 503,
          messageText: "down",
        });
      },
    }),
  );
  handler.setOnDeviceCheckIn((_ctx, checkIn) => {
    checkIns.push(checkIn);
  });
  const request = validManifestRequest();
  request.headers.set("EAS-Client-ID", "device-1");
  request.headers.set("expo-fatal-error", "boom");
  const response = await handler.handleManifest(request, scope());
  assert.equal(response.status, 503);
  assert.equal(await bodyText(response), "down\n");
  assert.equal(
    response.headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );
  assert.equal(checkIns.length, 1);
  const checkIn = checkIns[0] as { rejected: boolean; fatalError: string };
  assert.equal(checkIn.rejected, true);
  assert.equal(checkIn.fatalError, "boom");
});

test("handleManifest blocked surf carries the verdict header", async () => {
  const handler = new ExpoProtocolHandler(
    fakeProtocol({
      resolveUpdateForDevice: async () =>
        new UpdateDecision({
          update: null,
          branchName: "main",
          blockedSurf: { branchName: "pr-2", token: "tok2" } as never,
        }),
    }),
    {
      newHeaderDictionary: () => {
        const members = new Map<string, string>();
        return {
          set: (k, v) => members.set(k, v),
          encode: () =>
            [...members].map(([k, v]) => `${k}="${v}"`).join(", "),
        };
      },
      setSurfBlocked: (dict, carried, token) =>
        dict.set("xprem-surf-blocked", carried === "" ? token : `${token},${carried}`),
    },
  );
  const request = validManifestRequest();
  request.headers.set("xprem-surf-blocked", "tok1");
  const response = await handler.handleManifest(request, scope());
  assert.equal(
    response.headers.get("expo-server-defined-headers"),
    'xprem-surf-blocked="tok2,tok1"',
  );
});

test("handleManifest without surf seam refuses instead of dropping verdict", async () => {
  const handler = new ExpoProtocolHandler(
    fakeProtocol({
      resolveUpdateForDevice: async () =>
        new UpdateDecision({
          update: new Update({ updateId: "1" }),
          blockedSurf: { branchName: "pr-2", token: "tok" } as never,
        }),
    }),
  );
  const response = await handler.handleManifest(validManifestRequest(), scope());
  assert.equal(response.status, 500);
});

// --- assets handler ---

test("handleAssets redirect, error bytes, uncompressed body", async () => {
  const redirecting = new ExpoProtocolHandler(
    fakeProtocol({
      resolveAsset: async () =>
        new ExpoAssetResult({ redirectToUrl: "https://cdn.example/a?x=1&y=2" }),
    }),
  );
  const request = new Request("http://x/assets?platform=ios", {
    headers: { "expo-app-id": "app-1" },
  });
  const redirect = await handleAssets(redirecting, request, scope());
  assert.equal(redirect.status, 302);
  assert.equal(
    redirect.headers.get("location"),
    "https://cdn.example/a?x=1&y=2",
  );
  assert.equal(
    await bodyText(redirect),
    '<a href="https://cdn.example/a?x=1&amp;y=2">Found</a>.\n',
  );
  assert.equal(
    redirect.headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );

  const failing = new ExpoProtocolHandler(
    fakeProtocol({
      resolveAsset: async () =>
        new ExpoAssetResult({
          statusCode: 404,
          body: new Uint8Array([0xff, 0xfe]),
        }),
    }),
  );
  const failed = await handleAssets(failing, request, scope());
  assert.equal(failed.status, 404);
  assert.deepEqual(
    [...new Uint8Array(await failed.arrayBuffer())],
    [0xff, 0xfe, 0x0a],
  );

  const plain = new ExpoProtocolHandler(
    fakeProtocol({
      resolveAsset: async () =>
        new ExpoAssetResult({
          statusCode: 200,
          body: new TextEncoder().encode("bundle"),
          contentType: "application/javascript",
          uncompressed: true,
          headers: new Map([["x-asset", "1"]]),
        }),
    }),
  );
  const served = await handleAssets(plain, request, scope());
  assert.equal(served.headers.get("x-asset"), "1");
  assert.equal(await bodyText(served), "bundle");
});

test("handleAssets rejects missing app id and bad platform with CSP", async () => {
  const handler = new ExpoProtocolHandler(fakeProtocol({}));
  const noApp = await handleAssets(
    handler,
    new Request("http://x/assets?platform=ios"),
    scope(),
  );
  assert.equal(noApp.status, 400);
  assert.equal(await bodyText(noApp), "No app id provided\n");
  assert.equal(
    noApp.headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );
});

// --- branch list ---

test("branchListErrorResponse mapping", () => {
  assert.deepEqual(
    branchListErrorResponse(
      new ExpoProtocolError({ statusCode: 403, messageText: "no" }),
    ),
    [403, "no"],
  );
  assert.deepEqual(branchListErrorResponse(new Error("x")), [
    500,
    "Internal operational error",
  ]);
});

test("handleBranchList success is private no-store JSON", async () => {
  const channelService = {
    listSurfableBranches: async () => new SurfableBranchList(),
  } as unknown as ChannelService;
  const handler = new BranchListHandler(channelService);
  const request = new Request("http://x/branches?platform=ios", {
    headers: {
      "expo-app-id": "app-1",
      "expo-channel-name": "qa",
      "expo-runtime-version": "3.0.0",
    },
  });
  const response = await handler.handleBranchList(request, scope());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, max-age=0");
  assert.equal(await bodyText(response), '{"branches":null,"total":0}');
});

test("handleBranchList bounds runtime version and platform message", async () => {
  const handler = new BranchListHandler({} as ChannelService);
  const longRuntime = new Request("http://x/branches?platform=ios", {
    headers: {
      "expo-app-id": "app-1",
      "expo-channel-name": "qa",
      "expo-runtime-version": "v".repeat(129),
    },
  });
  const refused = await handler.handleBranchList(longRuntime, scope());
  assert.equal(refused.status, 400);
  assert.equal(await bodyText(refused), "No runtime version provided\n");
  const badPlatform = new Request("http://x/branches?platform=web", {
    headers: {
      "expo-app-id": "app-1",
      "expo-channel-name": "qa",
      "expo-runtime-version": "3.0.0",
    },
  });
  const bad = await handler.handleBranchList(badPlatform, scope());
  assert.equal(
    await bodyText(bad),
    'Invalid platform. Expected "ios" or "android".\n',
  );
});

// --- rollback / republish ---

function fakeDeployment(
  overrides: Partial<DeploymentService>,
): DeploymentService {
  return {
    processUploadedUpdate: async () => "uuid-1",
    requestUploadLocalFile: async () => {},
    requestUploadUrls: async () => new RequestUploadUrlResponse(),
    createRollback: async () => new Update({ updateId: "99" }),
    republishUpdateById: async () => new Update({ updateId: "100" }),
    republishPublishGroup: async () => new GroupOperationResult(),
    republishUpdate: async () => new Update({ updateId: "101" }),
    ...overrides,
  };
}

test("handleRollback success is Encoder JSON; conflict is the CLI message", async () => {
  const handler = new RollbackHandler(fakeDeployment({}));
  const request = new Request(
    "http://x/rollback?platform=ios&runtimeVersion=3.0.0",
  );
  const s = scope({ vars: { APP_ID: "app-1", BRANCH: "main" } });
  const response = await handler.handleRollback(request, s);
  assert.equal(response.status, 200);
  assert.match(await bodyText(response), /"updateId":"99".*\n$/);

  const blocked = new RollbackHandler(
    fakeDeployment({
      createRollback: async () => {
        throw errActiveRolloutBlocksPublish;
      },
    }),
  );
  const conflict = await blocked.handleRollback(request, s);
  assert.equal(conflict.status, 409);
  assert.equal(await bodyText(conflict), activeRolloutConflictMessage + "\n");
});

test("handleRepublish group mode echoes the new group header", async () => {
  initConfig({
    SKIP_LEGACY_APP_ID_FALLBACK: "true",
    JWT_SECRET: "test-secret",
    DB_URL: "postgres://example",
  });
  const handler = new RepublishHandler(
    fakeDeployment({
      republishPublishGroup: async () =>
        new GroupOperationResult({
          publishGroup: "22222222-2222-4222-8222-222222222222",
          updates: [new Update({ updateId: "5" })],
        }),
    }),
  );
  const request = new Request(
    "http://x/republish?runtimeVersion=3.0.0&publishGroup=11111111-1111-4111-8111-111111111111",
  );
  const response = await handler.handleRepublish(
    request,
    scope({ vars: { APP_ID: "app-1", BRANCH: "main" } }),
  );
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("expo-publish-group"),
    "22222222-2222-4222-8222-222222222222",
  );
  assert.match(await bodyText(response), /^\{"publishGroup":.*\}\n$/);

  const both = new Request(
    "http://x/republish?runtimeVersion=3.0.0&publishGroup=11111111-1111-4111-8111-111111111111&platform=ios",
  );
  const refused = await handler.handleRepublish(
    both,
    scope({ vars: { APP_ID: "app-1", BRANCH: "main" } }),
  );
  assert.equal(refused.status, 400);
  initConfig({ SKIP_LEGACY_APP_ID_FALLBACK: "true", JWT_SECRET: "test-secret" });
});

test("handleRepublish group not found is 404 with sentinel message", async () => {
  initConfig({
    SKIP_LEGACY_APP_ID_FALLBACK: "true",
    JWT_SECRET: "test-secret",
    DB_URL: "postgres://example",
  });
  const handler = new RepublishHandler(
    fakeDeployment({
      republishPublishGroup: async () => {
        throw errPublishGroupNotFound;
      },
    }),
  );
  const request = new Request(
    "http://x/republish?runtimeVersion=3.0.0&publishGroup=11111111-1111-4111-8111-111111111111",
  );
  const response = await handler.handleRepublish(
    request,
    scope({ vars: { APP_ID: "app-1", BRANCH: "main" } }),
  );
  assert.equal(response.status, 404);
  initConfig({ SKIP_LEGACY_APP_ID_FALLBACK: "true", JWT_SECRET: "test-secret" });
});

// --- upload ---

test("validateUploadFiles enforces role and md5 key shape", () => {
  const good = new FileUploadItem({
    path: "bundle.js",
    hash: "A".repeat(43),
    key: "0123456789abcdef0123456789abcdef",
    role: "launch",
  });
  validateUploadFiles([good]);
  assert.throws(
    () =>
      validateUploadFiles([
        new FileUploadItem({ ...good, key: "not-md5" }),
      ]),
    /bundle\.js: invalid key: must be md5 hex/,
  );
  assert.throws(
    () =>
      validateUploadFiles([new FileUploadItem({ ...good, role: "weird" })]),
    /unknown role "weird"/,
  );
});

test("parsePublishGroup ignores stateless, normalizes in DB mode", () => {
  const request = new Request(
    "http://x/upload?publishGroup=11111111-1111-4111-8111-111111111111",
  );
  assert.equal(parsePublishGroup(request, scope()), null);
  assert.throws(
    () => parsePublishGroupTarget(request, scope()),
    /publish groups require the database control plane/,
  );
  initConfig({
    SKIP_LEGACY_APP_ID_FALLBACK: "true",
    JWT_SECRET: "test-secret",
    DB_URL: "postgres://example",
  });
  const upper = new Request(
    "http://x/upload?publishGroup=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
  );
  assert.equal(
    parsePublishGroup(upper, scope()),
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  );
  const bad = new Request("http://x/upload?publishGroup=nope");
  assert.throws(
    () => parsePublishGroup(bad, scope()),
    /invalid publishGroup: must be a UUID/,
  );
  initConfig({ SKIP_LEGACY_APP_ID_FALLBACK: "true", JWT_SECRET: "test-secret" });
});

test("markUpdateAsUploaded success omits empty updateUUID", async () => {
  const handler = new UploadHandler(
    fakeDeployment({ processUploadedUpdate: async () => "" }),
  );
  const request = new Request(
    "http://x/mark?platform=ios&runtimeVersion=3.0.0&updateId=42",
  );
  const response = await handler.markUpdateAsUploadedHandler(
    request,
    scope({ vars: { APP_ID: "app-1", BRANCH: "main" } }),
  );
  assert.equal(response.status, 200);
  assert.equal(await bodyText(response), "{}\n");
});

test("requestUploadUrl 406 no-changes shape and success echo", async () => {
  const files = JSON.stringify({
    files: [
      {
        path: "bundle.js",
        hash: "A".repeat(43),
        key: "0123456789abcdef0123456789abcdef",
        ext: "js",
        role: "launch",
      },
    ],
  });
  const noChanges = new UploadHandler(
    fakeDeployment({
      requestUploadUrls: async () => {
        throw errNoChangesDetected;
      },
    }),
  );
  const request = () =>
    new Request("http://x/upload?runtimeVersion=3.0.0&platform=ios", {
      method: "POST",
      body: files,
      headers: { "content-type": "application/json" },
    });
  const s = () => scope({ vars: { APP_ID: "app-1", BRANCH: "main" } });
  const refused = await noChanges.requestUploadUrlHandler(request(), s());
  assert.equal(refused.status, 406);
  assert.equal(
    await bodyText(refused),
    '{"error":"You have already uploaded this update, no changes detected"}\n',
  );

  const ok = new UploadHandler(
    fakeDeployment({
      requestUploadUrls: async () =>
        new RequestUploadUrlResponse({
          updateId: 123n,
          uploadRequests: [
            new FileUploadRequest({
              requestUploadUrl: "https://up.example/1",
              fileName: "bundle.js",
            }),
          ],
        }),
    }),
  );
  const served = await ok.requestUploadUrlHandler(request(), s());
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("expo-update-id"), "123");
  const text = await bodyText(served);
  assert.match(text, /^\{"updateId":123,"uploadRequests":\[\{.*\}\]\}\n$/);
  assert.ok(!text.includes("rolloutPercentage"));
});

test("requestUploadUrl rollout percentage refused in stateless mode", async () => {
  const handler = new UploadHandler(fakeDeployment({}));
  const request = new Request(
    "http://x/upload?runtimeVersion=3.0.0&platform=ios&rolloutPercentage=50",
    { method: "POST", body: "{}" },
  );
  const response = await handler.requestUploadUrlHandler(
    request,
    scope({ vars: { APP_ID: "app-1", BRANCH: "main" } }),
  );
  assert.equal(response.status, 400);
  assert.equal(
    await bodyText(response),
    "Progressive rollouts require the database control plane\n",
  );
});

test("local upload token judged before the body is read", async () => {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
    },
  });
  const handler = new UploadHandler(fakeDeployment({}));
  const request = new Request("http://x/uploadLocalFile", {
    method: "PUT",
    body: stream,
    headers: {
      "content-type": "multipart/form-data; boundary=abc",
      "local-upload-token": "not-a-token",
    },
    // Node requires duplex for stream bodies.
    duplex: "half",
  } as RequestInit);
  const pullsBefore = pulls;
  const response = await handler.requestUploadLocalFileHandler(
    request,
    scope({ vars: { APP_ID: "app-1" } }),
  );
  assert.equal(response.status, 400);
  assert.equal(await bodyText(response), "Error validating upload token\n");
  assert.ok(pulls <= pullsBefore + 1, `pulls=${pulls}`);
});

// --- body caps / form semantics ---

test("readBodyCapped stops pulling at the cap", async () => {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(100).fill(65));
    },
  });
  const request = new Request("http://x/", {
    method: "POST",
    body: stream,
    duplex: "half",
  } as RequestInit);
  const { bytes, truncated } = await readBodyCapped(request, 250);
  assert.equal(truncated, true);
  assert.equal(bytes.length, 251);
  assert.ok(pulls <= 4, `pulls=${pulls}`);
});

test("decodeJsonBody completes a value inside the cap, refuses past it", async () => {
  const ok = new Request("http://x/", {
    method: "POST",
    body: '{"name":"x"} trailing',
  });
  const value = await decodeJsonBody(ok, 1024, (d) =>
    d.readStruct({ name: "" }, "struct", "struct", [
      { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
    ]),
  );
  assert.equal(value.name, "x");

  const big = new Request("http://x/", {
    method: "POST",
    body: `{"name":"${"x".repeat(5000)}"}`,
  });
  await assert.rejects(
    decodeJsonBody(big, 1024, (d) =>
      d.readStruct({ name: "" }, "struct", "struct", [
        { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
      ]),
    ),
    /http: request body too large/,
  );
});

test("formValues body parameters win over query, cap drops body", async () => {
  const request = new Request("http://x/login?email=query%40x&extra=1", {
    method: "POST",
    body: "email=body%40x&password=pw",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const form = await formValues(request, scope(), 32 * 1024);
  assert.equal(form.get("email")?.[0], "body@x");
  assert.equal(form.get("extra")?.[0], "1");

  const big = new Request("http://x/login?email=query%40x", {
    method: "POST",
    body: `email=${"x".repeat(5000)}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const capped = await formValues(big, scope(), 1024);
  assert.equal(capped.get("email")?.[0], "query@x");
});

test("manifestParams type is the seam params class", () => {
  const params = manifestParams(validManifestRequest(), scope(), "r");
  assert.ok(params instanceof ManifestRequestParams);
});
