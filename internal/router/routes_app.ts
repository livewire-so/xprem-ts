// Port of internal/router/routes_app.go.

import { appResolverMiddleware } from "../middleware/app_middleware.ts";
import {
  actionRead,
  adminOnlyAccess,
  anyViewer,
  anyViewerOrToken,
  AppGroup,
  fallbackAdminOnly,
  fallbackAnyMember,
  needsPermission,
  permApiKeysManage,
  permAppDelete,
  permAppRename,
  permBranchCreate,
  permBranchDelete,
  permBranchProtect,
  permCertificateRead,
  permChannelBranchSurfing,
  permChannelCreate,
  permChannelDelete,
  permChannelEditBranch,
  permChannelRolloutManage,
  permIdentityManage,
  permIdentityRead,
  permObserveRead,
  permUpdatePublish,
  permUpdateRolloutManage,
} from "./access_app.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

// registerAppRoutes registers everything scoped to one app under
// /api/apps/{APP_ID}: the app itself, its branches and channels, rollouts,
// updates, API keys, and the enterprise reads on top (device identity and
// the Observe explorer).
export function registerAppRoutes(
  apiSubrouter: MuxRouter,
  container: AppContainer,
): void {
  const appAuthSubrouter = apiSubrouter.pathPrefix("/apps/{APP_ID}").subrouter();
  appAuthSubrouter.use(appResolverMiddleware(container.appRepo));
  appAuthSubrouter.use(container.rbacService.requireAppVisible());

  const app = new AppGroup({
    router: appAuthSubrouter,
    rbacService: container.rbacService,
    apiKeyAccess: container.apiKeyAccessService,
  });

  app.route("GET", "", container.appHandler.getAppHandler, anyViewer());
  app.route("DELETE", "", container.appHandler.deleteAppHandler, needsPermission(permAppDelete, fallbackAdminOnly));
  app.route("PATCH", "/name", container.appHandler.updateAppNameHandler, needsPermission(permAppRename, fallbackAdminOnly));
  app.route("PATCH", "/git-url", container.appHandler.updateAppGitUrlHandler, needsPermission(permAppRename, fallbackAdminOnly));
  app.route("GET", "/certificate", container.appHandler.downloadAppCertificateHandler, needsPermission(permCertificateRead, fallbackAdminOnly));
  app.route("GET", "/signing-keys", container.appHandler.listSigningKeysHandler, anyViewer());
  app.route("POST", "/signing-keys", container.appHandler.addSigningKeyHandler, adminOnlyAccess());
  app.route("DELETE", "/signing-keys/{KEY_ID}", container.appHandler.retireSigningKeyHandler, adminOnlyAccess());
  app.route("GET", "/signing-keys/{KEY_ID}/certificate", container.appHandler.downloadAppCertificateHandler, needsPermission(permCertificateRead, fallbackAdminOnly));
  app.route("GET", "/branches", container.branchHandler.getBranchesHandler, anyViewer());
  app.route("POST", "/branches", container.branchHandler.createBranchHandler, needsPermission(permBranchCreate, fallbackAdminOnly));
  app.route("DELETE", "/branches/{BRANCH}", container.branchHandler.deleteBranchHandler, needsPermission(permBranchDelete, fallbackAdminOnly));
  app.route("PUT", "/branches/{BRANCH}/protection", container.branchProtectionHandler.setBranchProtectionHandler, needsPermission(permBranchProtect, fallbackAdminOnly));
  app.route("GET", "/channels", container.channelHandler.getChannelsHandler, anyViewer());
  app.route("POST", "/channels", container.channelHandler.createChannelHandler, needsPermission(permChannelCreate, fallbackAdminOnly));
  app.route("DELETE", "/channels/{CHANNEL}", container.channelHandler.deleteChannelHandler, needsPermission(permChannelDelete, fallbackAdminOnly));
  app.route("PUT", "/channels/{CHANNEL}/branch-surfing", container.channelHandler.setBranchSurfingHandler, needsPermission(permChannelBranchSurfing, fallbackAdminOnly));
  app.route("POST", "/branch/{BRANCH_ID}/updateChannelBranchMapping", container.branchHandler.updateChannelBranchMappingHandler, needsPermission(permChannelEditBranch, fallbackAdminOnly));
  app.route("POST", "/channels/{CHANNEL}/rollout", container.rolloutHandler.startChannelRolloutHandler, needsPermission(permChannelRolloutManage, fallbackAdminOnly));
  app.route("PATCH", "/channels/{CHANNEL}/rollout", container.rolloutHandler.updateChannelRolloutHandler, needsPermission(permChannelRolloutManage, fallbackAdminOnly));
  app.route("POST", "/channels/{CHANNEL}/rollout/end", container.rolloutHandler.endChannelRolloutHandler, needsPermission(permChannelRolloutManage, fallbackAdminOnly));
  app.route("GET", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/rollout", container.rolloutHandler.getUpdateRolloutHandler, anyViewer());
  app.route("PUT", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/rollout", container.rolloutHandler.setUpdateRolloutPercentageHandler, needsPermission(permUpdateRolloutManage, fallbackAdminOnly));
  app.route("POST", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/rollout/revert", container.rolloutHandler.revertUpdateRolloutHandler, needsPermission(permUpdateRolloutManage, fallbackAdminOnly));
  app.route("GET", "/branch/{BRANCH}/runtimeVersions", container.branchHandler.getRuntimeVersionsHandler, anyViewerOrToken(actionRead));
  app.route("GET", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/updates", container.updateHandler.getUpdatesHandler, anyViewerOrToken(actionRead));
  app.route("GET", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/publish-groups", container.updateHandler.getPublishGroupsHandler, anyViewerOrToken(actionRead));
  app.route("GET", "/updates", container.updateHandler.getUpdateFeedHandler, anyViewer());
  app.route("GET", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/updates/{UPDATE_ID}", container.updateHandler.getUpdateDetailsHandler, anyViewer());
  app.route("GET", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/updates/{UPDATE_ID}/patches", container.bundlePatchHandler.getUpdatePatchesHandler, anyViewer());
  app.route("POST", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/updates/{UPDATE_ID}/patches/recompute", container.bundlePatchHandler.recomputeUpdatePatchesHandler, needsPermission(permUpdatePublish, fallbackAdminOnly));
  app.route("GET", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/updates/{UPDATE_ID}/sourcemap", container.sourcemapHandler.getUpdateSourcemapHandler, anyViewer());
  app.route("POST", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/updates/{UPDATE_ID}/sourcemap/reindex", container.sourcemapHandler.reindexUpdateSourcemapHandler, needsPermission(permUpdatePublish, fallbackAdminOnly));
  app.route("POST", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/rollback", container.updateHandler.createRollbackHandler, needsPermission(permUpdatePublish, fallbackAdminOnly));
  app.route("POST", "/branch/{BRANCH}/runtimeVersion/{RUNTIME_VERSION}/republish", container.updateHandler.republishUpdateHandler, needsPermission(permUpdatePublish, fallbackAdminOnly));
  app.route("GET", "/apiKeys", container.apiKeyHandler.getApiKeysHandler, anyViewer());
  app.route("POST", "/apiKeys", container.apiKeyHandler.createApiKeyHandler, needsPermission(permApiKeysManage, fallbackAdminOnly));
  app.route("DELETE", "/apiKeys/{API_KEY_ID}/revoke", container.apiKeyHandler.revokeApiKeyHandler, needsPermission(permApiKeysManage, fallbackAdminOnly));
  app.route("GET", "/apiKeys/access", container.apiKeyAccessHandler.getApiKeyAccessHandler, anyViewer());
  app.route("PUT", "/apiKeys/{API_KEY_ID}/access", container.apiKeyAccessHandler.setApiKeyAccessHandler, needsPermission(permApiKeysManage, fallbackAdminOnly));
  app.route("GET", "/identity/devices", container.identityHandler.listDevicesHandler, needsPermission(permIdentityRead, fallbackAnyMember));
  app.route("GET", "/identity/devices/{EAS_CLIENT_ID}", container.identityHandler.getDeviceHandler, needsPermission(permIdentityRead, fallbackAnyMember));
  app.route("GET", "/identity/values", container.identityHandler.searchValuesHandler, needsPermission(permIdentityRead, fallbackAnyMember));
  app.route("GET", "/identity/online", container.identityHandler.onlineDevicesHandler, needsPermission(permIdentityRead, fallbackAnyMember));
  app.route("GET", "/identity/schema", container.identityHandler.getSchemaHandler, needsPermission(permIdentityRead, fallbackAnyMember));
  app.route("PUT", "/identity/schema/{KEY}", container.identityHandler.upsertSchemaKeyHandler, needsPermission(permIdentityManage, fallbackAdminOnly));
  app.route("DELETE", "/identity/schema/{KEY}", container.identityHandler.deleteSchemaKeyHandler, needsPermission(permIdentityManage, fallbackAdminOnly));
  app.route("GET", "/identity/update-health", container.identityHandler.updateHealthHandler, anyViewer());
  app.route("GET", "/observe/update-health/history", container.observeHealthHistoryHandler.getUpdateHealthHistoryHandler, anyViewer());
  app.route("GET", "/observe/update-health/segments", container.observeHealthHistoryHandler.getUpdateHealthSegmentsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/overview", container.observeExplorerHandler.getOverviewHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/fleet", container.observeExplorerHandler.getFleetHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/releases", container.observeExplorerHandler.getReleasesHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/check-ins", container.observeExplorerHandler.getCheckInsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/events", container.observeExplorerHandler.getEventsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/logs", container.observeExplorerHandler.getLogsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/breakdown", container.observeExplorerHandler.getBreakdownHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/errors", container.observeExplorerHandler.getErrorsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/updates/{UPDATE_ID}/errors", container.observeExplorerHandler.getUpdateErrorsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/errors/groups/{ERROR_ID}", container.observeExplorerHandler.getErrorDetailsHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/errors/{FINGERPRINT}", container.observeErrorsHandler.getErrorGroupHandler, needsPermission(permObserveRead, fallbackAnyMember));
  app.route("GET", "/observe/conditions", container.observeExplorerHandler.getConditionsHandler, needsPermission(permObserveRead, fallbackAnyMember));
}
