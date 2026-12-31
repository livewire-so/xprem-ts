// Port of internal/services/user_service.go.

import {
  actionUserAdminGranted,
  actionUserAdminRevoked,
  actionUserApproved,
  actionUserCreated,
  actionUserDeleted,
  actionUserPasswordChanged,
  actionUserUpdated,
  actorUser,
  Event,
  outcomeSuccess,
  type Action,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import {
  hashPassword,
  validatePasswordPolicy,
  verifyPassword,
} from "../crypto/password.ts";
import { errWouldLeaveNoAdmin } from "../repository/errors.ts";
import {
  InsertUserParameters,
  normalizeEmail,
  User,
} from "../repository/user_postgres.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import { recordAuditEvent, recordManagementEvent } from "./audit_events.ts";
import { newUuidString, type ServiceContext } from "./request_context.ts";

// UserRepository is the users table. It has no bucket implementation:
// user accounts only exist on the control plane.
export interface UserRepository {
  insertUser(ctx: AbortSignal, params: InsertUserParameters): Promise<User>;
  getUserByEmail(ctx: AbortSignal, email: string): Promise<User>;
  getUserById(ctx: AbortSignal, id: string): Promise<User>;
  getUsers(ctx: AbortSignal): Promise<User[]>;
  // deleteUserById, updateUserIsAdmin and updateUserEnabled enforce
  // the "at least one enabled admin" invariant atomically
  // (errWouldLeaveNoAdmin). These three writes also retire the
  // account's sessions in the same statement whenever the change is
  // one its live sessions must not survive.
  deleteUserById(ctx: AbortSignal, id: string): Promise<void>;
  updateUserPassword(ctx: AbortSignal, id: string, passwordHash: string): Promise<void>;
  updateUserIsAdmin(ctx: AbortSignal, id: string, isAdmin: boolean): Promise<void>;
  updateUserEnabled(ctx: AbortSignal, id: string, enabled: boolean): Promise<void>;
  // bumpUserSessionVersion retires sessions on their own, for the
  // replay response, with no other change to the account.
  bumpUserSessionVersion(ctx: AbortSignal, id: string): Promise<void>;
  touchUserLastConnected(ctx: AbortSignal, id: string): Promise<void>;
}

// Business-rule violations, mapped to explicit 4xx responses by the
// handlers.
export const errUsersRequireControlPlane = new PortError(
  "user accounts are managed in the database: this deployment runs in stateless mode, where the only account comes from ADMIN_EMAIL and ADMIN_PASSWORD",
  { code: "ErrUsersRequireControlPlane" },
);
export const errCannotChangeOwnAdminFlag = new PortError(
  "you cannot change your own admin status",
  { code: "ErrCannotChangeOwnAdminFlag" },
);
export const errCannotDeleteOwnAccount = new PortError(
  "you cannot delete your own account",
  { code: "ErrCannotDeleteOwnAccount" },
);
export const errCannotDisableOwnAccount = new PortError(
  "you cannot disable your own account",
  { code: "ErrCannotDisableOwnAccount" },
);
export const errLastAdmin = new PortError(
  "there must always be at least one enabled admin",
  { code: "ErrLastAdmin" },
);
export const errInvalidCurrentPassword = new PortError(
  "the current password is incorrect",
  { code: "ErrInvalidCurrentPassword" },
);
export const errUserCreationDisabledBySso = new PortError(
  "SSO is active: accounts are provisioned automatically on their first SSO sign-in",
  { code: "ErrUserCreationDisabledBySSO" },
);
export const errCannotResetOwnPassword = new PortError(
  "use My account to change your own password with your current password",
  { code: "ErrCannotResetOwnPassword" },
);
export const errPasswordResetDisabledBySso = new PortError(
  "SSO is active: members sign in through the identity provider, where their passwords are managed",
  { code: "ErrPasswordResetDisabledBySSO" },
);

// ServicesValidationError wraps a user-input validation failure
// (email format, password policy) so handlers answer 400 with the
// actionable message instead of an opaque 500. Go names it
// ValidationError; the port prefixes the package per the collision
// rule (PORTING.md section 1) because validation.ValidationError
// already carries that name.
export class ServicesValidationError extends PortError {
  reason: unknown;

  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason), {
      causes: [reason],
    });
    this.reason = reason;
  }
}

// UserService owns dashboard user accounts and the invariant that the
// last admin can neither be demoted nor deleted, so the dashboard
// can never lock itself out.
export class UserService {
  userRepoInternal: UserRepository | null;
  // ssoEnforcedInternal is null unless the enterprise wiring injects
  // it, meaning SSO is never enforced. While enforced, manual
  // account creation is refused. Fail-closed: an injected signal
  // that throws propagates, it never reads as "not enforced".
  ssoEnforcedInternal: ((ctx: ServiceContext) => boolean) | null = null;
  onAuditEventInternal: RecordFunc | null = null;

  constructor(userRepo: UserRepository | null) {
    this.userRepoInternal = userRepo;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  setSsoEnforced(
    enforced: ((ctx: ServiceContext) => boolean) | null,
  ): void {
    this.ssoEnforcedInternal = enforced;
  }

  // recordUserEvent reports one account mutation. The actor comes
  // from the request context, never from the actorUserId parameters
  // some methods take.
  recordUserEvent(
    ctx: ServiceContext,
    action: Action,
    target: User,
    metadata: Map<string, unknown> | null,
  ): void {
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action,
        targetType: "user",
        targetId: target.id,
        targetDisplay: target.email,
        metadata,
      }),
    );
  }

  requireControlPlane(): UserRepository {
    if (this.userRepoInternal === null) {
      throw errUsersRequireControlPlane;
    }
    return this.userRepoInternal;
  }

  ssoIsEnforced(ctx: ServiceContext): boolean {
    return this.ssoEnforcedInternal !== null && this.ssoEnforcedInternal(ctx);
  }

  async getUsers(ctx: ServiceContext): Promise<User[]> {
    const repo = this.requireControlPlane();
    return repo.getUsers(ctx.signal);
  }

  async getMe(
    ctx: ServiceContext,
    userId: string,
    email: string,
  ): Promise<User> {
    if (this.userRepoInternal === null) {
      return new User({ email, isAdmin: true, enabled: true });
    }
    return this.userRepoInternal.getUserById(ctx.signal, userId);
  }

  async createUser(
    ctx: ServiceContext,
    email: string,
    password: string,
    isAdmin: boolean,
  ): Promise<User> {
    const repo = this.requireControlPlane();
    if (this.ssoIsEnforced(ctx)) {
      throw errUserCreationDisabledBySso;
    }
    const normalizedEmail = normalizeEmail(email);
    // The addr comparison rejects mailbox forms like
    // "Jane <jane@acme.dev>", which ParseAddress accepts but a login
    // lookup would never match.
    if (!isBareEmailAddress(normalizedEmail)) {
      throw new ServicesValidationError(new PortError("invalid email address"));
    }
    try {
      validatePasswordPolicy(password);
    } catch (err) {
      throw new ServicesValidationError(err);
    }
    const passwordHash = await hashPassword(password);
    const user = await repo.insertUser(
      ctx.signal,
      new InsertUserParameters({
        id: newUuidString(),
        email: normalizedEmail,
        passwordHash,
        isAdmin,
        enabled: true,
      }),
    );
    this.recordUserEvent(
      ctx,
      actionUserCreated,
      user,
      new Map([["is_admin", isAdmin]]),
    );
    return user;
  }

  async deleteUser(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
  ): Promise<void> {
    const repo = this.requireControlPlane();
    if (actorUserId === targetUserId) {
      throw errCannotDeleteOwnAccount;
    }
    // Read before the delete, since there is no row left to name
    // afterwards.
    const [target, targetErr] = await readTarget(repo, ctx, targetUserId);
    try {
      await repo.deleteUserById(ctx.signal, targetUserId);
    } catch (err) {
      if (errorsIs(err, errWouldLeaveNoAdmin)) {
        throw errLastAdmin;
      }
      throw err;
    }
    this.recordUserEvent(
      ctx,
      actionUserDeleted,
      targetErr !== null ? new User({ id: targetUserId, email: targetUserId }) : target,
      null,
    );
  }

  async setUserAdmin(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
    isAdmin: boolean,
  ): Promise<void> {
    const repo = this.requireControlPlane();
    if (actorUserId === targetUserId) {
      throw errCannotChangeOwnAdminFlag;
    }
    const [target, targetErr] = await readTarget(repo, ctx, targetUserId);
    try {
      await repo.updateUserIsAdmin(ctx.signal, targetUserId, isAdmin);
    } catch (err) {
      if (errorsIs(err, errWouldLeaveNoAdmin)) {
        throw errLastAdmin;
      }
      throw err;
    }
    // An idempotent PATCH is not a privilege change worth an event.
    // Unknown previous state records anyway.
    if (targetErr === null && target.isAdmin === isAdmin) {
      return;
    }
    this.recordUserEvent(
      ctx,
      isAdmin ? actionUserAdminGranted : actionUserAdminRevoked,
      targetErr !== null ? new User({ id: targetUserId, email: targetUserId }) : target,
      null,
    );
  }

  // setUserEnabled approves or revokes an account without deleting
  // it.
  async setUserEnabled(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
    enabled: boolean,
  ): Promise<void> {
    const repo = this.requireControlPlane();
    if (actorUserId === targetUserId) {
      throw errCannotDisableOwnAccount;
    }
    const [target, targetErr] = await readTarget(repo, ctx, targetUserId);
    try {
      await repo.updateUserEnabled(ctx.signal, targetUserId, enabled);
    } catch (err) {
      if (errorsIs(err, errWouldLeaveNoAdmin)) {
        throw errLastAdmin;
      }
      throw err;
    }
    if (targetErr === null && target.enabled === enabled) {
      return;
    }
    const named =
      targetErr !== null ? new User({ id: targetUserId, email: targetUserId }) : target;
    if (enabled) {
      this.recordUserEvent(ctx, actionUserApproved, named, null);
    } else {
      this.recordUserEvent(
        ctx,
        actionUserUpdated,
        named,
        new Map([["enabled", false]]),
      );
    }
  }

  // changePassword re-checks the current password even though the
  // caller holds a valid session.
  async changePassword(
    ctx: ServiceContext,
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const repo = this.requireControlPlane();
    const user = await repo.getUserById(ctx.signal, userId);
    if (!(await verifyPassword(user.passwordHash, currentPassword))) {
      throw errInvalidCurrentPassword;
    }
    try {
      validatePasswordPolicy(newPassword);
    } catch (err) {
      throw new ServicesValidationError(err);
    }
    const passwordHash = await hashPassword(newPassword);
    // The store retires every session of the account in the same
    // statement.
    await repo.updateUserPassword(ctx.signal, userId, passwordHash);
    if (this.onAuditEventInternal !== null) {
      recordAuditEvent(
        ctx,
        this.onAuditEventInternal,
        new Event({
          actorType: actorUser,
          actorId: user.id,
          actorDisplay: user.email,
          action: actionUserPasswordChanged,
          targetType: "user",
          targetId: user.id,
          targetDisplay: user.email,
          outcome: outcomeSuccess,
        }),
      );
    }
  }

  // resetPassword lets an administrator recover another account
  // without its current password.
  async resetPassword(
    ctx: ServiceContext,
    actorUserId: string,
    targetUserId: string,
    newPassword: string,
  ): Promise<void> {
    const repo = this.requireControlPlane();
    if (actorUserId === targetUserId) {
      throw errCannotResetOwnPassword;
    }
    const target = await repo.getUserById(ctx.signal, targetUserId);
    // UUID aliases in a URL can resolve to the same row, so compare
    // the stored identity as well.
    if (actorUserId === target.id) {
      throw errCannotResetOwnPassword;
    }
    // Members cannot use password sign-in while SSO is enforced.
    // Admins keep passwords for their break-glass sign-in path.
    if (this.ssoIsEnforced(ctx) && !target.isAdmin) {
      throw errPasswordResetDisabledBySso;
    }
    try {
      validatePasswordPolicy(newPassword);
    } catch (err) {
      throw new ServicesValidationError(err);
    }
    const passwordHash = await hashPassword(newPassword);
    await repo.updateUserPassword(ctx.signal, targetUserId, passwordHash);
    this.recordUserEvent(
      ctx,
      actionUserPasswordChanged,
      target,
      new Map([["reset", true]]),
    );
  }
}

export function newUserService(userRepo: UserRepository | null): UserService {
  return new UserService(userRepo);
}

async function readTarget(
  repo: UserRepository,
  ctx: ServiceContext,
  targetUserId: string,
): Promise<[User, unknown | null]> {
  try {
    return [await repo.getUserById(ctx.signal, targetUserId), null];
  } catch (err) {
    return [new User(), err];
  }
}

// isBareEmailAddress is Go's mail.ParseAddress plus the addr
// equality check, for the bare addr-spec form: a dot-atom or
// quoted-string local part, one @, and a dot-atom domain (a single
// label like localhost included) or an address literal
// ([127.0.0.1]). Display-name, route, comment and whitespace forms
// fail the equality check in Go and fail here.
export function isBareEmailAddress(email: string): boolean {
  // atext: the atom characters of RFC 5322 as Go's net/mail scans
  // them (apostrophe included, so o'brien@… is a valid local part).
  const isAtext = (ch: string): boolean =>
    /[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]/.test(ch) || ch > "\u007f";
  const isDotAtom = (value: string): boolean => {
    if (value === "") return false;
    for (const atom of value.split(".")) {
      if (atom === "") return false;
      for (const ch of atom) {
        if (!isAtext(ch)) return false;
      }
    }
    return true;
  };
  let local: string;
  let rest: string;
  if (email.startsWith('"')) {
    // Quoted-string local part: qtext (printable ASCII except the
    // quote and backslash, space included) and quoted pairs.
    let i = 1;
    let closed = false;
    while (i < email.length) {
      const ch = email[i];
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      if (ch === "\\") {
        const next = email[i + 1];
        if (next === undefined || next < " " || next === "\u007f") return false;
        i += 2;
        continue;
      }
      if (ch < " " || ch === "\u007f") return false;
      i++;
    }
    if (!closed) return false;
    local = email.slice(0, i);
    rest = email.slice(i);
  } else {
    const at = email.indexOf("@");
    if (at < 0) return false;
    local = email.slice(0, at);
    rest = email.slice(at);
    if (!isDotAtom(local)) return false;
  }
  if (local === "" || !rest.startsWith("@")) return false;
  const domain = rest.slice(1);
  if (domain.startsWith("[")) {
    // Address literal: Go's net/mail only accepts an IP literal
    // here (net.ParseIP inside the brackets), not arbitrary dtext.
    if (!domain.endsWith("]") || domain.length < 3) return false;
    return isIpLiteral(domain.slice(1, -1));
  }
  return isDotAtom(domain);
}

// isIpLiteral is net.ParseIP acceptance for the address-literal
// domain: dotted-quad IPv4 (no leading zeros) or IPv6 with at most
// one :: compression and an optional embedded IPv4 tail. Zones
// (%eth0) are ParseAddr's, not ParseIP's, and stay rejected.
function isIpLiteral(value: string): boolean {
  const isIpv4 = (v: string): boolean => {
    const parts = v.split(".");
    if (parts.length !== 4) return false;
    return parts.every(
      (part) =>
        /^[0-9]+$/.test(part) &&
        (part === "0" || !part.startsWith("0")) &&
        Number(part) <= 255,
    );
  };
  if (!value.includes(":")) {
    return isIpv4(value);
  }
  let rest = value;
  let embeddedV4 = false;
  const lastColon = rest.lastIndexOf(":");
  const tail = rest.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!isIpv4(tail)) return false;
    embeddedV4 = true;
    rest = rest.slice(0, lastColon + 1) + "0";
  }
  const halves = rest.split("::");
  if (halves.length > 2) return false;
  const groups = (half: string): string[] =>
    half === "" ? [] : half.split(":");
  const isGroup = (g: string): boolean => /^[0-9A-Fa-f]{1,4}$/.test(g);
  if (halves.length === 1) {
    const all = groups(halves[0]);
    return all.length === (embeddedV4 ? 7 : 8) && all.every(isGroup);
  }
  const head = groups(halves[0]);
  const tailGroups = groups(halves[1]);
  const total = head.length + tailGroups.length + (embeddedV4 ? 1 : 0);
  return total < 8 && head.every(isGroup) && tailGroups.every(isGroup);
}
