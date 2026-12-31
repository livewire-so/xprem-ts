// Port of internal/router/wire.go (AppContainer + InitDependencies).
//
// TODO(port): the composition root's construction graph — database/stateless
// repository selection, bucket/cache/CDN resolution, and the handler
// constructors (the handlers shard has not landed) — is not built
// here. InitDependencies therefore assembles the container from
// injected parts and refuses to boot with a missing MIT part, rather
// than inventing constructors. The
// ee-backed parts (licensing, SSO, RBAC, audit, identity, observe,
// symbolication, API-key restrictions, branch protection, GeoIP) get
// fail-closed clean-room stubs by default (PORTING.md section 12): their
// routes stay registered and answer an explicit not-supported refusal,
// never an allow. Integration replaces the injection with the mirrored
// constructors as those shards land.

import { legacyFallbackAppId } from "../../config/apps.ts";
import { configLogger, getEnv } from "../../config/config.ts";
import type { McpHandler } from "../mcp/handler.ts";
import { renderError } from "../handlers/errors.ts";
import {
  httpError,
  newRequestScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "../middleware/http.ts";
import type { OAuthHandler } from "../oauth/handler.ts";
import type { OAuthService } from "../oauth/service.ts";
import type { AppRepository } from "../services/app_service.ts";
import {
  errCliAccessDenied,
  type CliAuthService,
} from "../services/cli_auth_service.ts";
import type { DashboardAuthService } from "../services/dashboard_auth_service.ts";
import { PortError } from "../types/errors.ts";
import {
  FailClosedRbacService,
  type AppVisibilitySeam,
  type CliAccessPolicy,
  type RbacService,
} from "./access_app.ts";
import type { DashboardAssetsDeps } from "./routes_dashboard_assets.ts";
import type { ObserveMiddlewareSeams } from "./routes_ingest.ts";

// Handler groups: one interface per Go handler struct, fields are the
// HandlerFuncs the route table registers. TODO(port): replace with the
// mirrored handler classes when the handlers/services shards land.
export interface AuthHandler {
  loginHandler: Handler;
  refreshTokenHandler: Handler;
}
export interface SettingsHandler {
  getSettingsHandler: Handler;
}
export interface UsersHandler {
  getMeHandler: Handler;
  changeMyPasswordHandler: Handler;
  getUsersHandler: Handler;
  createUserHandler: Handler;
  resetUserPasswordHandler: Handler;
  updateUserHandler: Handler;
  deleteUserHandler: Handler;
}
export interface LicenseHandler {
  getLicenseHandler: Handler;
  checkLicenseHandler: Handler;
  activateLicenseHandler: Handler;
  removeLicenseHandler: Handler;
}
export interface SsoHandler {
  getConfigHandler: Handler;
  saveConfigHandler: Handler;
  deleteConfigHandler: Handler;
  getPublicConfigHandler: Handler;
  loginRedirectHandler: Handler;
  callbackHandler: Handler;
}
export interface RbacHandler {
  listRolesHandler: Handler;
  createRoleHandler: Handler;
  updateRoleHandler: Handler;
  deleteRoleHandler: Handler;
  getUserGrantsHandler: Handler;
  setUserGrantsHandler: Handler;
  getGrantSummaryHandler: Handler;
  getMyPermissionsHandler: Handler;
}
export interface AuditHandler {
  listAuditLogsHandler: Handler;
}
export interface AppHandler {
  getAppsHandler: Handler;
  createAppHandler: Handler;
  getAppHandler: Handler;
  deleteAppHandler: Handler;
  updateAppNameHandler: Handler;
  updateAppGitUrlHandler: Handler;
  downloadAppCertificateHandler: Handler;
  listSigningKeysHandler: Handler;
  addSigningKeyHandler: Handler;
  retireSigningKeyHandler: Handler;
}
export interface ExpoImportHandler {
  listExpoAppsHandler: Handler;
  previewExpoImportHandler: Handler;
  importExpoAppHandler: Handler;
  getExpoImportJobHandler: Handler;
  cancelExpoImportJobHandler: Handler;
  getExpoImportAppJobHandler: Handler;
}
export interface BranchHandler {
  getBranchesHandler: Handler;
  createBranchHandler: Handler;
  deleteBranchHandler: Handler;
  updateChannelBranchMappingHandler: Handler;
  getRuntimeVersionsHandler: Handler;
}
export interface BranchListHandler {
  handleBranchList: Handler;
}
export interface ChannelHandler {
  getChannelsHandler: Handler;
  createChannelHandler: Handler;
  deleteChannelHandler: Handler;
  setBranchSurfingHandler: Handler;
}
export interface ExpoProtocolHandler {
  handleManifest: Handler;
  handleAssets: Handler;
}
export interface RolloutHandler {
  startChannelRolloutHandler: Handler;
  updateChannelRolloutHandler: Handler;
  endChannelRolloutHandler: Handler;
  getUpdateRolloutHandler: Handler;
  setUpdateRolloutPercentageHandler: Handler;
  revertUpdateRolloutHandler: Handler;
}
export interface UpdateHandler {
  getUpdatesHandler: Handler;
  getPublishGroupsHandler: Handler;
  getUpdateFeedHandler: Handler;
  getUpdateDetailsHandler: Handler;
  createRollbackHandler: Handler;
  republishUpdateHandler: Handler;
}
export interface BundlePatchHandler {
  getUpdatePatchesHandler: Handler;
  recomputeUpdatePatchesHandler: Handler;
}
export interface SourcemapHandler {
  getUpdateSourcemapHandler: Handler;
  reindexUpdateSourcemapHandler: Handler;
}
export interface UploadHandler {
  requestUploadUrlHandler: Handler;
  markUpdateAsUploadedHandler: Handler;
  requestUploadLocalFileHandler: Handler;
}
export interface RollbackHandler {
  handleRollback: Handler;
}
export interface RepublishHandler {
  handleRepublish: Handler;
}
export interface ApiKeyHandler {
  getApiKeysHandler: Handler;
  createApiKeyHandler: Handler;
  revokeApiKeyHandler: Handler;
}
export interface ApiKeyAccessHandler {
  getApiKeyAccessHandler: Handler;
  setApiKeyAccessHandler: Handler;
}
export interface BranchProtectionHandler {
  setBranchProtectionHandler: Handler;
}
export interface ObserveIngestHandler {
  handleLogs: Handler;
  handleMetrics: Handler;
}
export interface ObserveHealthHistoryHandler {
  getUpdateHealthHistoryHandler: Handler;
  getUpdateHealthSegmentsHandler: Handler;
}
export interface ObserveExplorerHandler {
  getOverviewHandler: Handler;
  getFleetHandler: Handler;
  getReleasesHandler: Handler;
  getCheckInsHandler: Handler;
  getEventsHandler: Handler;
  getLogsHandler: Handler;
  getBreakdownHandler: Handler;
  getErrorsHandler: Handler;
  getUpdateErrorsHandler: Handler;
  getErrorDetailsHandler: Handler;
  getConditionsHandler: Handler;
}
export interface ObserveErrorsHandler {
  getErrorGroupHandler: Handler;
}
export interface IdentityHandler {
  listDevicesHandler: Handler;
  getDeviceHandler: Handler;
  searchValuesHandler: Handler;
  onlineDevicesHandler: Handler;
  getSchemaHandler: Handler;
  upsertSchemaKeyHandler: Handler;
  deleteSchemaKeyHandler: Handler;
  updateHealthHandler: Handler;
}

export interface AppContainer {
  authHandler: AuthHandler;
  dashboardAuthService: DashboardAuthService;
  cliAuthService: CliAuthService;
  apiKeyHandler: ApiKeyHandler;
  apiKeyAccessHandler: ApiKeyAccessHandler;
  branchProtectionHandler: BranchProtectionHandler;
  apiKeyAccessService: CliAccessPolicy;
  appHandler: AppHandler;
  appRepo: AppRepository;
  expoImportHandler: ExpoImportHandler;
  branchHandler: BranchHandler;
  branchListHandler: BranchListHandler;
  channelHandler: ChannelHandler;
  expoProtocolHandler: ExpoProtocolHandler;
  licenseHandler: LicenseHandler;
  rbacHandler: RbacHandler;
  rbacService: RbacService;
  rollbackHandler: RollbackHandler;
  rolloutHandler: RolloutHandler;
  mcpHandler: McpHandler | null;
  oauthHandler: OAuthHandler | null;
  oauthService: OAuthService | null;
  settingsHandler: SettingsHandler;
  ssoHandler: SsoHandler;
  updateHandler: UpdateHandler;
  bundlePatchHandler: BundlePatchHandler;
  sourcemapHandler: SourcemapHandler;
  uploadHandler: UploadHandler;
  republishHandler: RepublishHandler;
  usersHandler: UsersHandler;
  auditHandler: AuditHandler;
  observeIngestHandler: ObserveIngestHandler;
  observeHealthHistoryHandler: ObserveHealthHistoryHandler;
  observeExplorerHandler: ObserveExplorerHandler;
  observeErrorsHandler: ObserveErrorsHandler;
  identityHandler: IdentityHandler;
  // ee/geoip.GetMiddleware. The fail-closed default is installed
  // whenever no real middleware is injected and decides per request
  // from the environment, so this is null only if a caller builds
  // the container by hand.
  geoMiddleware: MiddlewareFunc | null;
  // ee/observe middleware seams for the ingest subrouter.
  observeMiddleware: ObserveMiddlewareSeams;
  dashboardAssets: DashboardAssetsDeps;
}

// notSupportedHandler is the explicit refusal an ee-backed surface answers
// when no clean-room implementation is injected (section 12: deny, or an
// explicit not-supported response — never fail open).
// The refusal renderer copies preset headers and never mutates the
// scope, so one shared empty scope is safe; these handlers preset
// nothing of their own (scope headers merge at the router).
const refusalScope = newRequestScope();

export function notSupportedHandler(surface: string): Handler {
  return async (): Promise<Response> =>
    renderError(
      refusalScope,
      501,
      surface + " is not supported in this deployment",
    );
}

function notSupportedGroup<T extends object>(
  surface: string,
  fields: (keyof T)[],
): T {
  const group: Record<string, Handler> = {};
  for (const field of fields) {
    group[field as string] = notSupportedHandler(surface);
  }
  return group as T;
}

// Fail-closed API-key access policy: a keyed credential cannot be judged
// without the restrictions engine, so it is refused (403 with the reason),
// not waved through.
export const failClosedApiKeyAccess: CliAccessPolicy = {
  async authorize(): Promise<void> {
    throw new PortError(
      "access denied: API key restrictions cannot be verified in this deployment",
      { causes: [errCliAccessDenied] },
    );
  },
};

// geoConfigured reports whether the operator configured GeoIP in any
// spelling. Detection is conservative on purpose: TRUST_GEOIP_HEADERS
// counts as configured unless it is an explicit false spelling
// (0/f/F/false/False/FALSE, strconv.ParseBool's false set), so
// "True", "1", "yes" or a typo all count -- an operator who set the
// variable meant to enable it, and reading only "true" would silently
// drop the restriction. Either MAXMIND_* variable set counts too
// (the catalog requires both together; one alone is a half-finished
// configuration, not an absence of intent).
export function geoConfigured(
  getenv: (key: string) => string,
): boolean {
  const trust = getenv("TRUST_GEOIP_HEADERS").trim();
  if (
    trust !== "" &&
    !["0", "f", "F", "false", "False", "FALSE"].includes(trust)
  ) {
    return true;
  }
  return (
    getenv("MAXMIND_ACCOUNT_ID").trim() !== "" ||
    getenv("MAXMIND_LICENSE_KEY").trim() !== ""
  );
}

// Fail-closed GeoIP middleware: when geo location is configured the
// rule cannot be evaluated here, so the governed request is denied;
// unconfigured, requests pass, as in Go where GetMiddleware returns
// nil and no middleware is installed.
export function failClosedGeoMiddleware(): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      const getenv = scope.getenv ?? getEnv;
      if (geoConfigured(getenv)) {
        return httpError(
          "GeoIP restrictions cannot be verified in this deployment",
          403,
        );
      }
      return next(request, scope);
    };
}

// logLegacyAppIdFallback logs, once at boot, which app (if any) receives
// manifest and asset requests that carry no expo-app-id header.
export function logLegacyAppIdFallback(): void {
  const logger = configLogger();
  const appId = legacyFallbackAppId();
  if (appId !== "") {
    logger.printf(
      "🔁 [LEGACY] app id fallback ACTIVE for %s, v1 clients sending no expo-app-id header resolve to this app. Set SKIP_LEGACY_APP_ID_FALLBACK=true once every client ships the header.",
      appId,
    );
    return;
  }
  if (getEnv("EXPO_APP_ID") !== "") {
    logger.printf(
      "🔒 [LEGACY] app id fallback DISABLED by SKIP_LEGACY_APP_ID_FALLBACK, manifest/asset requests without an expo-app-id header are rejected. Any v1 client that has not been rebuilt stops receiving updates.",
    );
  }
}

const requiredMitParts = [
  "authHandler",
  "dashboardAuthService",
  "cliAuthService",
  "apiKeyHandler",
  "appHandler",
  "appRepo",
  "expoImportHandler",
  "branchHandler",
  "branchListHandler",
  "channelHandler",
  "expoProtocolHandler",
  "rollbackHandler",
  "rolloutHandler",
  "settingsHandler",
  "updateHandler",
  "bundlePatchHandler",
  "uploadHandler",
  "republishHandler",
  "usersHandler",
] as const;

export interface InitDependenciesDeps extends Partial<AppContainer> {
  cleanup?: () => Promise<void>;
  // Composition choice point for the fail-closed RBAC stub's
  // app-visibility decision: a stateless/single-tenant deployment
  // injects a seam vouching for its configured app(s); a deployment
  // with per-app membership injects a real rbacService instead and
  // this is ignored. The default is fail-closed -- without either,
  // AnyViewer routes refuse dashboard principals (FailClosedRbacService).
  // The composition root must make this choice explicitly; there is
  // no permissive default to fall into.
  appVisibility?: AppVisibilitySeam;
}

// InitDependencies assembles the container. See the file header for what
// is injected vs stubbed and why a missing MIT part refuses to boot.
export function initDependencies(
  deps: InitDependenciesDeps,
): [AppContainer, () => Promise<void>] {
  const missing = requiredMitParts.filter(
    (part) => deps[part] === undefined || deps[part] === null,
  );
  if (missing.length > 0) {
    throw new PortError(
      "router: InitDependencies missing injected parts (handlers shard " +
        "shards not yet landed): " + missing.join(", "),
    );
  }
  logLegacyAppIdFallback();
  const container: AppContainer = {
    authHandler: deps.authHandler as AuthHandler,
    dashboardAuthService: deps.dashboardAuthService as DashboardAuthService,
    cliAuthService: deps.cliAuthService as CliAuthService,
    apiKeyHandler: deps.apiKeyHandler as ApiKeyHandler,
    apiKeyAccessHandler:
      deps.apiKeyAccessHandler ??
      notSupportedGroup<ApiKeyAccessHandler>("API key access rules", [
        "getApiKeyAccessHandler",
        "setApiKeyAccessHandler",
      ]),
    branchProtectionHandler:
      deps.branchProtectionHandler ??
      notSupportedGroup<BranchProtectionHandler>("Branch protection", [
        "setBranchProtectionHandler",
      ]),
    apiKeyAccessService: deps.apiKeyAccessService ?? failClosedApiKeyAccess,
    appHandler: deps.appHandler as AppHandler,
    appRepo: deps.appRepo as AppRepository,
    expoImportHandler: deps.expoImportHandler as ExpoImportHandler,
    branchHandler: deps.branchHandler as BranchHandler,
    branchListHandler: deps.branchListHandler as BranchListHandler,
    channelHandler: deps.channelHandler as ChannelHandler,
    expoProtocolHandler: deps.expoProtocolHandler as ExpoProtocolHandler,
    licenseHandler:
      deps.licenseHandler ??
      notSupportedGroup<LicenseHandler>("Licensing", [
        "getLicenseHandler",
        "checkLicenseHandler",
        "activateLicenseHandler",
        "removeLicenseHandler",
      ]),
    rbacHandler:
      deps.rbacHandler ??
      notSupportedGroup<RbacHandler>("Roles", [
        "listRolesHandler",
        "createRoleHandler",
        "updateRoleHandler",
        "deleteRoleHandler",
        "getUserGrantsHandler",
        "setUserGrantsHandler",
        "getGrantSummaryHandler",
        "getMyPermissionsHandler",
      ]),
    rbacService:
      deps.rbacService ??
      new FailClosedRbacService({ appVisibility: deps.appVisibility }),
    rollbackHandler: deps.rollbackHandler as RollbackHandler,
    rolloutHandler: deps.rolloutHandler as RolloutHandler,
    mcpHandler: deps.mcpHandler ?? null,
    oauthHandler: deps.oauthHandler ?? null,
    oauthService: deps.oauthService ?? null,
    settingsHandler: deps.settingsHandler as SettingsHandler,
    ssoHandler:
      deps.ssoHandler ??
      notSupportedGroup<SsoHandler>("SSO", [
        "getConfigHandler",
        "saveConfigHandler",
        "deleteConfigHandler",
        "getPublicConfigHandler",
        "loginRedirectHandler",
        "callbackHandler",
      ]),
    updateHandler: deps.updateHandler as UpdateHandler,
    bundlePatchHandler: deps.bundlePatchHandler as BundlePatchHandler,
    sourcemapHandler:
      deps.sourcemapHandler ??
      notSupportedGroup<SourcemapHandler>("Symbolication", [
        "getUpdateSourcemapHandler",
        "reindexUpdateSourcemapHandler",
      ]),
    uploadHandler: deps.uploadHandler as UploadHandler,
    republishHandler: deps.republishHandler as RepublishHandler,
    usersHandler: deps.usersHandler as UsersHandler,
    auditHandler:
      deps.auditHandler ??
      notSupportedGroup<AuditHandler>("Audit log", ["listAuditLogsHandler"]),
    observeIngestHandler:
      deps.observeIngestHandler ??
      notSupportedGroup<ObserveIngestHandler>("Observe ingestion", [
        "handleLogs",
        "handleMetrics",
      ]),
    observeHealthHistoryHandler:
      deps.observeHealthHistoryHandler ??
      notSupportedGroup<ObserveHealthHistoryHandler>("Observe health history", [
        "getUpdateHealthHistoryHandler",
        "getUpdateHealthSegmentsHandler",
      ]),
    observeExplorerHandler:
      deps.observeExplorerHandler ??
      notSupportedGroup<ObserveExplorerHandler>("Observe explorer", [
        "getOverviewHandler",
        "getFleetHandler",
        "getReleasesHandler",
        "getCheckInsHandler",
        "getEventsHandler",
        "getLogsHandler",
        "getBreakdownHandler",
        "getErrorsHandler",
        "getUpdateErrorsHandler",
        "getErrorDetailsHandler",
        "getConditionsHandler",
      ]),
    observeErrorsHandler:
      deps.observeErrorsHandler ??
      notSupportedGroup<ObserveErrorsHandler>("Observe errors", [
        "getErrorGroupHandler",
      ]),
    identityHandler:
      deps.identityHandler ??
      notSupportedGroup<IdentityHandler>("Device identity", [
        "listDevicesHandler",
        "getDeviceHandler",
        "searchValuesHandler",
        "onlineDevicesHandler",
        "getSchemaHandler",
        "upsertSchemaKeyHandler",
        "deleteSchemaKeyHandler",
        "updateHealthHandler",
      ]),
    // An explicitly null geoMiddleware is not an opt-out: the
    // fail-closed middleware is installed anyway and decides per
    // request from the environment, because "no middleware" plus a
    // configured restriction is exactly the fail-open shape. When
    // nothing is configured it passes every request, which is the
    // Go nil-middleware behavior.
    geoMiddleware:
      deps.geoMiddleware === undefined || deps.geoMiddleware === null
        ? failClosedGeoMiddleware()
        : deps.geoMiddleware,
    observeMiddleware: deps.observeMiddleware ?? {
      cachedAppResolverMiddleware: () => notSupportedMiddleware("Observe ingestion"),
      ingestLimitMiddleware: () => notSupportedMiddleware("Observe ingestion"),
    },
    dashboardAssets: deps.dashboardAssets ?? {
      enabled: false,
      dashboardPath: "",
      readFile: async () => null,
    },
  };
  const cleanup = deps.cleanup ?? (async (): Promise<void> => undefined);
  return [container, cleanup];
}

function notSupportedMiddleware(surface: string): MiddlewareFunc {
  return (_next: Handler): Handler => notSupportedHandler(surface);
}
