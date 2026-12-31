// Package auditlog is the audit vocabulary: the event shape, the action
// catalog and the emission seam community code records through. It is a leaf
// package (no imports beyond the standard library) on purpose: services,
// handlers and middlewares reference it without depending on the enterprise
// audit machinery in ee/audit, which consumes these types from the other side.
// Nothing here records anything: the only Recorder implementation that
// persists events lives in ee/audit, behind the enterprise license gate.

// actorType distinguishes who acted: a signed-in dashboard account, an
// app-scoped API credential (CLI publishes), or the server itself (SSO
// provisioning, scheduled jobs).
export type ActorType = "user" | "api_key" | "system";

export const actorUser: ActorType = "user";
export const actorApiKey: ActorType = "api_key";
export const actorSystem: ActorType = "system";

// outcome is the result of the recorded action. Denied comes from the RBAC
// middleware refusing a permission; failure is reserved for actions that ran
// and failed in a security-relevant way (bad login).
export type Outcome = "success" | "denied" | "failure";

export const outcomeSuccess: Outcome = "success";
export const outcomeDenied: Outcome = "denied";
export const outcomeFailure: Outcome = "failure";

// action names follow target.action, past tense (update.rollback is the one
// deliberate exception: Expo vocabulary, a noun). This catalog is the
// documented contract of the audit log (mirrored in the dashboard's filter
// dropdown and in the public docs): call sites must use these constants, and
// adding one here means documenting it.
export type Action = string;

// Auth and account.
export const actionUserLogin: Action = "user.login";
export const actionUserSsoLogin: Action = "user.sso_login";
export const actionUserPasswordChanged: Action = "user.password_changed";

// Users and privileges.
export const actionUserCreated: Action = "user.created";
export const actionUserUpdated: Action = "user.updated";
export const actionUserDeleted: Action = "user.deleted";
export const actionUserSsoProvisioned: Action = "user.sso_provisioned";
export const actionUserSsoLinked: Action = "user.sso_linked";
export const actionUserApproved: Action = "user.approved";
export const actionUserAdminGranted: Action = "user.admin_granted";
export const actionUserAdminRevoked: Action = "user.admin_revoked";
export const actionRoleCreated: Action = "role.created";
export const actionRoleUpdated: Action = "role.updated";
export const actionRoleDeleted: Action = "role.deleted";
export const actionUserGrantsUpdated: Action = "user.grants_updated";

// Enterprise administration.
export const actionLicenseActivated: Action = "license.activated";
export const actionLicenseRemoved: Action = "license.removed";
export const actionLicenseSuspended: Action = "license.suspended";
export const actionSsoConfigSaved: Action = "sso_config.saved";
export const actionSsoConfigDeleted: Action = "sso_config.deleted";

// App management.
export const actionAppCreated: Action = "app.created";
export const actionAppRenamed: Action = "app.renamed";
export const actionAppGitUrlUpdated: Action = "app.git_url_updated";
export const actionAppDeleted: Action = "app.deleted";
export const actionChannelCreated: Action = "channel.created";
export const actionChannelDeleted: Action = "channel.deleted";
export const actionChannelBranchMapped: Action = "channel_branch.mapped";
export const actionBranchSurfingUpdated: Action = "channel_branch_surfing.updated";
export const actionBranchCreated: Action = "branch.created";
export const actionBranchDeleted: Action = "branch.deleted";

// Delivery.
export const actionUpdatePublished: Action = "update.published";
export const actionUpdateRollback: Action = "update.rollback";
export const actionUpdateRepublished: Action = "update.republished";
export const actionChannelRolloutStarted: Action = "channel_rollout.started";
export const actionChannelRolloutUpdated: Action = "channel_rollout.updated";
export const actionChannelRolloutEnded: Action = "channel_rollout.ended";
export const actionUpdateRolloutSet: Action = "update_rollout.set";
export const actionUpdateRolloutReverted: Action = "update_rollout.reverted";
export const actionUpdatePatchesRecomputed: Action = "update_patches.recomputed";

// Credentials and key material. The api_key prefix matches ActorAPIKey's
// value so grouping by resource and by actor type line up.
export const actionApiKeyCreated: Action = "api_key.created";
export const actionApiKeyRevoked: Action = "api_key.revoked";
export const actionApiKeyRestrictionsUpdated: Action = "api_key.restrictions_updated";
export const actionBranchProtectionUpdated: Action = "branch_protection.updated";
export const actionCertificateDownloaded: Action = "certificate.downloaded";
export const actionSigningKeyGenerated: Action = "signing_key.generated";
export const actionSigningKeyAdded: Action = "signing_key.added";
export const actionSigningKeyRetired: Action = "signing_key.retired";

// Access control. permission.denied is the single event for authorization
// refusals (the RBAC middleware emits it, with OutcomeDenied); domain
// actions are only ever recorded once they actually executed, so one
// refusal is never representable two ways.
export const actionPermissionDenied: Action = "permission.denied";

// Event is one audit log entry. Actor and target carry denormalized display
// names taken at write time: entries must keep rendering identically after
// the user, app or key they mention is deleted. appId empty means the event
// is account-level (users, roles, license, SSO). metadata never carries
// secrets or full request bodies.
export class Event {
  id = 0n;
  // occurredAt is bigint unix nanoseconds (PORTING.md section 8).
  occurredAt = 0n;
  actorType: ActorType | "" = "";
  actorId = "";
  actorDisplay = "";
  action: Action = "";
  targetType = "";
  targetId = "";
  targetDisplay = "";
  appId = "";
  outcome: Outcome | "" = "";
  ip = "";
  userAgent = "";
  metadata: Map<string, unknown> | null = null;

  constructor(init?: Partial<Event>) {
    if (init) Object.assign(this, init);
  }
}

// The request-context object audit values ride on (PORTING.md section 7):
// an explicit first parameter, no ambient state. Only the audit slice of
// the context is named here; the composition root's context type extends it.
export interface AuditContext {
  requestMeta?: RequestMeta;
}

// RecordFunc is the emission seam: community services and handlers hold one
// (null means nobody is listening) and the enterprise wiring plugs
// ee/audit's Record method value in. Implementations must be best-effort: recording
// never fails the caller's request.
export type RecordFunc = (ctx: AuditContext, event: Event) => void;

// RequestMeta is the network context of the request an event was emitted
// from. It rides the request context so services can emit events without
// taking a Request.
export class RequestMeta {
  ip = "";
  userAgent = "";

  constructor(init?: Partial<RequestMeta>) {
    if (init) Object.assign(this, init);
  }
}

// withRequestMeta stamps the network context; the HTTP middleware doing it
// for every request lives in internal/middleware. Go context.WithValue
// returns a derived context and leaves the parent untouched; so does this.
export function withRequestMeta<T extends AuditContext>(ctx: T, meta: RequestMeta): T {
  return { ...ctx, requestMeta: meta };
}

// metaFromContext returns the zero RequestMeta outside a request (jobs,
// tests): events then simply carry no network context.
export function metaFromContext(ctx: AuditContext | null | undefined): RequestMeta {
  return ctx?.requestMeta ?? new RequestMeta();
}
