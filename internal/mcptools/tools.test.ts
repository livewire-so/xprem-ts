// Port of internal/mcptools/tools_test.go, plus input-schema validation and
// descriptor cases captured from the Go SDK.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PortError } from "../types/errors.ts";
import { GetBranchesInput, getBranchesHandler } from "./get_branches.ts";
import { GetCertificateInput, getCertificateHandler } from "./get_certificate.ts";
import {
  GetChannelsInput,
  getChannelRolloutsHandler,
  getChannelsHandler,
} from "./get_channels.ts";
import { GetUpdatePatchesInput, getUpdatePatchesHandler } from "./get_update_patches.ts";
import { GetUpdateRolloutInput, getUpdateRolloutHandler } from "./get_update_rollout.ts";
import { GetUpdatesInput, getUpdatesHandler } from "./get_updates.ts";
import { GetRuntimeVersionsInput, getRuntimeVersionsHandler } from "./get_branches.ts";
import { errAppNotFound } from "./principal.ts";
import {
  callToolRequestFor,
  makePrincipal,
  readDeps,
  registeredTools,
  testCtx,
} from "./test_helpers.ts";

// Every app-scoped tool must refuse an invisible app with the 404 answer and
// an empty appId with the guidance message.
test("appScopedToolsRequireVisibleApp", async () => {
  const deps = readDeps();
  deps.visibleApps = async () => [true, new Map([["app-visible", true]])];
  const principal = makePrincipal({ userId: "user-1" });
  const req = callToolRequestFor(principal);

  const calls: Record<string, (appId: string) => Promise<unknown>> = {
    get_branches: (appId) =>
      getBranchesHandler(deps)(testCtx, req, new GetBranchesInput({ appId })),
    get_runtime_versions: (appId) =>
      getRuntimeVersionsHandler(deps)(
        testCtx,
        req,
        new GetRuntimeVersionsInput({ appId, branch: "main" }),
      ),
    get_channels: (appId) =>
      getChannelsHandler(deps)(testCtx, req, new GetChannelsInput({ appId })),
    get_channel_rollouts: (appId) =>
      getChannelRolloutsHandler(deps)(
        testCtx,
        req,
        new GetChannelsInput({ appId }),
      ),
    get_updates: (appId) =>
      getUpdatesHandler(deps)(testCtx, req, new GetUpdatesInput({ appId })),
    get_update_rollout: (appId) =>
      getUpdateRolloutHandler(deps)(
        testCtx,
        req,
        new GetUpdateRolloutInput({
          appId,
          branch: "main",
          runtimeVersion: "1.0.0",
        }),
      ),
    get_update_patches: (appId) =>
      getUpdatePatchesHandler(deps)(
        testCtx,
        req,
        new GetUpdatePatchesInput({ appId, branch: "main", updateId: "2" }),
      ),
  };
  for (const [name, call] of Object.entries(calls)) {
    await call("app-visible");
    await assert.rejects(
      call("app-hidden"),
      (err: Error) => err === errAppNotFound,
      `${name}: invisible app must read as 404`,
    );
    await assert.rejects(
      call(""),
      /appId is required/,
      `${name}: empty appId must guide to get_apps`,
    );
  }
});

// An app id that does not exist must read as not found for every account,
// including an admin and any deployment where roles are not enforced: those
// report restricted=false, so visibility alone cannot answer.
test("appScopedToolsRefuseUnknownApp", async () => {
  const deps = readDeps();
  deps.visibleApps = async () => [false, null];
  const admin = makePrincipal({ userId: "admin-1", isAdmin: true });

  await assert.rejects(
    getBranchesHandler(deps)(
      testCtx,
      callToolRequestFor(admin),
      new GetBranchesInput({ appId: "does-not-exist" }),
    ),
    (err: Error) => err === errAppNotFound,
  );
  await getBranchesHandler(deps)(
    testCtx,
    callToolRequestFor(admin),
    new GetBranchesInput({ appId: "app-1" }),
  );
});

test("getBranchesNameFilter", async () => {
  const deps = readDeps();
  const output = await getBranchesHandler(deps)(
    testCtx,
    callToolRequestFor(makePrincipal({ userId: "user-1" })),
    new GetBranchesInput({ appId: "app-1", name: "MAIN" }),
  );
  assert.equal(output.branches?.length, 1);
  assert.equal(output.branches?.[0].branchName, "main");
});

test("channelLookupById", async () => {
  const deps = readDeps();
  const output = await getChannelsHandler(deps)(
    testCtx,
    callToolRequestFor(makePrincipal({ userId: "user-1" })),
    new GetChannelsInput({ appId: "app-1", id: "channel-id-1" }),
  );
  assert.equal(output.channels?.length, 1);
  assert.equal(output.channels?.[0].releaseChannelName, "production");
});

test("getChannelRolloutsOnlyActive", async () => {
  const deps = readDeps();
  const output = await getChannelRolloutsHandler(deps)(
    testCtx,
    callToolRequestFor(makePrincipal({ userId: "user-1" })),
    new GetChannelsInput({ appId: "app-1" }),
  );
  assert.equal(output.rollouts?.length, 1);
  assert.equal(output.rollouts?.[0].channelName, "production");
  assert.equal(output.rollouts?.[0].rollout.percentage, 25n);
});

test("getUpdatesPagination", async () => {
  const deps = readDeps();
  const req = callToolRequestFor(makePrincipal({ userId: "user-1" }));

  const output = await getUpdatesHandler(deps)(
    testCtx,
    req,
    new GetUpdatesInput({ appId: "app-1", limit: 5n }),
  );
  assert.equal(output.updates?.length, 5);
  assert.notEqual(output.nextCursor, "");
  // The cursor round-trips into the next query.
  await getUpdatesHandler(deps)(
    testCtx,
    req,
    new GetUpdatesInput({ appId: "app-1", limit: 5n, cursor: output.nextCursor }),
  );
  await assert.rejects(
    getUpdatesHandler(deps)(
      testCtx,
      req,
      new GetUpdatesInput({ appId: "app-1", cursor: "not-a-cursor!!" }),
    ),
    /cursor is invalid/,
  );
});

test("getUpdatesLimitClampsAndValidates", async () => {
  const deps = readDeps();
  const req = callToolRequestFor(makePrincipal({ userId: "user-1" }));
  // Limit above the max clamps to 50; the fake returns limit+1 rows.
  const output = await getUpdatesHandler(deps)(
    testCtx,
    req,
    new GetUpdatesInput({ appId: "app-1", limit: 500n }),
  );
  assert.equal(output.updates?.length, 50);
  await assert.rejects(
    getUpdatesHandler(deps)(
      testCtx,
      req,
      new GetUpdatesInput({ appId: "app-1", platform: "windows" }),
    ),
    /platform must be ios or android/,
  );
  await assert.rejects(
    getUpdatesHandler(deps)(
      testCtx,
      req,
      new GetUpdatesInput({ appId: "app-1", from: "yesterday" }),
    ),
    /from and to must be RFC3339/,
  );
});

test("getCertificateAuthorize", async () => {
  const deps = readDeps();
  const principal = makePrincipal({ userId: "user-1" });

  // The deps' Authorize fake denies everything: the tool must refuse.
  await assert.rejects(
    getCertificateHandler(deps)(
      testCtx,
      callToolRequestFor(principal),
      new GetCertificateInput({ appId: "app-1" }),
    ),
    /denied/,
  );

  deps.authorize = async (_ctx, _principal, appId, access) => {
    if (appId !== "app-1" || access.perm !== "certificate:read") {
      throw new PortError("wrong authorization request");
    }
  };
  const output = await getCertificateHandler(deps)(
    testCtx,
    callToolRequestFor(principal),
    new GetCertificateInput({ appId: "app-1" }),
  );
  assert.ok(output.certificatePEM.startsWith("-----BEGIN CERTIFICATE-----"));
});

test("getCertificateUnwiredAuthorizeDenies", async () => {
  const deps = readDeps();
  deps.authorize = null;
  let certificateRead = false;
  deps.certificates = {
    async retrieveAppCertificate() {
      certificateRead = true;
      return "-----BEGIN CERTIFICATE-----";
    },
  };
  await assert.rejects(
    getCertificateHandler(deps)(
      testCtx,
      callToolRequestFor(makePrincipal({ userId: "user-1" })),
      new GetCertificateInput({ appId: "app-1" }),
    ),
    (err: Error) => err === errAppNotFound,
  );
  assert.equal(certificateRead, false);
});

// Input-schema validation mirrors the Go SDK: message text and check order
// golden-captured from the original.
test("inputSchemaValidation", async () => {
  const deps = readDeps();
  deps.canUseSomewhere = async () => true;
  const server = await registeredTools(
    deps,
    makePrincipal({ userId: "user-1" }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const entry = server.tools.get(name);
    assert.ok(entry, name);
    return entry.handler(
      new AbortController().signal,
      callToolRequestFor(makePrincipal({ userId: "user-1" }), args, name),
    );
  };

  const errorText = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const result = (await call(name, args)) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(result.isError, true, name);
    return result.content[0].text;
  };

  assert.equal(
    await errorText("get_branches", {}),
    'validating "arguments": validating root: required: missing properties: ["appId"]',
  );
  assert.equal(
    await errorText("get_branches", { appId: 42 }),
    'validating "arguments": validating root: validating /properties/appId: type: 42 has type "integer", want "string"',
  );
  assert.equal(
    await errorText("get_branches", { appId: "app-1", bogus: true }),
    'validating "arguments": validating root: unexpected additional properties ["bogus"]',
  );
  // Case-variant keys are additional properties, not a folded match: the
  // schema gate runs before Go's case-insensitive decoder ever sees them.
  assert.match(
    await errorText("get_branches", { AppId: "app-1" }),
    /unexpected additional properties \["AppId"\]/,
  );
  assert.match(
    await errorText("get_updates", { appId: "app-1", limit: 2.5 }),
    /validating \/properties\/limit: type: 2\.5 has type "number", want "integer"/,
  );
  assert.match(
    await errorText("get_updates", { appId: "app-1", limit: "5" }),
    /validating \/properties\/limit: type: 5 has type "string", want "integer"/,
  );
  assert.match(
    await errorText("whoami", { bogus: 1 }),
    /unexpected additional properties \["bogus"\]/,
  );

  // A valid call answers structured content plus its JSON text twin.
  const result = (await call("get_branches", { appId: "app-1" })) as {
    content: Array<{ type: string; text: string }>;
    structuredContent: { branches: Array<{ branchName: string }> };
  };
  assert.equal(result.structuredContent.branches[0].branchName, "main");
  assert.equal(
    result.content[0].text,
    '{"branches":[{"branchName":"main","branchId":"branch-id-1","releaseChannel":null,"createdAt":null,"protected":false},{"branchName":"staging","branchId":"branch-id-2","releaseChannel":null,"createdAt":null,"protected":false}]}',
  );
});
