// Port of internal/router/routes_publish_test.go at the seams this shard
// declares. The upload-token cases mint a real token through the ported
// bucket/upload.ts mintUploadToken, as the Go test mints through the local
// bucket, so the signature and claims the router reads are exercised.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  localUploadTokenHeader,
  mintUploadToken,
} from "../bucket/upload.ts";
import type { CliAuthService } from "../services/cli_auth_service.ts";
import { CliCredential } from "../services/request_context.ts";
import { newRequestScope } from "../middleware/http.ts";
import {
  actionPublish,
  actionRollback,
  type Action,
  type CliAccessPolicy,
  type CliRequest,
} from "./access_app.ts";
import { PublishGroup } from "./access_publish.ts";
import { MuxRouter } from "./router.ts";
import { serve, setupConfig } from "./test_helpers.ts";

class RecordingPolicy implements CliAccessPolicy {
  requests: CliRequest[] = [];

  async authorize(
    _scope: Parameters<CliAccessPolicy["authorize"]>[0],
    req: CliRequest,
  ): Promise<void> {
    this.requests.push(req);
  }
}

const acceptingCliAuth = {
  async authenticateCliCredential(_scope: unknown, appId: string) {
    return new CliCredential({ appId, keyId: 42n, keyName: "ci" });
  },
} as unknown as CliAuthService;

function publishRouter(policy: RecordingPolicy): {
  router: MuxRouter;
  group: PublishGroup;
} {
  setupConfig({
    BASE_URL: "http://localhost:3000",
    JWT_SECRET: "test-secret",
    DB_URL: "postgres://test",
  });
  const router = new MuxRouter();
  const group = new PublishGroup({
    router: router.pathPrefix("/{APP_ID}").subrouter(),
    cliAuth: acceptingCliAuth,
    apiKeyAccess: policy,
  });
  return { router, group };
}

test("publish routes declare their action", async () => {
  const cases: [string, string, Action][] = [
    ["/requestUploadUrl/{BRANCH}", "/app-1/requestUploadUrl/production", actionPublish],
    ["/markUpdateAsUploaded/{BRANCH}", "/app-1/markUpdateAsUploaded/production", actionPublish],
    ["/rollback/{BRANCH}", "/app-1/rollback/production", actionRollback],
    ["/republish/{BRANCH}", "/app-1/republish/production", actionRollback],
  ];
  for (const [path, requestPath, action] of cases) {
    const policy = new RecordingPolicy();
    const { router, group } = publishRouter(policy);
    group.route(
      "POST",
      path,
      async () => new Response(null, { status: 200 }),
      action,
    );
    const response = await serve(router, "POST", requestPath, {
      Authorization: "Bearer some-token",
    });
    assert.equal(response.status, 200, path);
    assert.equal(policy.requests.length, 1, path);
    assert.equal(policy.requests[0].action, action, path);
    assert.equal(policy.requests[0].branch, "production", path);
  }
});

test("guard refuses a request with no resolved branch", async () => {
  const policy = new RecordingPolicy();
  const { router, group } = publishRouter(policy);
  group.router
    .handle(
      "/publishSomething",
      group.guard(actionPublish, async () => "")(async () => {
        throw new Error("the handler must not run without an authorized branch");
      }),
    )
    .methods("POST");
  const response = await serve(router, "POST", "/app-1/publishSomething", {
    Authorization: "Bearer some-token",
  });
  assert.equal(response.status, 403);
  assert.equal(policy.requests.length, 0);
});

test("publish route declaration is checked at boot", () => {
  const { group } = publishRouter(new RecordingPolicy());
  assert.throws(
    () =>
      group.route(
        "POST",
        "/uploadSomething",
        async () => new Response(null),
        actionPublish,
      ),
    /names no \{BRANCH\}/,
  );
  assert.throws(
    () =>
      group.route(
        "POST",
        "/rollback/{BRANCH}",
        async () => new Response(null),
        "delete",
      ),
    /unknown action delete/,
  );
  assert.throws(
    () =>
      group.uploadTokenRoute(
        "PUT",
        "/uploadLocalFile/{BRANCH}",
        async () => new Response(null),
      ),
    /must be registered with route\(\)/,
  );
});

test("upload token branch resolution", async () => {
  setupConfig({
    BASE_URL: "http://localhost:3000",
    JWT_SECRET: "test-secret",
    DB_URL: "postgres://test",
  });
  const valid = await mintUploadToken({
    appId: "app-1",
    branch: "production",
    key: "app-1/production/1.0.0/1/bundle.js",
  });
  const cases: [string, string, string, string, number][] = [
    ["valid token", "", valid, "production", 200],
    ["query token refused", "?token=" + valid, "", "", 403],
    ["no token", "", "", "", 403],
    ["garbage token", "", "not-a-jwt", "", 403],
  ];
  for (const [name, query, token, branch, status] of cases) {
    const policy = new RecordingPolicy();
    const { router, group } = publishRouter(policy);
    group.uploadTokenRoute(
      "PUT",
      "/uploadLocalFile",
      async () => new Response(null, { status: 200 }),
    );
    const response = await serve(
      router,
      "PUT",
      "/app-1/uploadLocalFile" + query,
      {
        Authorization: "Bearer some-token",
        [localUploadTokenHeader]: token,
      },
    );
    assert.equal(response.status, status, name);
    if (branch === "") {
      assert.equal(policy.requests.length, 0, name);
    } else {
      assert.equal(policy.requests.length, 1, name);
      assert.equal(policy.requests[0].branch, branch, name);
      assert.equal(policy.requests[0].action, actionPublish, name);
    }
  }
  assert.equal(newRequestScope().cliAuth, null);
});
