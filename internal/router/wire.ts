// Port of internal/router/wire.go (AppContainer + InitDependencies).
//
// The composition root constructs the MIT service/handler graph in
// Go's order from injected infrastructure: repositories, bucket
// stores, cache and the jobs client. Repository/store/cache
// resolution itself (database vs stateless selection, bucket/CDN
// resolution, migrations) belongs to cmd/api; this file is the
// graph those parts plug into, and it refuses to boot when a
// required part is missing rather than inventing one. Worker
// registration happens here, where the services exist (Go wire.go);
// starting the jobs client is the composition root's, after this
// returns and before readiness.
//
// The ee-backed parts (licensing, SSO, RBAC, audit, identity,
// observe, symbolication, API-key restrictions, branch protection,
// GeoIP) get fail-closed clean-room stubs by default (PORTING.md
// section 12): their routes stay registered and answer an explicit
// not-supported refusal, never an allow. A deployment with a real
// implementation injects it through overrides. OAuth/MCP are MIT
// and constructed here when the composition root supplies the
// OAuth repositories (DB mode, as in Go); their RBAC decision
// inputs stay null, so gated tools and app visibility fail closed
// until a real RBAC implementation is injected. Without the OAuth
// repositories the routes stay unregistered, as in Go stateless
// mode.

import { legacyFallbackAppId } from "../../config/apps.ts";
import {
  bundleDiffingPatchCacheSize,
  configLogger,
  getEnv,
} from "../../config/config.ts";
import type { SourcemapStore } from "../bucket/sourcemaps.ts";
import type { Cache } from "../cache/cache.ts";
import { registerWorker as registerExpoImportWorker } from "../expoimport/history.ts";
import { newService as newExpoImportService } from "../expoimport/service.ts";
import { bindHandleAssets } from "../handlers/assets_handler.ts";
import { newBranchListHandler } from "../handlers/branch_list_handler.ts";
import {
  newApiKeyHandler,
  type ApiKeyHandler,
} from "../handlers/dashboard/api_keys_handler.ts";
import {
  newAppHandler,
  type AppHandler,
  type AppVisibilityFilter,
} from "../handlers/dashboard/apps_handler.ts";
import {
  newAuthHandler,
  type AuthHandler,
} from "../handlers/dashboard/auth_handler.ts";
import {
  newBranchHandler,
  type BranchHandler,
} from "../handlers/dashboard/branches_handler.ts";
import {
  newBundlePatchHandler,
  type BundlePatchHandler,
} from "../handlers/dashboard/bundle_patches_handler.ts";
import {
  newChannelHandler,
  type ChannelHandler,
} from "../handlers/dashboard/channels_handler.ts";
import {
  newExpoImportHandler,
  type ExpoImportHandler,
} from "../handlers/dashboard/expo_import_handler.ts";
import {
  newRolloutHandler,
  type RolloutHandler,
} from "../handlers/dashboard/rollouts_handler.ts";
import {
  newSettingsHandler,
  type SettingsHandler,
} from "../handlers/dashboard/settings_handler.ts";
import {
  newUpdateHandler,
  type UpdateHandler,
} from "../handlers/dashboard/updates_handler.ts";
import {
  newUsersHandler,
  type UsersHandler,
} from "../handlers/dashboard/users_handler.ts";
import { renderError } from "../handlers/errors.ts";
import {
  newExpoProtocolHandler,
  type ExpoProtocolHandler,
} from "../handlers/manifest_handler.ts";
import {
  newRepublishHandler,
  type RepublishHandler,
} from "../handlers/republish_handler.ts";
import {
  newRollbackHandler,
  type RollbackHandler,
} from "../handlers/rollback_handler.ts";
import {
  newUploadHandler,
  type UploadHandler,
} from "../handlers/upload_handler.ts";
import type { Client as JobsClient } from "../jobs/client.ts";
import {
  registerStagedUploadCleanupWorker,
  stagedUploadCleanupPeriodicJob,
} from "../jobs/staged_upload_cleanup.ts";
import { newMcpHandler, type McpHandler } from "../mcp/handler.ts";
import { newMcpService } from "../mcp/service.ts";
import {
  configurator as mcptoolsConfigurator,
  Deps as McptoolsDeps,
} from "../mcptools/register.ts";
import {
  httpError,
  newRequestScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "../middleware/http.ts";
import {
  newOAuthHandler,
  type OAuthHandler,
} from "../oauth/handler.ts";
import {
  newOAuthService,
  type ClientRepository as OAuthClientRepository,
  type CodeRepository as OAuthCodeRepository,
  type OAuthService,
} from "../oauth/service.ts";
import { newLimiter, type Limiter } from "../ratelimit/ratelimit.ts";
import {
  newAppService,
  type AppRepository,
} from "../services/app_service.ts";
import {
  newBlobService,
  type BlobRepository,
  type BlobService,
} from "../services/blob_service.ts";
import { defaultBranchRules } from "../services/branch_rules.ts";
import {
  newBranchService,
  type BranchRepository,
} from "../services/branch_service.ts";
import {
  newBsDiffService,
  registerBsDiffWorker,
  type BundlePatchRepository,
} from "../services/bsdiff_service.ts";
import {
  newChannelService,
  type ChannelRepository,
} from "../services/channel_service.ts";
import {
  errCliAccessDenied,
  newCliAuthService,
  type CliAuthRepository,
  type CliAuthService,
} from "../services/cli_auth_service.ts";
import {
  newDashboardAuthService,
  type DashboardAuthService,
  type RefreshTokenRepository,
} from "../services/dashboard_auth_service.ts";
import { newDeploymentService } from "../services/deployment_service.ts";
import { newExpoProtocolService } from "../services/expo_protocol_service.ts";
import { newPatchCache } from "../services/patch_cache.ts";
import type { ServiceContext } from "../services/request_context.ts";
import {
  newRolloutService,
  type RolloutRepository,
} from "../services/rollout_service.ts";
import { requireStore } from "../bucket/bucket.ts";
import type { BlobStore } from "../bucket/blobs.ts";
import type { PatchStore } from "../bucket/patches.ts";
import type { UpdateStore } from "../bucket/updates.ts";
import {
  newUpdateService,
  type UpdateRepository,
} from "../services/update_service.ts";
import {
  newUserService,
  type UserRepository,
} from "../services/user_service.ts";
import { PortError } from "../types/errors.ts";
import {
  FailClosedRbacService,
  type AppVisibilitySeam,
  type CliAccessPolicy,
  type CliRequest,
  type RbacService,
} from "./access_app.ts";
import type { BranchListHandler } from "../handlers/branch_list_handler.ts";
import type { DashboardAssetsDeps } from "./routes_dashboard_assets.ts";
import type { ObserveMiddlewareSeams } from "./routes_ingest.ts";

// Handler groups for the ee-backed surfaces: one interface per Go
// handler struct, fields are the HandlerFuncs the route table
// registers. The MIT handler groups are the real handler classes.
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
export interface ApiKeyAccessHandler {
  getApiKeyAccessHandler: Handler;
  setApiKeyAccessHandler: Handler;
}
export interface BranchProtectionHandler {
  setBranchProtectionHandler: Handler;
}
export interface SourcemapHandler {
  getUpdateSourcemapHandler: Handler;
  reindexUpdateSourcemapHandler: Handler;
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
  blobService: BlobService;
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
  // Go declares HandleAssets on ExpoProtocolHandler in
  // assets_handler.go; the port's split-method free function is
  // bound onto the handler here, where the router expects it.
  expoProtocolHandler: ExpoProtocolHandler & { handleAssets: Handler };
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
  // Null in stateless mode: accounts only exist on the control plane.
  userRepo: UserRepository | null;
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
// not waved through. This stays the default when the composition root
// injects no policy (stage6-security-review.md F-1, option (a)).
export const failClosedApiKeyAccess: CliAccessPolicy = {
  async authorize(): Promise<void> {
    throw new PortError(
      "access denied: API key restrictions cannot be verified in this deployment",
      { causes: [errCliAccessDenied] },
    );
  },
};

// ApiKeyRestrictionProbe is the composition root's evidence read for the
// community policy below. It resolves true only when the backing store
// proves no restriction rows exist for the key (no IP allow-list, no
// branch rules); it resolves false when restriction rows exist or the
// key itself cannot be found live, and it throws when the lookup
// itself fails. The app binding needs no re-proof here: the credential
// was authenticated for req.appId and access_cli.ts re-checks it
// against the route before the policy runs.
export type ApiKeyRestrictionProbe = (
  scope: RequestScope,
  req: CliRequest,
) => Promise<boolean>;

// Community API-key access policy (F-1, option (b)): Go community mode
// allows an authenticated API key unrestricted, but this build cannot
// evaluate ee restriction rows, so allowance is conditioned on proof
// that none exist for this key. Restriction rows present, an unknown
// or revoked key, and a failed lookup all refuse -- never a bare
// allow-all, and never fail-open on a database outage.
export function communityApiKeyAccessPolicy(
  probe: ApiKeyRestrictionProbe,
): CliAccessPolicy {
  return {
    async authorize(scope: RequestScope, req: CliRequest): Promise<void> {
      let unrestricted: boolean;
      try {
        unrestricted = await probe(scope, req);
      } catch (err) {
        throw new PortError(
          "access denied: API key restrictions could not be verified",
          { causes: [errCliAccessDenied, err] },
        );
      }
      // Strictly true: a truthy non-boolean from a miswired probe
      // must refuse, never allow.
      if (unrestricted !== true) {
        throw new PortError(
          "access denied: this API key carries access restrictions this deployment cannot enforce",
          { causes: [errCliAccessDenied] },
        );
      }
    },
  };
}

// Stateless API-key access policy: stateless mode has no database and
// therefore no restriction rows to enforce -- the flat-env app
// configuration is the whole policy surface, and authentication is
// already scoped to one configured app (access_cli.ts skips the
// policy entirely for the stateless keyId 0 credential). This policy
// exists so the composition choice is explicit and logged rather
// than an absent default: it allows exactly the configured apps and
// refuses anything else, so a keyed credential shape reaching it by
// some future path still cannot cross into an unconfigured app.
export function statelessApiKeyAccessPolicy(
  isConfiguredApp: (appId: string) => boolean,
): CliAccessPolicy {
  return {
    async authorize(_scope: RequestScope, req: CliRequest): Promise<void> {
      if (!isConfiguredApp(req.appId)) {
        throw new PortError(
          "access denied: this credential is not valid for this app",
          { causes: [errCliAccessDenied] },
        );
      }
    },
  };
}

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

// InitDependenciesDeps is the infrastructure the composition root
// builds the graph from, plus the explicit choice points. Required
// parts have no default: a missing one refuses to boot. The nullable
// repositories are Go's stateless-mode nils (accounts, refresh
// tokens, rollouts and bundle patches need the control plane).
export interface InitDependenciesDeps {
  authRepo: CliAuthRepository;
  appRepo: AppRepository;
  branchRepo: BranchRepository;
  channelRepo: ChannelRepository;
  updateRepo: UpdateRepository;
  blobRepo: BlobRepository;
  userRepo?: UserRepository | null;
  refreshTokenRepo?: RefreshTokenRepository | null;
  rolloutRepo?: RolloutRepository | null;
  bundlePatchRepo?: BundlePatchRepository | null;
  // DB mode only (Go: oauthClientRepo != nil gates OAuth + MCP
  // construction). Both or neither; one alone refuses to boot
  // rather than registering half an OAuth surface.
  oauthClientRepo?: OAuthClientRepository | null;
  oauthCodeRepo?: OAuthCodeRepository | null;
  // Null unless UPLOAD_SOURCEMAPS is on (bucket.OpenSourcemapStore);
  // the composition root opens it and refuses the CDN-shared shape
  // before this graph is built, as Go wire.go does. The indexer is
  // the ee symbolication seam and stays null here: maps are stored,
  // indexing is not scheduled.
  sourcemapStore?: SourcemapStore | null;
  blobStore: BlobStore;
  updateStore: UpdateStore;
  patchStore: PatchStore;
  // Resolved by the caller (cache.GetCache is async in the port);
  // the rate limiter is built from it here, as in Go.
  cache: Cache;
  // Null in stateless mode: background jobs need the control plane.
  jobsClient?: JobsClient | null;
  dashboardAssets?: DashboardAssetsDeps;
  // Composition choice point for the fail-closed RBAC stub's
  // app-visibility decision: a stateless/single-tenant deployment
  // injects a seam vouching for its configured app(s); a deployment
  // with per-app membership injects a real rbacService through
  // overrides instead and this is ignored. The default is
  // fail-closed -- without either, AnyViewer routes refuse dashboard
  // principals (FailClosedRbacService). The composition root must
  // make this choice explicitly; there is no permissive default.
  appVisibility?: AppVisibilitySeam;
  // Companion to appVisibility for a single-tenant DB deployment:
  // apply each route's declared fallback (admin_only / any_member)
  // instead of refusing every permission-gated route. Only set
  // together with an explicit operator assertion; the default
  // keeps permission routes fail-closed.
  rbacSingleTenantFallbacks?: boolean;
  // Composition choice point for the API-key access policy
  // (stage6-security-review.md F-1): the composition root injects
  // the community policy (allow only on proof that no restriction
  // rows exist for the key) in DB mode, or the stateless policy in
  // flat-env mode, and logs the choice at boot. The default is
  // failClosedApiKeyAccess -- a root that makes no choice refuses
  // every keyed credential rather than waving it through.
  apiKeyAccessPolicy?: CliAccessPolicy;
  // The dashboard app-list visibility filter (Go's
  // rbacService.VisibleAppsForPrincipal). Null (the default) fails
  // closed: the app listing and settings 500 rather than serving
  // the unfiltered list. Go treats a nil filter as unrestricted;
  // deliberate hardening divergence, kept from the handlers shard.
  visibleApps?: AppVisibilityFilter | null;
  // SSO enablement probe for the settings surface (Go's
  // ssoService.Enabled). Null reports SSO disabled.
  ssoEnabled?: ((ctx: ServiceContext) => boolean) | null;
  // Device check-in recorder (Go's observe.CheckInRecorder.Record),
  // wired onto the protocol handler when the registry is enabled.
  onDeviceCheckIn?: ExpoProtocolHandler["onDeviceCheckIn"];
  cleanup?: () => Promise<void>;
  // Whole-part replacements: the ee-backed surfaces, MCP/OAuth, and
  // test doubles. An override wins over the constructed part.
  overrides?: Partial<AppContainer>;
}

const requiredInfraParts = [
  "authRepo",
  "appRepo",
  "branchRepo",
  "channelRepo",
  "updateRepo",
  "blobRepo",
  "blobStore",
  "updateStore",
  "patchStore",
  "cache",
] as const;

// initDependencies builds the container in Go's construction order.
// See the file header for what is injected vs stubbed and why a
// missing required part refuses to boot.
export function initDependencies(
  deps: InitDependenciesDeps,
): [AppContainer, () => Promise<void>] {
  const missing = requiredInfraParts.filter(
    (part) => deps[part] === undefined || deps[part] === null,
  );
  if (missing.length > 0) {
    throw new PortError(
      "router: InitDependencies missing required parts: " +
        missing.join(", "),
    );
  }
  logLegacyAppIdFallback();
  const overrides = deps.overrides ?? {};
  const userRepo = deps.userRepo ?? null;
  const jobsClient = deps.jobsClient ?? null;

  const dashboardAuthService = newDashboardAuthService(
    userRepo,
    deps.refreshTokenRepo ?? null,
  );
  const cliAuthService = newCliAuthService(deps.authRepo);
  const userService = newUserService(userRepo);
  const appService = newAppService(deps.appRepo);
  const branchService = newBranchService(
    deps.branchRepo,
    deps.channelRepo,
    deps.updateRepo,
    deps.rolloutRepo ?? null,
    deps.updateStore,
    deps.patchStore,
  );
  const channelService = newChannelService(deps.branchRepo, deps.channelRepo);
  const updateService = newUpdateService(deps.updateRepo);
  const bsDiffService = newBsDiffService(
    deps.blobStore,
    deps.patchStore,
    jobsClient,
    updateService,
    deps.updateRepo,
    deps.bundlePatchRepo ?? null,
  );
  const expoImportService = newExpoImportService(
    appService,
    branchService,
    channelService,
    deps.updateRepo,
    jobsClient,
    deps.blobStore,
    deps.updateStore,
  );
  const patchCache = newPatchCache(
    deps.patchStore,
    bundleDiffingPatchCacheSize(),
  );
  const expoProtocolService = newExpoProtocolService(
    deps.appRepo,
    deps.channelRepo,
    deps.updateRepo,
    updateService,
    defaultBranchRules(),
    deps.blobStore,
    deps.patchStore,
    patchCache,
  );
  const deploymentService = newDeploymentService(
    branchService,
    updateService,
    deps.updateRepo,
    deps.blobStore,
    deps.updateStore,
    bsDiffService,
  );
  const rolloutService = newRolloutService(
    deps.rolloutRepo ?? null,
    deps.channelRepo,
    deps.updateRepo,
    deploymentService,
  );
  if (deps.sourcemapStore) {
    deploymentService.setSourcemapStore(deps.sourcemapStore);
  }
  // Go registers the MIT workers before starting the jobs client;
  // registration is here because the services are, starting is the
  // composition root's (async, cleanup-owned). The ee workers
  // (symbolication, error-groups sweep) have no clean-room
  // implementation and are not registered.
  if (jobsClient !== null) {
    registerExpoImportWorker(jobsClient.workers(), expoImportService);
    registerBsDiffWorker(jobsClient.workers(), bsDiffService);
    // Gate-16 staged-upload cleanup (stage-10 audit A-1): the
    // daily periodic reaper for abandoned staged uploads. It
    // scans the updates store (staged uploads, CAS promote
    // scratch, and source-map scratch when maps share that
    // location) plus the source-map store when it is a separate
    // location; duplicate store identities scan once. Stateless
    // mode has no jobs client and therefore no reaper.
    const cleanupStores = [
      requireStore(deps.updateStore.objectStore, "UpdateStore"),
    ];
    if (deps.sourcemapStore) {
      cleanupStores.push(
        requireStore(deps.sourcemapStore.objectStore, "SourcemapStore"),
      );
    }
    registerStagedUploadCleanupWorker(jobsClient.workers(), {
      stores: cleanupStores,
    });
    jobsClient.addPeriodic(stagedUploadCleanupPeriodicJob());
  }

  // Shared across handlers; with Redis configured, also across
  // replicas. Without JWT_SECRET the limiter cannot hash subjects,
  // so credential routes fail closed (500) instead of running
  // unthrottled; Go builds the limiter with an empty secret.
  let rateLimiter: Limiter | null = null;
  try {
    rateLimiter = newLimiter(deps.cache);
  } catch {
    configLogger().printf(
      "ratelimit: JWT_SECRET is not set; credential routes refuse until it is configured",
    );
  }

  // OAuth + MCP (MIT), DB mode only. The RBAC decision inputs
  // (canUseSomewhere, authorize, describePermissions) are ee and
  // stay null: gated tools are hidden and permission-gated tools
  // refuse, never allow. visibleApps is the exception: when the
  // composition root explicitly injects the app-visibility seam
  // (the single-tenant assertion, SINGLE_TENANT_DASHBOARD), the
  // same decision vouches for the read tools here as it does for
  // the dashboard app list -- without it every app-scoped read
  // tool refused even though the operator had asserted one
  // tenant. Without the seam it stays null and tools refuse.
  // Overrides still win over both.
  let oauthService: OAuthService | null = null;
  let oauthHandler: OAuthHandler | null = null;
  let mcpHandler: McpHandler | null = null;
  const oauthClientRepo = deps.oauthClientRepo ?? null;
  const oauthCodeRepo = deps.oauthCodeRepo ?? null;
  if ((oauthClientRepo === null) !== (oauthCodeRepo === null)) {
    throw new PortError(
      "router: InitDependencies oauthClientRepo and oauthCodeRepo must be supplied together",
    );
  }
  if (oauthClientRepo !== null && oauthCodeRepo !== null) {
    oauthService = newOAuthService(
      oauthClientRepo,
      oauthCodeRepo,
      deps.refreshTokenRepo ?? null,
      userRepo,
    );
    oauthHandler = newOAuthHandler(oauthService, rateLimiter);
    mcpHandler = newMcpHandler(
      newMcpService(
        mcptoolsConfigurator(
          new McptoolsDeps({
            apps: appService,
            branches: branchService,
            channels: channelService,
            updateFeed: updateService,
            updateRollouts: rolloutService,
            bundlePatches: bsDiffService,
            certificates: appService,
            branchWriter: branchService,
            channelWriter: channelService,
            deployments: deploymentService,
            ssoEnabled: deps.ssoEnabled ?? null,
            // Adapt the dashboard filter shape ({restricted,
            // visible}) to the mcptools tuple shape; same
            // decision, no second policy.
            visibleApps:
              deps.visibleApps == null
                ? null
                : async (ctx, principal) => {
                    const decision = await deps.visibleApps!(
                      ctx,
                      principal,
                    );
                    return [
                      decision.restricted,
                      new Map(decision.visible),
                    ] as [boolean, Map<string, boolean>];
                  },
          }),
        ),
      ),
    );
  }

  const expoProtocolHandler = Object.assign(
    newExpoProtocolHandler(expoProtocolService),
    {} as { handleAssets: Handler },
  );
  expoProtocolHandler.handleAssets = bindHandleAssets(expoProtocolHandler);
  if (deps.onDeviceCheckIn) {
    expoProtocolHandler.setOnDeviceCheckIn(deps.onDeviceCheckIn);
  }

  const container: AppContainer = {
    authHandler: newAuthHandler(dashboardAuthService, rateLimiter),
    blobService: newBlobService(deps.blobRepo),
    dashboardAuthService,
    cliAuthService,
    apiKeyHandler: newApiKeyHandler(cliAuthService),
    apiKeyAccessHandler:
      notSupportedGroup<ApiKeyAccessHandler>("API key access rules", [
        "getApiKeyAccessHandler",
        "setApiKeyAccessHandler",
      ]),
    branchProtectionHandler:
      notSupportedGroup<BranchProtectionHandler>("Branch protection", [
        "setBranchProtectionHandler",
      ]),
    apiKeyAccessService: deps.apiKeyAccessPolicy ?? failClosedApiKeyAccess,
    appHandler: newAppHandler(appService, deps.visibleApps ?? null),
    appRepo: deps.appRepo,
    expoImportHandler: newExpoImportHandler(expoImportService),
    branchHandler: newBranchHandler(branchService),
    branchListHandler: newBranchListHandler(channelService),
    channelHandler: newChannelHandler(channelService),
    expoProtocolHandler,
    licenseHandler: notSupportedGroup<LicenseHandler>("Licensing", [
      "getLicenseHandler",
      "checkLicenseHandler",
      "activateLicenseHandler",
      "removeLicenseHandler",
    ]),
    rbacHandler: notSupportedGroup<RbacHandler>("Roles", [
      "listRolesHandler",
      "createRoleHandler",
      "updateRoleHandler",
      "deleteRoleHandler",
      "getUserGrantsHandler",
      "setUserGrantsHandler",
      "getGrantSummaryHandler",
      "getMyPermissionsHandler",
    ]),
    rbacService: new FailClosedRbacService({
      appVisibility: deps.appVisibility,
      singleTenantFallbacks: deps.rbacSingleTenantFallbacks,
    }),
    rollbackHandler: newRollbackHandler(deploymentService),
    rolloutHandler: newRolloutHandler(rolloutService, updateService),
    mcpHandler,
    oauthHandler,
    oauthService,
    settingsHandler: newSettingsHandler(
      appService,
      deps.ssoEnabled ?? null,
      deps.visibleApps ?? null,
    ),
    ssoHandler: notSupportedGroup<SsoHandler>("SSO", [
      "getConfigHandler",
      "saveConfigHandler",
      "deleteConfigHandler",
      "getPublicConfigHandler",
      "loginRedirectHandler",
      "callbackHandler",
    ]),
    updateHandler: newUpdateHandler(updateService, deploymentService),
    bundlePatchHandler: newBundlePatchHandler(bsDiffService),
    sourcemapHandler: notSupportedGroup<SourcemapHandler>("Symbolication", [
      "getUpdateSourcemapHandler",
      "reindexUpdateSourcemapHandler",
    ]),
    uploadHandler: newUploadHandler(deploymentService),
    republishHandler: newRepublishHandler(deploymentService),
    usersHandler: newUsersHandler(userService, dashboardAuthService, rateLimiter),
    auditHandler: notSupportedGroup<AuditHandler>("Audit log", [
      "listAuditLogsHandler",
    ]),
    userRepo,
    observeIngestHandler: notSupportedGroup<ObserveIngestHandler>(
      "Observe ingestion",
      ["handleLogs", "handleMetrics"],
    ),
    observeHealthHistoryHandler:
      notSupportedGroup<ObserveHealthHistoryHandler>(
        "Observe health history",
        ["getUpdateHealthHistoryHandler", "getUpdateHealthSegmentsHandler"],
      ),
    observeExplorerHandler: notSupportedGroup<ObserveExplorerHandler>(
      "Observe explorer",
      [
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
      ],
    ),
    observeErrorsHandler: notSupportedGroup<ObserveErrorsHandler>(
      "Observe errors",
      ["getErrorGroupHandler"],
    ),
    identityHandler: notSupportedGroup<IdentityHandler>("Device identity", [
      "listDevicesHandler",
      "getDeviceHandler",
      "searchValuesHandler",
      "onlineDevicesHandler",
      "getSchemaHandler",
      "upsertSchemaKeyHandler",
      "deleteSchemaKeyHandler",
      "updateHealthHandler",
    ]),
    // An explicitly null geoMiddleware override is not an opt-out:
    // the fail-closed middleware is installed anyway and decides per
    // request from the environment, because "no middleware" plus a
    // configured restriction is exactly the fail-open shape. When
    // nothing is configured it passes every request, which is the
    // Go nil-middleware behavior.
    geoMiddleware:
      overrides.geoMiddleware === undefined ||
      overrides.geoMiddleware === null
        ? failClosedGeoMiddleware()
        : overrides.geoMiddleware,
    observeMiddleware: {
      cachedAppResolverMiddleware: () =>
        notSupportedMiddleware("Observe ingestion"),
      ingestLimitMiddleware: () =>
        notSupportedMiddleware("Observe ingestion"),
    },
    dashboardAssets: deps.dashboardAssets ?? {
      enabled: false,
      dashboardPath: "",
      readFile: async () => null,
    },
    ...overrides,
  };
  // The geo opt-out guard above must survive the overrides spread.
  if (container.geoMiddleware === null) {
    container.geoMiddleware = failClosedGeoMiddleware();
  }
  const cleanup = deps.cleanup ?? (async (): Promise<void> => undefined);
  return [container, cleanup];
}

function notSupportedMiddleware(surface: string): MiddlewareFunc {
  return (_next: Handler): Handler => notSupportedHandler(surface);
}
