// Package auditlog is the audit vocabulary: the event shape, the action
// catalog and the emission seam community code records through. It is a leaf
// package (no imports beyond the standard library) on purpose: services,
// handlers and middlewares reference it without depending on the enterprise
// audit machinery in ee/audit, which consumes these types from the other side.
// Nothing here records anything: the only Recorder implementation that
// persists events lives in ee/audit, behind the enterprise license gate.

import { base64StdEncode } from "../gostd/encoding_base64.ts";
import { jsonEncodeStringMap, jsonQuote } from "../gostd/encoding_json.ts";
import { zeroTime } from "../gostd/time.ts";
import { PortError } from "../types/errors.ts";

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

// Metadata is Go's map[string]any. The representation is a Map, not a
// plain object: null is the nil map and an empty Map is the empty
// non-nil map (they marshal to null and {} respectively, section 4),
// and integer-like keys keep their identity instead of being reordered
// by JS object key rules. Insertion order is not the wire order - Go's
// json.Marshal sorts map keys bytewise - so consumers encode through
// marshalMetadata below, never JSON.stringify of an object built from
// the entries. Values are the JSON-shaped set Go call sites store:
// string, boolean, number/bigint, null, nested Metadata, arrays, and
// Uint8Array ([]byte). Ids travel as strings, as in Go, so an int64
// never passes through a float64.
export type Metadata = Map<string, unknown>;

// Event is one audit log entry. Actor and target carry denormalized display
// names taken at write time: entries must keep rendering identically after
// the user, app or key they mention is deleted. appId empty means the event
// is account-level (users, roles, license, SSO). metadata never carries
// secrets or full request bodies.
export class Event {
  id = 0n;
  // occurredAt is bigint unix nanoseconds (PORTING.md section 8). The
  // zero value is Go's time.Time{} - year 1, zeroTime - not the Unix
  // epoch: an unstamped event must not sort or render as 1970.
  occurredAt: bigint = zeroTime;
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
  metadata: Metadata | null = null;

  constructor(init?: Partial<Event>) {
    if (init) Object.assign(this, init);
  }
}

// copyEvent is Go's Event value copy (parameter passing, assignment):
// every scalar field is copied, the metadata Map stays shared, exactly
// as Go copies the map header. Mutating the copy's fields (actor,
// outcome - what recordManagementEvent stamps) never touches the
// caller's event; mutating metadata entries is visible through both,
// as in Go. There is no Go counterpart function; the copy is implicit
// there and must be explicit here (PORTING.md section 1).
export function copyEvent(event: Event): Event {
  return new Event(event);
}

// marshalMetadata encodes metadata the way Go's json.Marshal encodes
// map[string]any: keys sorted bytewise at every nesting level, nil
// map as null, empty map as {}, HTML escaping on, []byte as padded
// standard base64. A value outside the JSON-shaped set (undefined,
// function, symbol, Date, NaN/Infinity) is a marshal error, as in Go,
// never a silent null or drop. No Go counterpart function: the encoder
// boundary is implicit in Go's json.Marshal call at the consumer.
export function marshalMetadata(metadata: Metadata | null): string {
  if (metadata === null) return "null";
  return jsonEncodeStringMap(
    [...metadata.entries()].map(
      ([key, value]) => [key, marshalMetadataValue(value)] as const,
    ),
  );
}

function marshalMetadataValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return jsonQuote(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new PortError(
        `json: unsupported value: ${Number.isNaN(value) ? "NaN" : value > 0 ? "+Inf" : "-Inf"}`,
      );
    }
    // Go encoding/json float form: shortest round-trip, plain inside
    // [1e-6, 1e21), exponent outside with a cleaned exponent. JS
    // Number#toString switches at the same bounds; -0 is the one
    // spelling JS drops and Go keeps.
    return Object.is(value, -0) ? "-0" : String(value);
  }
  if (value instanceof Uint8Array) {
    return jsonQuote(base64StdEncode(value));
  }
  if (value instanceof Map) {
    return marshalMetadata(value as Metadata);
  }
  if (Array.isArray(value)) {
    return `[${value.map(marshalMetadataValue).join(",")}]`;
  }
  throw new PortError(
    `json: unsupported type: ${value === undefined ? "undefined" : typeof value}`,
  );
}

// The request-context object audit values ride on (PORTING.md section 7):
// an explicit first parameter, no ambient state. Only the audit slice of
// the context is named here; the composition root's context type extends it.
// signal is Go context.Context's cancellation half and is required, not
// optional: a recorder doing I/O must be able to observe disconnect or
// deadline exactly where Go's context would cancel it, and a context
// without one silently detaches that work. Outside a request (jobs,
// tests) pass a never-aborting signal, Go's context.Background().
export interface AuditContext {
  signal: AbortSignal;
  requestMeta?: RequestMeta;
}

// RecordFunc is the emission seam: community services and handlers hold one
// (null means nobody is listening) and the enterprise wiring plugs
// ee/audit's Record method value in. Implementations must be best-effort: recording
// never fails the caller's request. An implementation may be async
// (the enterprise recorder writes to the database); callers emit
// through recordEvent below, which supervises the returned promise -
// calling a RecordFunc directly and dropping its result floats the
// rejection (PORTING.md section 6).
export type RecordFunc = (
  ctx: AuditContext,
  event: Event,
) => void | Promise<void>;

// recordEvent emits one event through record, or does nothing when
// nobody is listening. It is the supervised emission point: the event
// is copied first (Go passes it by value, so a recorder mutating its
// copy cannot reach the caller's), a synchronous throw and an async
// rejection both route to onError instead of failing the request or
// floating, and recordEvent itself never throws. onError is where the
// composition root's section 14 logger goes; without it a recording
// failure is swallowed, which production wiring must not leave unset.
export function recordEvent(
  record: RecordFunc | null | undefined,
  ctx: AuditContext,
  event: Event,
  onError?: (err: unknown) => void,
): void {
  if (record === null || record === undefined) return;
  const report = (err: unknown): void => {
    try {
      onError?.(err);
    } catch {
      // A failing error sink must not fail the request either.
    }
  };
  try {
    const result = record(ctx, copyEvent(event));
    if (result !== undefined) {
      result.catch(report);
    }
  } catch (err) {
    report(err);
  }
}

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
// The meta is copied in, as Go copies the struct value into the
// context: mutating the caller's RequestMeta afterwards does not
// rewrite the stamped context.
export function withRequestMeta<T extends AuditContext>(ctx: T, meta: RequestMeta): T {
  return { ...ctx, requestMeta: new RequestMeta(meta) };
}

// metaFromContext returns the zero RequestMeta outside a request (jobs,
// tests): events then simply carry no network context. The result is a
// copy, as Go returns the struct by value: mutating it does not reach
// the context or the next caller.
export function metaFromContext(ctx: AuditContext | null | undefined): RequestMeta {
  return ctx?.requestMeta ? new RequestMeta(ctx.requestMeta) : new RequestMeta();
}
