// Handlers-local services seam.
//
// TODO(port): delete this file at integration and import the real
// declarations from their home packages: internal/services (protocol,
// deployment, app, branch, channel, rollout, update, bsdiff, cli auth,
// dashboard auth, user services, their params/results, sentinels, and
// typed errors), internal/expoimport (Service, Plan, Result,
// HistoryJobStatus, history free functions), and internal/ratelimit
// (Limiter, Decision). Export names and field names here are the home
// packages' own, so rewiring is an import swap per name. The sentinel
// instances below are distinct objects from the services package's:
// errorsIs identity only holds once the imports are rewired, which is
// why every handler importing this seam is pending, never ported.
//
// Free functions in the home packages that a handler calls on a service
// (addSigningKey, retireSigningKey, signingKeyIds, setSurfBlocked,
// forgetLastUpdate, preWarmManifestCache, the expoimport history
// functions) are injected through each handler's deps object instead
// of being redeclared here; the defaults fail closed where the
// operation is a write or a signing decision.

import type { AppConfig, AppDescriptor, KeysConfig } from "../../config/apps.ts";
import type { FileUploadRequest } from "../bucket/bucket.ts";
import type { Addr } from "../gostd/net_netip.ts";
import type { AccountApps, APIError } from "../providers/expo/import.ts";
import type { User } from "../repository/user_postgres.ts";
import type {
  ApiKeyMetadata,
  Auth,
  BranchMapping,
  BranchSurfing,
  BundlePatch,
  ChannelMapping,
  ChannelRollout,
  Platform,
  PublishGroupsPage,
  RolloutUpdate,
  RuntimeVersionWithStats,
  SurfableBranchList,
  Update,
  UpdateDetails,
  UpdateFeedItem,
  UpdateFeedQuery,
  UpdateType,
  UpdatesPage,
} from "../types/types.ts";
import { PortError } from "../types/errors.ts";
import type { ServiceContext } from "./http_seam.ts";

export type { ServiceContext };

// --- Sentinels (messages and codes are the Go originals') ---

function sentinel(message: string, code: string): PortError {
  return new PortError(message, { code });
}

export const errUnauthorized = sentinel("unauthorized", "ErrUnauthorized");
export const errCliAccessDenied = sentinel("access denied", "ErrCliAccessDenied");
export const errCliAuthUnavailable = sentinel(
  "could not verify this credential",
  "ErrCliAuthUnavailable",
);

export const errInvalidUpdate = sentinel("invalid update", "ErrInvalidUpdate");
export const errNoChangesDetected = sentinel(
  "no changes detected in the update from the previous one",
  "ErrNoChangesDetected",
);
export const errInvalidStorageMode = sentinel(
  "the configured storage engine does not support local uploads",
  "ErrInvalidStorageMode",
);
export const errInvalidToken = sentinel(
  "the provided upload token is invalid or expired",
  "ErrInvalidToken",
);
export const errTokenAppMismatch = sentinel(
  "upload token does not match the requested application context",
  "ErrTokenAppMismatch",
);
export const errUploadFailed = sentinel(
  "failed to write upload file stream to destination storage",
  "ErrUploadFailed",
);
export const errUploadHashMismatch = sentinel(
  "uploaded file does not match its hash",
  "ErrUploadHashMismatch",
);
export const errActiveRolloutBlocksPublish = sentinel(
  "a progressive rollout is active on this branch and runtime version; finish or revert it from the dashboard first",
  "ErrActiveRolloutBlocksPublish",
);
export const errRolloutSuperseded = sentinel(
  "another update was published on this branch while this one was uploading; the rollout was not started, republish to retry",
  "ErrRolloutSuperseded",
);
export const errPublishGroupNotFound = sentinel(
  "no published updates found for this publish group on this branch and runtime version",
  "ErrPublishGroupNotFound",
);
export const errLaunchAssetRequired = sentinel(
  "expected exactly one launch asset in the file list",
  "ErrLaunchAssetRequired",
);

export const errAdminEmailNotSet = sentinel(
  "ADMIN_EMAIL is not set: stateless mode logs into the dashboard with ADMIN_EMAIL and ADMIN_PASSWORD. Set ADMIN_EMAIL on the server and retry",
  "ErrAdminEmailNotSet",
);
export const errPasswordLoginDisabledBySso = sentinel(
  "password sign-in is disabled while SSO is active: sign in with SSO instead",
  "ErrPasswordLoginDisabledBySSO",
);
export const errAccountPendingApproval = sentinel(
  "this account is waiting for an administrator to approve it",
  "ErrAccountPendingApproval",
);
export const errAuthUnavailable = sentinel(
  "could not verify the account against the database",
  "ErrAuthUnavailable",
);

export const errNoOtherWorkingSigningKey = sentinel(
  "this key was not retired: no other signing key of the app can be read and can sign right now",
  "ErrNoOtherWorkingSigningKey",
);

export const errRolloutsRequireControlPlane = sentinel(
  "progressive rollouts require the database control plane",
  "ErrRolloutsRequireControlPlane",
);

export const errBundleDiffingUnavailable = sentinel(
  "bundle diffing is disabled or needs the control plane",
  "ErrBundleDiffingUnavailable",
);
export const errUpdateHasNoBundle = sentinel(
  "this update is a rollback and has no bundle to patch",
  "ErrUpdateHasNoBundle",
);

export const errUsersRequireControlPlane = sentinel(
  "user accounts are managed in the database: this deployment runs in stateless mode, where the only account comes from ADMIN_EMAIL and ADMIN_PASSWORD",
  "ErrUsersRequireControlPlane",
);
export const errCannotChangeOwnAdminFlag = sentinel(
  "you cannot change your own admin status",
  "ErrCannotChangeOwnAdminFlag",
);
export const errCannotDeleteOwnAccount = sentinel(
  "you cannot delete your own account",
  "ErrCannotDeleteOwnAccount",
);
export const errCannotDisableOwnAccount = sentinel(
  "you cannot disable your own account",
  "ErrCannotDisableOwnAccount",
);
export const errLastAdmin = sentinel(
  "there must always be at least one enabled admin",
  "ErrLastAdmin",
);
export const errInvalidCurrentPassword = sentinel(
  "the current password is incorrect",
  "ErrInvalidCurrentPassword",
);
export const errUserCreationDisabledBySso = sentinel(
  "SSO is active: accounts are provisioned automatically on their first SSO sign-in",
  "ErrUserCreationDisabledBySSO",
);
export const errCannotResetOwnPassword = sentinel(
  "use My account to change your own password with your current password",
  "ErrCannotResetOwnPassword",
);
export const errPasswordResetDisabledBySso = sentinel(
  "SSO is active: members sign in through the identity provider, where their passwords are managed",
  "ErrPasswordResetDisabledBySSO",
);

export const errHistoryImportAlreadyRunning = sentinel(
  "an update history import is already running for this app",
  "ErrHistoryImportAlreadyRunning",
);
export const errHistoryJobNotFound = sentinel(
  "this history import job does not exist",
  "ErrHistoryJobNotFound",
);

// --- Typed errors ---

export class ExpoProtocolError extends PortError {
  statusCode = 0;
  messageText = "";

  constructor(init?: Partial<ExpoProtocolError>) {
    super(init?.messageText ?? "");
    this.statusCode = init?.statusCode ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

export class ExpoAssetError extends PortError {
  statusCode = 0;
  messageText = "";

  constructor(init?: Partial<ExpoAssetError>) {
    super(init?.messageText ?? "");
    this.statusCode = init?.statusCode ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

export class RepublishError extends PortError {
  status = 0;
  messageText = "";

  constructor(init?: Partial<RepublishError>) {
    super(init?.messageText ?? "");
    this.status = init?.status ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

export class RolloutRequestError extends PortError {
  status = 0;
  messageText = "";

  constructor(init?: Partial<RolloutRequestError>) {
    super(init?.messageText ?? "");
    this.status = init?.status ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

// ServicesValidationError is services.ValidationError (prefixed per the
// collision rule): a user-input validation failure handlers answer 400.
export class ServicesValidationError extends PortError {
  reason: unknown;

  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason), {
      causes: [reason],
    });
    this.reason = reason;
  }
}

// --- Expo protocol service ---

export class ManifestRequestParams {
  requestId = "";
  appId = "";
  channelName = "";
  platform: Platform = "";
  runtimeVersion = "";
  protocolVersion: bigint = 0n;
  clientId = "";
  currentUpdateId = "";
  embeddedUpdateId = "";
  signingKeyId = "";
  expoFatalError = "";
  recentFailedUpdateIds = "";
  xpremBranch = "";
  surfBlockTokens = "";

  constructor(init?: Partial<ManifestRequestParams>) {
    Object.assign(this, init);
  }
}

export class BlockedSurf {
  branchName = "";
  token = "";

  constructor(init?: Partial<BlockedSurf>) {
    Object.assign(this, init);
  }
}

export class UpdateDecision {
  update: Update | null = null;
  branchName = "";
  updateType: UpdateType = 0n;
  blockedSurf: BlockedSurf | null = null;

  constructor(init?: Partial<UpdateDecision>) {
    Object.assign(this, init);
  }
}

export class AssetResolutionParams {
  requestId = "";
  appId = "";
  channelName = "";
  assetName = "";
  runtimeVersion = "";
  platform: Platform = "";
  clientId = "";
  branch = "";
  updateId = "";
  requestedUpdateId = "";
  hash = "";
  extension = "";
  expoCurrentUpdateId = "";
  aim = "";
  preventCdnRedirection = false;

  constructor(init?: Partial<AssetResolutionParams>) {
    Object.assign(this, init);
  }
}

export class ExpoAssetResult {
  redirectToUrl = "";
  body: Uint8Array | null = null;
  contentType = "";
  headers: Map<string, string> | null = null;
  statusCode = 0;
  uncompressed = false;

  constructor(init?: Partial<ExpoAssetResult>) {
    Object.assign(this, init);
  }
}

// ExpoProtocolService resolves manifest and asset requests. The put*
// methods return the finished Response and take pre-marshaled bytes:
// signing happens inside, over exactly those bytes, and a signing
// failure is an error response, never an unsigned fallback.
export interface ExpoProtocolService {
  resolveUpdateForDevice(
    ctx: ServiceContext,
    params: ManifestRequestParams,
  ): Promise<UpdateDecision>;
  resolveAsset(
    ctx: ServiceContext,
    params: AssetResolutionParams,
  ): Promise<ExpoAssetResult>;
  putUpdateInResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    lastUpdate: Update,
    refusedBranch: string,
  ): Promise<Response>;
  putRollbackInResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    lastUpdate: Update,
  ): Promise<Response>;
  putNoUpdateAvailableInResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
  ): Promise<Response>;
  putResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    contentJson: Uint8Array,
    fieldName: string,
  ): Promise<Response>;
  putRawResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    contentJson: Uint8Array,
    fieldName: string,
  ): Promise<Response>;
  signContentBytes(
    ctx: ServiceContext,
    appId: string,
    contentJson: Uint8Array,
    keyId: string,
  ): Promise<string>;
}

// HeaderDictionary accumulates RFC 8941 dictionary members for one
// response header; setSurfBlocked contributes the branch-surfing
// refusal verdict to it.
export interface HeaderDictionary {
  set(key: string, value: string): void;
  encode(): string;
}

export const surfBlockedHeader = "xprem-surf-blocked";
export const serverDefinedHeadersHeader = "expo-server-defined-headers";

// --- Deployment service ---

export class ProcessUpdateParams {
  requestId = "";
  appId = "";
  branchName = "";
  platform: Platform = "";
  runtimeVersion = "";
  updateId = "";

  constructor(init?: Partial<ProcessUpdateParams>) {
    Object.assign(this, init);
  }
}

export class RequestLocalFileUploadParams {
  requestId = "";
  appId = "";
  token = "";
  tokenAppId = "";
  key = "";
  body: ReadableStream<Uint8Array> | null = null;

  constructor(init?: Partial<RequestLocalFileUploadParams>) {
    Object.assign(this, init);
  }
}

export type FileRole = string;
export const fileRoleLaunch: FileRole = "launch";
export const fileRoleAsset: FileRole = "asset";
export const fileRoleConfig: FileRole = "config";

export class FileUploadItem {
  path = "";
  hash = "";
  key = "";
  ext = "";
  role: FileRole = "";

  constructor(init?: Partial<FileUploadItem>) {
    Object.assign(this, init);
  }
}

export class SourcemapUploadItem {
  path = "";
  hash = "";

  constructor(init?: Partial<SourcemapUploadItem>) {
    Object.assign(this, init);
  }
}

export class RequestUploadUrlParams {
  requestId = "";
  appId = "";
  branchName = "";
  platform: Platform = "";
  commitHash = "";
  runtimeVersion = "";
  files: FileUploadItem[] = [];
  sourcemap: SourcemapUploadItem | null = null;
  message = "";
  rolloutPercentage: bigint | number | null = null;
  publishGroupId: string | null = null;

  constructor(init?: Partial<RequestUploadUrlParams>) {
    Object.assign(this, init);
  }
}

export class RequestUploadUrlResponse {
  updateId: bigint = 0n;
  uploadRequests: FileUploadRequest[] = [];

  constructor(init?: Partial<RequestUploadUrlResponse>) {
    Object.assign(this, init);
  }
}

export class GroupOperationResult {
  publishGroup = "";
  updates: Update[] | null = null;

  constructor(init?: Partial<GroupOperationResult>) {
    Object.assign(this, init);
  }
}

export interface DeploymentService {
  processUploadedUpdate(
    ctx: ServiceContext,
    params: ProcessUpdateParams,
  ): Promise<string>;
  requestUploadLocalFile(
    ctx: ServiceContext,
    params: RequestLocalFileUploadParams,
  ): Promise<void>;
  requestUploadUrls(
    ctx: ServiceContext,
    params: RequestUploadUrlParams,
  ): Promise<RequestUploadUrlResponse>;
  createRollback(
    ctx: ServiceContext,
    appId: string,
    platform: Platform,
    commitHash: string,
    runtimeVersion: string,
    branchName: string,
    message: string,
  ): Promise<Update>;
  republishUpdateById(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update>;
  republishPublishGroup(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    publishGroup: string,
  ): Promise<GroupOperationResult>;
  republishUpdate(
    ctx: ServiceContext,
    previousUpdate: Update,
    platform: Platform,
    commitHash: string,
    publishGroup: string | null,
  ): Promise<Update>;
}

// --- App / branch / channel / rollout / update / bsdiff services ---

export interface AppService {
  createApp(
    ctx: ServiceContext,
    displayName: string,
    keysConfig: KeysConfig,
  ): Promise<string>;
  deleteApp(ctx: ServiceContext, app: AppConfig): Promise<void>;
  getApps(ctx: ServiceContext): Promise<AppDescriptor[]>;
  getAppById(ctx: ServiceContext, appId: string): Promise<AppConfig>;
  presentApp(ctx: ServiceContext, app: AppConfig): Promise<AppConfig>;
  updateAppName(
    ctx: ServiceContext,
    app: AppConfig,
    newName: string,
  ): Promise<void>;
  updateAppGitUrl(
    ctx: ServiceContext,
    app: AppConfig,
    gitUrl: string,
  ): Promise<void>;
  certificateFor(
    ctx: ServiceContext,
    app: AppConfig,
    keyId: string,
  ): Promise<string>;
}

export interface BranchService {
  createBranch(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
  ): Promise<bigint>;
  deleteBranch(
    ctx: ServiceContext,
    branchName: string,
    appId: string,
  ): Promise<void>;
  getBranches(ctx: ServiceContext, appId: string): Promise<BranchMapping[]>;
  getRuntimeVersionsWithUpdateStats(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
  ): Promise<RuntimeVersionWithStats[]>;
  updateChannelBranchMapping(
    ctx: ServiceContext,
    appId: string,
    channelId: string,
    channelName: string,
    branchId: string,
  ): Promise<void>;
}

export interface ChannelService {
  createChannel(
    ctx: ServiceContext,
    appId: string,
    branchName: string | null,
    channelName: string,
  ): Promise<bigint>;
  deleteChannel(
    ctx: ServiceContext,
    channelName: string,
    appId: string,
  ): Promise<void>;
  getChannels(ctx: ServiceContext, appId: string): Promise<ChannelMapping[]>;
  getBranchSurfing(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
  ): Promise<BranchSurfing | null>;
  setBranchSurfing(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    surfing: BranchSurfing,
  ): Promise<void>;
  listSurfableBranches(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    runtimeVersion: string,
    platform: Platform,
    all: boolean,
  ): Promise<SurfableBranchList>;
}

export const channelRolloutOutcomePromote = "promote";
export const channelRolloutOutcomeRevert = "revert";

export interface RolloutService {
  startChannelRollout(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    branchName: string,
    percentage: bigint | number,
  ): Promise<ChannelRollout | null>;
  updateChannelRolloutPercentage(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    percentage: bigint | number,
  ): Promise<ChannelRollout | null>;
  endChannelRollout(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    outcome: string,
  ): Promise<void>;
  getUpdateRollout(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<RolloutUpdate[]>;
  setUpdateRolloutPercentage(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    percentage: bigint | number,
    expectedUpdateId: string | null,
  ): Promise<RolloutUpdate[]>;
  revertUpdateRollout(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    expectedUpdateId: string | null,
  ): Promise<RolloutUpdate[]>;
}

export interface UpdateService {
  getUpdateDetails(
    ctx: ServiceContext,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<UpdateDetails>;
  getUpdatesByRunTimeVersionAndBranchName(
    ctx: ServiceContext,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: number,
  ): Promise<UpdatesPage>;
  getPublishGroupsPage(
    ctx: ServiceContext,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: number,
  ): Promise<PublishGroupsPage>;
  getUpdateFeed(
    ctx: ServiceContext,
    appId: string,
    query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[]>;
}

export interface BsDiffService {
  listPatches(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    updateId: string,
  ): Promise<BundlePatch[]>;
  recomputePatches(
    ctx: ServiceContext,
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<number>;
}

// --- CLI auth / dashboard auth / users ---

export interface CliAuthService {
  generateApiKey(
    ctx: ServiceContext,
    appId: string,
    name: string,
  ): Promise<string>;
  getApiKeysMetadata(
    ctx: ServiceContext,
    appId: string,
  ): Promise<ApiKeyMetadata[]>;
  revokeApiKey(
    ctx: ServiceContext,
    appId: string,
    apiKeyId: string,
  ): Promise<void>;
}

export class DashboardSession {
  token = "";
  refreshToken = "";

  constructor(init?: Partial<DashboardSession>) {
    Object.assign(this, init);
  }
}

export interface DashboardAuthService {
  loginWithEmailPassword(
    ctx: ServiceContext,
    email: string,
    password: string,
  ): Promise<DashboardSession>;
  refreshSession(
    ctx: ServiceContext,
    tokenString: string,
  ): Promise<DashboardSession>;
  issueSession(ctx: ServiceContext, user: User): Promise<DashboardSession>;
}

export interface UserService {
  getUsers(ctx: ServiceContext): Promise<User[]>;
  getMe(ctx: ServiceContext, userId: string, email: string): Promise<User>;
  createUser(
    ctx: ServiceContext,
    email: string,
    password: string,
    isAdmin: boolean,
  ): Promise<User>;
  deleteUser(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
  ): Promise<void>;
  setUserAdmin(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
    isAdmin: boolean,
  ): Promise<void>;
  setUserEnabled(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
    enabled: boolean,
  ): Promise<void>;
  changePassword(
    ctx: ServiceContext,
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void>;
  resetPassword(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
    newPassword: string,
  ): Promise<void>;
}

// --- Rate limiter (internal/ratelimit) ---

export class Decision {
  allowed = false;
  retryAfterNs = 0n;

  constructor(init?: Partial<Decision>) {
    Object.assign(this, init);
  }
}

// Limiter throttles credential endpoints; the check runs before any
// password verification. Handlers refuse credential attempts when no
// limiter is wired (fail closed), where Go's nil-receiver limiter
// allows everything.
export interface Limiter {
  checkLogin(email: string, ip: Addr): Promise<Decision>;
  recordLoginFailure(email: string, ip: Addr): Promise<void>;
  recordLoginSuccess(email: string): Promise<void>;
  checkRefresh(ip: Addr): Promise<Decision>;
  recordRefreshFailure(ip: Addr): Promise<void>;
  checkPasswordChange(userId: string): Promise<Decision>;
  recordPasswordChangeFailure(userId: string): Promise<void>;
  recordPasswordChangeSuccess(userId: string): Promise<void>;
}

// --- Expo import (internal/expoimport) ---

export class PlanItem {
  name = "";
  mappedBranch = "";
  skipReason = "";
  warning = "";

  constructor(init?: Partial<PlanItem>) {
    Object.assign(this, init);
  }
}

export class Plan {
  appId = "";
  name = "";
  expoName = "";
  conflict = "";
  // Nil slices in Go: the zero Plan marshals branches/channels as
  // null, not [].
  branches: PlanItem[] | null = null;
  channels: PlanItem[] | null = null;

  constructor(init?: Partial<Plan>) {
    Object.assign(this, init);
  }
}

export class Result {
  appId = "";
  name = "";
  branchCount = 0;
  channelCount = 0;
  skipped: string[] | null = null;
  warnings: string[] | null = null;
  historyJobId = "";

  constructor(init?: Partial<Result>) {
    Object.assign(this, init);
  }
}

export class HistoryJobStatus {
  state = "";
  total = 0;
  processed = 0;
  imported = 0;
  skipped: string[] | null = null;
  error = "";
  cancelRequested = false;

  constructor(init?: Partial<HistoryJobStatus>) {
    Object.assign(this, init);
  }
}

// ExpoImportService is expoimport.Service; its context is the abort
// signal alone, not a ServiceContext.
export interface ExpoImportService {
  listImportableApps(
    ctx: AbortSignal,
    auth: Auth,
  ): Promise<AccountApps[] | null>;
  previewImport(
    ctx: AbortSignal,
    auth: Auth,
    expoAppId: string,
  ): Promise<Plan>;
  importApp(
    ctx: AbortSignal,
    auth: Auth,
    expoAppId: string,
    keysConfig: KeysConfig,
    historyLimit: number,
  ): Promise<Result>;
}

export type { AccountApps, APIError };
