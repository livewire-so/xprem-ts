// Port of internal/mcptools/write_tools_test.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ErrBranchProtected } from "../repository/errors.ts";
import { errActiveRolloutBlocksPublish } from "../services/deployment_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { Update } from "../types/types.ts";
import { GetCertificateInput, getCertificateHandler } from "./get_certificate.ts";
import {
  CreateBranchInput,
  DeleteBranchInput,
  branchCreateAccess,
  createBranchHandler,
  deleteBranchHandler,
} from "./manage_branches.ts";
import {
  CreateChannelInput,
  DeleteChannelInput,
  createChannelHandler,
  deleteChannelHandler,
} from "./manage_channels.ts";
import { Access, fallbackAdminOnly } from "./principal.ts";
import {
  RepublishInput,
  RollbackInput,
  publishAccess,
  publishedUpdate,
  republishHandler,
  rollbackHandler,
} from "./publish_updates.ts";
import {
  FakeWriteServices,
  callToolRequestFor,
  registeredTools,
  testCtx,
  writeDeps,
  writePrincipal,
} from "./test_helpers.ts";

// Every write tool must go through Deps.Authorize with the permission its
// route twin declares, and must refuse when it denies.
test("writeToolsAuthorize", async () => {
  const req = callToolRequestFor(writePrincipal);
  const calls: Record<
    string,
    { perm: string; call: (deps: ReturnType<typeof writeDeps>[0], r: typeof req) => Promise<unknown> }
  > = {
    create_branch: {
      perm: "branch:create",
      call: (deps, r) =>
        createBranchHandler(deps)(
          testCtx,
          r,
          new CreateBranchInput({ appId: "app-1", branch: "new" }),
        ),
    },
    delete_branch: {
      perm: "branch:delete",
      call: (deps, r) =>
        deleteBranchHandler(deps)(
          testCtx,
          r,
          new DeleteBranchInput({ appId: "app-1", branch: "main" }),
        ),
    },
    create_channel: {
      perm: "channel:create",
      call: (deps, r) =>
        createChannelHandler(deps)(
          testCtx,
          r,
          new CreateChannelInput({ appId: "app-1", channel: "prod" }),
        ),
    },
    delete_channel: {
      perm: "channel:delete",
      call: (deps, r) =>
        deleteChannelHandler(deps)(
          testCtx,
          r,
          new DeleteChannelInput({ appId: "app-1", channel: "prod" }),
        ),
    },
    rollback_branch: {
      perm: "update:publish",
      call: (deps, r) =>
        rollbackHandler(deps)(
          testCtx,
          r,
          new RollbackInput({
            appId: "app-1",
            branch: "main",
            runtimeVersion: "1.0.0",
            message: "bad update",
          }),
        ),
    },
    republish_update: {
      perm: "update:publish",
      call: (deps, r) =>
        republishHandler(deps)(
          testCtx,
          r,
          new RepublishInput({
            appId: "app-1",
            branch: "main",
            runtimeVersion: "1.0.0",
            updateId: "12",
          }),
        ),
    },
  };

  for (const [name, tc] of Object.entries(calls)) {
    const [deps] = writeDeps();
    let seen: Access | null = null as Access | null;
    deps.authorize = async (_ctx, _principal, appId, access) => {
      seen = access;
      if (appId !== "app-1") {
        throw new PortError("wrong app");
      }
    };
    await tc.call(deps, req);
    assert.equal(seen?.perm, tc.perm, name);
    assert.equal(seen?.fallback, fallbackAdminOnly, name);

    const [denied] = writeDeps();
    denied.authorize = async () => {
      throw new PortError("permission denied");
    };
    await assert.rejects(tc.call(denied, req), /permission denied/, name);

    // No principal on the session: refused before authorization is
    // ever consulted.
    const [anonymous] = writeDeps();
    let authorizeCalled = false;
    anonymous.authorize = async () => {
      authorizeCalled = true;
    };
    await assert.rejects(
      tc.call(anonymous, callToolRequestFor(null)),
      /no authenticated account/,
      name,
    );
    assert.equal(authorizeCalled, false, name);

    // An unwired authorize decision denies; it never allows.
    const [unwired] = writeDeps();
    unwired.authorize = null;
    await assert.rejects(tc.call(unwired, req), /app not found/, name);
  }
});

// The services resolve their audit actor from the context, so every write
// tool must hand them a context carrying the principal; otherwise the audit
// log records the mutation with an empty actor.
test("writeToolsPassPrincipalForAudit", async () => {
  const req = callToolRequestFor(writePrincipal);
  const assertActor = (serviceCtx: ServiceContext | null) => {
    assert.equal(serviceCtx?.principal?.userId, "user-1");
  };

  {
    const [deps] = writeDeps();
    let seen: ServiceContext | null = null;
    deps.branchWriter = {
      async createBranch() {
        return 1n;
      },
      async deleteBranch(ctx) {
        seen = ctx;
      },
    };
    await deleteBranchHandler(deps)(
      testCtx,
      req,
      new DeleteBranchInput({ appId: "app-1", branch: "main" }),
    );
    assertActor(seen);
  }
  {
    const [deps] = writeDeps();
    let seen: ServiceContext | null = null;
    const fake = new FakeWriteServices();
    deps.deployments = {
      async createRollback(ctx, appId, platform, commitHash, rv, branch, msg) {
        seen = ctx;
        return fake.createRollback(ctx, appId, platform, commitHash, rv, branch, msg);
      },
      republishUpdateById: fake.republishUpdateById.bind(fake),
      republishPublishGroup: fake.republishPublishGroup.bind(fake),
    };
    await rollbackHandler(deps)(
      testCtx,
      req,
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        message: "bad update",
        platform: "ios",
      }),
    );
    assertActor(seen);
  }
  {
    const [deps] = writeDeps();
    let seen: ServiceContext | null = null;
    deps.certificates = {
      async retrieveAppCertificate(ctx) {
        seen = ctx;
        return "-----BEGIN CERTIFICATE-----";
      },
    };
    await getCertificateHandler(deps)(
      testCtx,
      req,
      new GetCertificateInput({ appId: "app-1" }),
    );
    assertActor(seen);
  }
});

test("deleteBranchSurfacesProtection", async () => {
  const [deps, fake] = writeDeps();
  fake.deleteBranchErr = new ErrBranchProtected({ branchName: "main" });
  await assert.rejects(
    deleteBranchHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new DeleteBranchInput({ appId: "app-1", branch: "main" }),
    ),
    /protected/,
  );
});

test("deleteBranchMasksUnexpectedErrors", async () => {
  const [deps, fake] = writeDeps();
  fake.deleteBranchErr = new Error("connection refused: 10.0.0.5:5432");
  await assert.rejects(
    deleteBranchHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new DeleteBranchInput({ appId: "app-1", branch: "main" }),
    ),
    (err: Error) => !err.message.includes("10.0.0.5"),
  );
});

test("rollbackBothPlatforms", async () => {
  const [deps, fake] = writeDeps();
  const output = await rollbackHandler(deps)(
    testCtx,
    callToolRequestFor(writePrincipal),
    new RollbackInput({
      appId: "app-1",
      branch: "main",
      runtimeVersion: "1.0.0",
      message: "bad update",
    }),
  );
  assert.equal(fake.rollbacks.length, 2);
  assert.equal(output.updates?.length, 2);

  // A rollback needs a reason, and a bogus platform is refused.
  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
      }),
    ),
    /message is required/,
  );
  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        message: "x",
        platform: "windows",
      }),
    ),
    /platform must be ios or android/,
  );
});

// An unknown branch or runtime version must be named, not turned into an
// opaque internal error by the not-null constraint on the insert.
test("publishToolsRefuseUnknownTarget", async () => {
  const [deps, fake] = writeDeps();
  const req = callToolRequestFor(writePrincipal);

  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      req,
      new RollbackInput({
        appId: "app-1",
        branch: "branch-id-1",
        runtimeVersion: "1.0.0",
        message: "oops",
      }),
    ),
    /no branch named/,
  );
  assert.equal(fake.rollbacks.length, 0);

  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      req,
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "9.9.9",
        message: "oops",
      }),
    ),
    /no runtime version/,
  );

  await assert.rejects(
    republishHandler(deps)(
      testCtx,
      req,
      new RepublishInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "9.9.9",
        updateId: "12",
      }),
    ),
    /no runtime version/,
  );
});

// A partial rollback must name what was rolled back and what to retry, and
// must not leak the underlying failure: the SDK drops the structured output of
// a failing call, so the message is all the caller gets.
test("rollbackPartialFailureMessage", async () => {
  const [deps] = writeDeps();
  let calls = 0;
  const fake = new FakeWriteServices();
  deps.deployments = {
    async createRollback(_ctx, _appId, platform, _hash, rv, branch) {
      calls++;
      if (calls > 1) {
        throw new Error(
          "failed to insert rollback update into database: dial tcp 10.0.0.5:5432: connect: connection refused",
        );
      }
      return new Update({ branch, runtimeVersion: rv, updateId: "1" });
    },
    republishUpdateById: fake.republishUpdateById.bind(fake),
    republishPublishGroup: fake.republishPublishGroup.bind(fake),
  };
  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        message: "bad update",
      }),
    ),
    (err: Error) =>
      err.message.includes("rolled back ios") &&
      err.message.includes("android failed") &&
      err.message.includes("platform=android") &&
      !err.message.includes("10.0.0.5"),
  );
});

// The publish tools validate their inputs like their route twins, so a mistake
// reads as a mistake instead of an infrastructure retry.
test("publishToolsValidateInputs", async () => {
  const [deps] = writeDeps();
  const req = callToolRequestFor(writePrincipal);

  // A UUID in updateId (get_updates also returns updateUUID) is named.
  await assert.rejects(
    republishHandler(deps)(
      testCtx,
      req,
      new RepublishInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        updateId: "11111111-1111-1111-1111-111111111111",
      }),
    ),
    /numeric/,
  );

  // Control characters and oversized messages are refused, like the route.
  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      req,
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        message: "bad\x00update",
      }),
    ),
  );
  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      req,
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        message: "x".repeat(4096),
      }),
    ),
  );
});

// Publish outputs carry an RFC3339 timestamp, not the Unix-nanosecond integer
// types.Update holds internally.
test("publishOutputTimestamp", async () => {
  const [deps] = writeDeps();
  const output = await rollbackHandler(deps)(
    testCtx,
    callToolRequestFor(writePrincipal),
    new RollbackInput({
      appId: "app-1",
      branch: "main",
      runtimeVersion: "1.0.0",
      message: "bad update",
      platform: "ios",
    }),
  );
  assert.equal(output.updates?.length, 1);
  assert.equal(output.updates?.[0].platform, "ios");
  assert.match(
    output.updates?.[0].createdAt ?? "",
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
  );
});

test("rollbackRefusesDuringActiveRollout", async () => {
  const [deps, fake] = writeDeps();
  fake.rollbackErr = errActiveRolloutBlocksPublish;
  await assert.rejects(
    rollbackHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new RollbackInput({
        appId: "app-1",
        branch: "main",
        runtimeVersion: "1.0.0",
        message: "bad update",
      }),
    ),
    /rollout/,
  );
});

test("republishModes", async () => {
  const req = callToolRequestFor(writePrincipal);
  const [deps, fake] = writeDeps();

  // Group mode mints a new publish group.
  const output = await republishHandler(deps)(
    testCtx,
    req,
    new RepublishInput({
      appId: "app-1",
      branch: "main",
      runtimeVersion: "1.0.0",
      publishGroup: "11111111-1111-1111-1111-111111111111",
    }),
  );
  assert.equal(output.publishGroup, "new-group");
  assert.equal(output.updates?.length, 2);
  assert.notEqual(fake.republishedGroup, "");

  // Both or neither is refused, and a non-UUID group too.
  for (const input of [
    new RepublishInput({
      appId: "app-1",
      branch: "main",
      runtimeVersion: "1.0.0",
    }),
    new RepublishInput({
      appId: "app-1",
      branch: "main",
      runtimeVersion: "1.0.0",
      updateId: "12",
      publishGroup: "11111111-1111-1111-1111-111111111111",
    }),
    new RepublishInput({
      appId: "app-1",
      branch: "main",
      runtimeVersion: "1.0.0",
      publishGroup: "not-a-uuid",
    }),
  ]) {
    await assert.rejects(republishHandler(deps)(testCtx, req, input));
  }
});

// The write tools must not claim to be read-only, and the destructive ones
// must say so: clients build their human-approval prompts on these hints.
test("writeToolAnnotations", async () => {
  const [deps] = writeDeps();
  deps.canUseSomewhere = async () => true;
  const server = await registeredTools(deps, writePrincipal);

  const destructive: Record<string, boolean> = {
    delete_branch: true,
    delete_channel: true,
    rollback_branch: true,
    create_branch: false,
    create_channel: false,
    republish_update: false,
  };
  for (const [name, wantDestructive] of Object.entries(destructive)) {
    const annotations = server.tools.get(name)?.tool.annotations;
    assert.ok(annotations, `${name} is not registered`);
    assert.equal(annotations["readOnlyHint"], false, name);
    assert.equal(annotations["destructiveHint"], wantDestructive, name);
  }
  // Every read tool declares itself read-only.
  for (const name of [
    "whoami",
    "get_apps",
    "get_branches",
    "get_runtime_versions",
    "get_channels",
    "get_channel_rollouts",
    "get_updates",
    "get_update_rollout",
    "get_update_patches",
    "get_certificate",
    "get_server_config",
  ]) {
    const annotations = server.tools.get(name)?.tool.annotations;
    assert.ok(annotations, `${name} is not registered`);
    assert.equal(annotations["readOnlyHint"], true, name);
  }
});

// writeError returns only the actionable node's message: a wrapper whose
// message embeds internal context must not be echoed whole.
test("writeErrorExtractsActionableMessage", async () => {
  const [deps, fake] = writeDeps();
  fake.deleteBranchErr = new PortError(
    "delete branch: dial tcp 10.0.0.1:5432: branch is protected",
    { causes: [new ErrBranchProtected({ branchName: "main" })] },
  );
  await assert.rejects(
    deleteBranchHandler(deps)(
      testCtx,
      callToolRequestFor(writePrincipal),
      new DeleteBranchInput({ appId: "app-1", branch: "main" }),
    ),
    (err: Error) =>
      err instanceof PortError &&
      err.message ===
        'cannot delete branch "main" because it is protected. Remove its protection first.',
  );
});

// A negative createdAt floors into the previous second, as Go's
// time.Unix(0, nanos).Format(time.RFC3339) does.
test("publishedUpdateNegativeCreatedAt", () => {
  assert.equal(
    publishedUpdate(new Update({ createdAt: -1n }), "ios").createdAt,
    "1969-12-31T23:59:59Z",
  );
  assert.equal(
    publishedUpdate(new Update({ createdAt: -1000000000n }), "ios").createdAt,
    "1969-12-31T23:59:59Z",
  );
  assert.equal(
    publishedUpdate(new Update({ createdAt: -1000000001n }), "ios").createdAt,
    "1969-12-31T23:59:58Z",
  );
});

// The shared Access instances are frozen: no session or decision function
// can rewrite a gate for the others.
test("sharedAccessFrozen", () => {
  for (const access of [branchCreateAccess, publishAccess]) {
    assert.equal(Object.isFrozen(access), true);
    assert.throws(() => {
      (access as { perm: string }).perm = "branch:delete";
    }, TypeError);
  }
});
