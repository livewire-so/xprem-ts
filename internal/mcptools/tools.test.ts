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
  ToolOutputValidationError,
  validateToolArguments,
  validateToolOutput,
} from "./register.ts";
import { RuntimeVersionWithStats } from "../types/types.ts";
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
      { signal: new AbortController().signal },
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
  // The SDK's applySchema map round-trip: keys alphabetical at every
  // level in both the structured content and its text twin.
  assert.deepEqual(Object.keys(result.structuredContent.branches[0]), [
    "branchId",
    "branchName",
    "createdAt",
    "protected",
    "releaseChannel",
  ]);
  assert.equal(
    result.content[0].text,
    '{"branches":[{"branchId":"branch-id-1","branchName":"main","createdAt":null,"protected":false,"releaseChannel":null},{"branchId":"branch-id-2","branchName":"staging","createdAt":null,"protected":false,"releaseChannel":null}]}',
  );
});

// Validation order is properties type, then additional, then required;
// multi-name errors render as Go's %q slice (["a" "b"]), type errors render
// the value as Go's %v, and prototype names are ordinary additional
// properties.
test("validationOrderAndRendering", async () => {
  const deps = readDeps();
  deps.canUseSomewhere = async () => true;
  const server = await registeredTools(deps, makePrincipal());
  const errorText = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const entry = server.tools.get(name);
    assert.ok(entry, name);
    const result = (await entry.handler(
      { signal: new AbortController().signal },
      callToolRequestFor(makePrincipal(), args, name),
    )) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(result.isError, true, name);
    return result.content[0].text;
  };

  // Type beats additional; additional beats required.
  assert.match(
    await errorText("get_branches", { appId: 42, bogus: 1 }),
    /type: 42 has type "integer", want "string"$/,
  );
  assert.equal(
    await errorText("get_branches", { bogus: 1, also: 2 }),
    'validating "arguments": validating root: unexpected additional properties ["also" "bogus"]',
  );
  assert.equal(
    await errorText("create_branch", {}),
    'validating "arguments": validating root: required: missing properties: ["appId" "branch"]',
  );
  // Prototype names do not satisfy or bypass the schema.
  assert.match(
    await errorText("get_branches", { appId: "app-1", constructor: 1 }),
    /unexpected additional properties \["constructor"\]$/,
  );
  assert.match(
    await errorText("get_branches", { toString: "app-1" }),
    /unexpected additional properties \["toString"\]$/,
  );
  // Go %v rendering of the offending value.
  assert.match(
    await errorText("get_branches", { appId: { b: 1, a: "x" } }),
    /type: map\[a:x b:1\] has type "object", want "string"$/,
  );
  assert.match(
    await errorText("get_branches", { appId: [1, "a", null] }),
    /type: \[1 a <nil>\] has type "array", want "string"$/,
  );
  assert.match(
    await errorText("get_branches", { appId: null }),
    /type: <nil> has type "null", want "string"$/,
  );
  // Additional-property reflection is capped at 8 keys.
  const many: Record<string, unknown> = { appId: "app-1" };
  for (let i = 0; i < 10; i++) many["k" + i] = i;
  assert.match(
    await errorText("get_branches", many),
    /unexpected additional properties \["k0" "k1" "k2" "k3" "k4" "k5" "k6" "k7" …\]$/,
  );
});

// A type array (["null","string"]) admits any listed type; the error
// names them the way jsonschema-go does. Output-schema failure is a
// masked internal error, not a PortError.
test("typeArrayAndOutputValidation", () => {
  const schema = {
    type: "object",
    properties: { branchId: { type: ["null", "string"] } },
    required: ["branchId"],
    additionalProperties: false,
  };
  validateToolArguments(schema, { branchId: null });
  validateToolArguments(schema, { branchId: "b-1" });
  assert.throws(
    () => validateToolArguments(schema, { branchId: 42 }),
    (err: Error) =>
      err instanceof PortError &&
      err.message.endsWith(
        'type: 42 has type "integer", want one of "null, string"',
      ),
  );
  validateToolOutput(schema, { branchId: null });
  assert.throws(
    () => validateToolOutput(schema, { branchId: 42 }),
    (err: Error) =>
      err instanceof ToolOutputValidationError &&
      err.message.startsWith("tool output does not match its output schema:"),
  );
});

// Descriptor bytes keep Go's Tool marshal order and the schema's
// MarshalJSON order (type, properties in field order, required,
// additionalProperties).
test("descriptorByteOrder", async () => {
  const deps = readDeps();
  deps.canUseSomewhere = async () => true;
  const server = await registeredTools(deps, makePrincipal());
  const entry = server.tools.get("get_branches");
  assert.ok(entry);
  assert.deepEqual(Object.keys(entry.tool), [
    "annotations",
    "description",
    "inputSchema",
    "name",
    "outputSchema",
    "title",
  ]);
  assert.equal(
    JSON.stringify(entry.tool.inputSchema),
    '{"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"name":{"type":"string","description":"exact branch name, to fetch a single branch"}},"required":["appId"],"additionalProperties":false}',
  );
});

// An int64 beyond 2^53 round-trips through float64 identically in the
// structured content and the text twin.
test("int64RoundTrip", async () => {
  const deps = readDeps();
  deps.branches = {
    async getBranches() {
      return [];
    },
    async getRuntimeVersionsWithUpdateStats() {
      return [
        new RuntimeVersionWithStats({
          runtimeVersion: "1.0.0",
          numberOfUpdates: 9007199254740993n,
        }),
      ];
    },
  };
  const server = await registeredTools(deps, makePrincipal());
  const entry = server.tools.get("get_runtime_versions");
  assert.ok(entry);
  const result = (await entry.handler(
    { signal: new AbortController().signal },
    callToolRequestFor(
      makePrincipal(),
      { appId: "app-1", branch: "main" },
      "get_runtime_versions",
    ),
  )) as {
    content: Array<{ text: string }>;
    structuredContent: {
      runtimeVersions: Array<{ numberOfUpdates: number }>;
    };
    isError?: boolean;
  };
  assert.equal(result.isError, undefined);
  assert.equal(
    result.structuredContent.runtimeVersions[0].numberOfUpdates,
    9007199254740992,
  );
  assert.match(result.content[0].text, /"numberOfUpdates":9007199254740992/);
});

// A malformed principal registers no tools at all: empty email, a NaN
// sessionVersion, or an empty userId outside the stateless-admin shape
// fails closed at session build.
test("configuratorRejectsMalformedPrincipal", async () => {
  const deps = readDeps();
  deps.canUseSomewhere = async () => true;
  for (const principal of [
    null,
    makePrincipal({ userId: "" }),
    makePrincipal({ userId: "", isAdmin: true, sessionVersion: 3 }),
    makePrincipal({ email: "" }),
    makePrincipal({ sessionVersion: Number.NaN }),
    makePrincipal({ sessionVersion: Number.POSITIVE_INFINITY }),
  ]) {
    const server = await registeredTools(deps, principal);
    assert.equal(server.tools.size, 0, JSON.stringify(principal));
  }
  const server = await registeredTools(deps, makePrincipal());
  assert.ok(server.tools.size > 0);
});

// The stateless deployment's admin principal has no users-table row:
// userId "", isAdmin, sessionVersion 0. That exact shape is accepted
// (principal.ts), so stateless mode is not locked out of every tool.
test("configuratorAcceptsStatelessAdminPrincipal", async () => {
  const deps = readDeps();
  deps.canUseSomewhere = async () => true;
  const server = await registeredTools(
    deps,
    makePrincipal({ userId: "", isAdmin: true, sessionVersion: 0 }),
  );
  assert.ok(server.tools.size > 0);
});

// A value the schema admits but Go's decoder rejects (int64 overflow)
// surfaces the decoder's Go unmarshal message, capped.
test("decodeFailureMessage", async () => {
  const deps = readDeps();
  const server = await registeredTools(deps, makePrincipal());
  const entry = server.tools.get("get_updates");
  assert.ok(entry);
  const result = (await entry.handler(
    { signal: new AbortController().signal },
    callToolRequestFor(
      makePrincipal(),
      { appId: "app-1", limit: 1e30 },
      "get_updates",
    ),
  )) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(result.isError, true);
  assert.match(
    result.content[0].text,
    /^json: cannot unmarshal number 1e\+30 into Go struct field GetUpdatesInput\.limit of type int$/,
  );
});
