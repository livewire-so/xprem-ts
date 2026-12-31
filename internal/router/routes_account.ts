// Port of internal/router/routes_account.go.

import { newDashboardOnlyMiddleware } from "../middleware/auth_middleware.ts";
import type { MiddlewareFunc } from "../middleware/http.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

// registerAccountRoutes registers the account-wide half of /api: the signed-in
// account, the edition it is running, and the administration of both. Routes
// naming one app live in routes_app.ts instead.
export function registerAccountRoutes(
  apiSubrouter: MuxRouter,
  container: AppContainer,
  adminOnly: MiddlewareFunc,
): void {
  const accountSubrouter = apiSubrouter.newRoute().subrouter();
  accountSubrouter.use(newDashboardOnlyMiddleware());

  accountSubrouter.handleFunc("/settings", container.settingsHandler.getSettingsHandler).methods("GET");
  accountSubrouter.handleFunc("/me", container.usersHandler.getMeHandler).methods("GET");
  accountSubrouter.handleFunc("/me/password", container.usersHandler.changeMyPasswordHandler).methods("PUT");
  accountSubrouter.handleFunc("/license", container.licenseHandler.getLicenseHandler).methods("GET");
  accountSubrouter.handleFunc("/license/check", adminOnly(container.licenseHandler.checkLicenseHandler)).methods("POST");
  accountSubrouter.handleFunc("/license", adminOnly(container.licenseHandler.activateLicenseHandler)).methods("PUT");
  accountSubrouter.handleFunc("/license", adminOnly(container.licenseHandler.removeLicenseHandler)).methods("DELETE");
  accountSubrouter.handleFunc("/sso", adminOnly(container.ssoHandler.getConfigHandler)).methods("GET");
  accountSubrouter.handleFunc("/sso", adminOnly(container.ssoHandler.saveConfigHandler)).methods("PUT");
  accountSubrouter.handleFunc("/sso", adminOnly(container.ssoHandler.deleteConfigHandler)).methods("DELETE");
  accountSubrouter.handleFunc("/users", adminOnly(container.usersHandler.getUsersHandler)).methods("GET");
  accountSubrouter.handleFunc("/users", adminOnly(container.usersHandler.createUserHandler)).methods("POST");
  accountSubrouter.handleFunc("/users/{USER_ID}/password", adminOnly(container.usersHandler.resetUserPasswordHandler)).methods("PUT");
  accountSubrouter.handleFunc("/users/{USER_ID}", adminOnly(container.usersHandler.updateUserHandler)).methods("PATCH");
  accountSubrouter.handleFunc("/users/{USER_ID}", adminOnly(container.usersHandler.deleteUserHandler)).methods("DELETE");
  accountSubrouter.handleFunc("/audit/events", adminOnly(container.auditHandler.listAuditLogsHandler)).methods("GET");
  accountSubrouter.handleFunc("/roles", adminOnly(container.rbacHandler.listRolesHandler)).methods("GET");
  accountSubrouter.handleFunc("/roles", adminOnly(container.rbacHandler.createRoleHandler)).methods("POST");
  accountSubrouter.handleFunc("/roles/{ROLE_ID}", adminOnly(container.rbacHandler.updateRoleHandler)).methods("PUT");
  accountSubrouter.handleFunc("/roles/{ROLE_ID}", adminOnly(container.rbacHandler.deleteRoleHandler)).methods("DELETE");
  accountSubrouter.handleFunc("/users/{USER_ID}/grants", adminOnly(container.rbacHandler.getUserGrantsHandler)).methods("GET");
  accountSubrouter.handleFunc("/users/{USER_ID}/grants", adminOnly(container.rbacHandler.setUserGrantsHandler)).methods("PUT");
  accountSubrouter.handleFunc("/users/grants/summary", adminOnly(container.rbacHandler.getGrantSummaryHandler)).methods("GET");
  accountSubrouter.handleFunc("/me/permissions", container.rbacHandler.getMyPermissionsHandler).methods("GET");
  accountSubrouter.handleFunc("/apps", container.appHandler.getAppsHandler).methods("GET");
  accountSubrouter.handleFunc("/apps", adminOnly(container.appHandler.createAppHandler)).methods("POST");
  accountSubrouter.handleFunc("/expo-import/apps", adminOnly(container.expoImportHandler.listExpoAppsHandler)).methods("GET");
  accountSubrouter.handleFunc("/expo-import/preview", adminOnly(container.expoImportHandler.previewExpoImportHandler)).methods("GET");
  accountSubrouter.handleFunc("/expo-import", adminOnly(container.expoImportHandler.importExpoAppHandler)).methods("POST");
  accountSubrouter.handleFunc("/expo-import/jobs/{JOB_ID}", adminOnly(container.expoImportHandler.getExpoImportJobHandler)).methods("GET");
  accountSubrouter.handleFunc("/expo-import/jobs/{JOB_ID}/cancel", adminOnly(container.expoImportHandler.cancelExpoImportJobHandler)).methods("POST");
  accountSubrouter.handleFunc("/expo-import/apps/{APP_ID}/job", adminOnly(container.expoImportHandler.getExpoImportAppJobHandler)).methods("GET");
}
