// Test-only container factory for the router shard tests. Every handler
// answers 200 with its own name as the body, so a routing-matrix case can
// assert exactly which handler a request reached.

import { AppConfig } from "../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import type { Handler, RequestScope } from "../middleware/http.ts";
import { newRequestScope } from "../middleware/http.ts";
import type { AppRepository } from "../services/app_service.ts";
import type { CliAuthService } from "../services/cli_auth_service.ts";
import {
  DashboardPrincipal,
  type DashboardAuthService,
} from "../services/dashboard_auth_service.ts";
import { CliCredential } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { decodeRawTargetPath, type MuxRouter } from "./router.ts";
import {
  initDependencies,
  type ApiKeyHandler,
  type AppContainer,
  type AppHandler,
  type AuthHandler,
  type BranchHandler,
  type BranchListHandler,
  type BundlePatchHandler,
  type ChannelHandler,
  type ExpoImportHandler,
  type ExpoProtocolHandler,
  type InitDependenciesDeps,
  type RepublishHandler,
  type RollbackHandler,
  type RolloutHandler,
  type SettingsHandler,
  type UpdateHandler,
  type UploadHandler,
  type UsersHandler,
} from "./wire.ts";

export function setupConfig(env: Record<string, string> = {}): string[] {
  const lines: string[] = [];
  resetConfigForTest();
  initConfigDefaults((key) => env[key] ?? "", {
    logger: {
      printf(format, ...args) {
        lines.push(sprintf(format, ...args));
      },
      fatalf(format, ...args): never {
        throw new Error(sprintf(format, ...args));
      },
    },
  });
  return lines;
}

function namedHandler(name: string): Handler {
  return async (_request, scope) =>
    new Response(name + " vars=" + JSON.stringify(scope.vars), {
      status: 200,
      headers: { "X-Handler": name },
    });
}

function group<T extends object>(name: string, fields: (keyof T)[]): T {
  const out: Record<string, Handler> = {};
  for (const field of fields) {
    out[field as string] = namedHandler(name + "." + String(field));
  }
  return out as T;
}

export function makeContainer(
  overrides: InitDependenciesDeps = {},
): AppContainer {
  const deps: InitDependenciesDeps = {
    authHandler: group<AuthHandler>("authHandler", ["loginHandler", "refreshTokenHandler"]),
    dashboardAuthService: {
      async authenticateSession(_scope: unknown, token: string) {
        if (token === "valid-session") {
          return new DashboardPrincipal({
            userId: "user-1",
            email: "admin@example.com",
            isAdmin: true,
            sessionVersion: 0,
          });
        }
        if (token === "member-session") {
          return new DashboardPrincipal({
            userId: "user-2",
            email: "member@example.com",
            isAdmin: false,
            sessionVersion: 0,
          });
        }
        throw new PortError("invalid token");
      },
    } as unknown as DashboardAuthService,
    cliAuthService: {
      async authenticateCliCredential(
        _scope: unknown,
        appId: string,
        auth: { token: string },
      ) {
        if (auth.token === "keyed-token") {
          return new CliCredential({ appId, keyId: 42n, keyName: "ci" });
        }
        if (auth.token === "stateless-token") {
          return new CliCredential({ appId, keyId: 0n, keyName: "" });
        }
        throw new PortError("invalid credential");
      },
    } as unknown as CliAuthService,
    apiKeyHandler: group<ApiKeyHandler>("apiKeyHandler", [
      "getApiKeysHandler",
      "createApiKeyHandler",
      "revokeApiKeyHandler",
    ]),
    appHandler: group<AppHandler>("appHandler", [
      "getAppsHandler",
      "createAppHandler",
      "getAppHandler",
      "deleteAppHandler",
      "updateAppNameHandler",
      "updateAppGitUrlHandler",
      "downloadAppCertificateHandler",
      "listSigningKeysHandler",
      "addSigningKeyHandler",
      "retireSigningKeyHandler",
    ]),
    appRepo: {
      async getAppById(_signal: AbortSignal, id: string) {
        if (id === "app-1" || id === "my-app") {
          return new AppConfig({ id });
        }
        throw new PortError("app not found");
      },
    } as unknown as AppRepository,
    expoImportHandler: group<ExpoImportHandler>("expoImportHandler", [
      "listExpoAppsHandler",
      "previewExpoImportHandler",
      "importExpoAppHandler",
      "getExpoImportJobHandler",
      "cancelExpoImportJobHandler",
      "getExpoImportAppJobHandler",
    ]),
    branchHandler: group<BranchHandler>("branchHandler", [
      "getBranchesHandler",
      "createBranchHandler",
      "deleteBranchHandler",
      "updateChannelBranchMappingHandler",
      "getRuntimeVersionsHandler",
    ]),
    branchListHandler: group<BranchListHandler>("branchListHandler", ["handleBranchList"]),
    channelHandler: group<ChannelHandler>("channelHandler", [
      "getChannelsHandler",
      "createChannelHandler",
      "deleteChannelHandler",
      "setBranchSurfingHandler",
    ]),
    expoProtocolHandler: group<ExpoProtocolHandler>("expoProtocolHandler", [
      "handleManifest",
      "handleAssets",
    ]),
    rollbackHandler: group<RollbackHandler>("rollbackHandler", ["handleRollback"]),
    rolloutHandler: group<RolloutHandler>("rolloutHandler", [
      "startChannelRolloutHandler",
      "updateChannelRolloutHandler",
      "endChannelRolloutHandler",
      "getUpdateRolloutHandler",
      "setUpdateRolloutPercentageHandler",
      "revertUpdateRolloutHandler",
    ]),
    settingsHandler: group<SettingsHandler>("settingsHandler", ["getSettingsHandler"]),
    updateHandler: group<UpdateHandler>("updateHandler", [
      "getUpdatesHandler",
      "getPublishGroupsHandler",
      "getUpdateFeedHandler",
      "getUpdateDetailsHandler",
      "createRollbackHandler",
      "republishUpdateHandler",
    ]),
    bundlePatchHandler: group<BundlePatchHandler>("bundlePatchHandler", [
      "getUpdatePatchesHandler",
      "recomputeUpdatePatchesHandler",
    ]),
    uploadHandler: group<UploadHandler>("uploadHandler", [
      "requestUploadUrlHandler",
      "markUpdateAsUploadedHandler",
      "requestUploadLocalFileHandler",
    ]),
    republishHandler: group<RepublishHandler>("republishHandler", ["handleRepublish"]),
    usersHandler: group<UsersHandler>("usersHandler", [
      "getMeHandler",
      "changeMyPasswordHandler",
      "getUsersHandler",
      "createUserHandler",
      "resetUserPasswordHandler",
      "updateUserHandler",
      "deleteUserHandler",
    ]),
    geoMiddleware: null,
    // The test container models a single-tenant composition root:
    // app visibility is asserted explicitly through the seam, the
    // way a stateless deployment must. Tests for the no-seam refusal
    // construct FailClosedRbacService directly.
    appVisibility: async () => true,
    ...overrides,
  };
  const [container] = initDependencies(deps);
  return container;
}

export async function serve(
  router: MuxRouter,
  method: string,
  rawTarget: string,
  headers: Record<string, string> = {},
  scopeInit: Partial<RequestScope> = {},
): Promise<Response> {
  const request = new Request("http://test" + (rawTarget.startsWith("/") ? rawTarget : "/" + rawTarget), {
    method,
    headers,
  });
  const { path, rawQuery } = decodeRawTargetPath(request, rawTarget);
  const scope = newRequestScope({
    path,
    rawQuery,
    rawTarget,
    peerAddress: "203.0.113.9:51234",
    getenv: () => "",
    logger: {
      printf() {},
      fatalf(format: string): never {
        throw new Error(format);
      },
    },
    ...scopeInit,
  });
  return router.serve(request, scope);
}
