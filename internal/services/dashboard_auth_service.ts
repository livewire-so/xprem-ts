// Port of internal/services/dashboard_auth_service.go.

import { getEnv } from "../../config/config.ts";
import {
  actionUserLogin,
  actorUser,
  Event,
  outcomeFailure,
  outcomeSuccess,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import { decodeAndExtractJWTToken, generateJWTToken } from "../crypto/jwt.ts";
import { verifyPassword } from "../crypto/password.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import { hexEncodeToString } from "../gostd/encoding_hex.ts";
import { jsonQuote } from "../gostd/encoding_json.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { ErrResourceNotFound } from "../repository/errors.ts";
import {
  InsertRefreshTokenParameters,
  RefreshToken,
  RotateRefreshTokenParameters,
} from "../repository/refresh_token_postgres.ts";
import { normalizeEmail, User } from "../repository/user_postgres.ts";
import { errorsAs, errorsIs, PortError } from "../types/errors.ts";
import { recordAuditEvent } from "./audit_events.ts";
import { wrapError } from "./branch_service.ts";
import {
  logPrintf,
  newUuidString,
  servicesClock,
  type ServiceContext,
} from "./request_context.ts";
import type { UserRepository } from "./user_service.ts";

// DashboardAuthService owns the admin dashboard's own session
// credentials: a short-lived session JWT and a long-lived refresh
// JWT, minted after login. Every verification failure is a refusal
// (fail-closed); an unreachable account store is errAuthUnavailable,
// never a silent pass.
export class DashboardAuthService {
  secret: string;
  userRepoInternal: UserRepository | null;
  // refreshTokensInternal is null in stateless mode, where the
  // refresh token stays the unrotated 7-day credential.
  refreshTokensInternal: RefreshTokenRepository | null;
  onAuditEventInternal: RecordFunc | null = null;
  // ssoEnforcedInternal is null unless the enterprise wiring injects
  // it, meaning SSO is never enforced. An injected signal that
  // throws propagates: it never reads as "not enforced".
  ssoEnforcedInternal: ((ctx: ServiceContext) => boolean) | null = null;

  constructor(
    userRepo: UserRepository | null,
    refreshTokens: RefreshTokenRepository | null,
    secret?: string,
  ) {
    this.secret = secret ?? getEnv("JWT_SECRET");
    this.userRepoInternal = userRepo;
    this.refreshTokensInternal = refreshTokens;
  }

  setSsoEnforced(
    enforced: ((ctx: ServiceContext) => boolean) | null,
  ): void {
    this.ssoEnforcedInternal = enforced;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  statelessClaimsAreCurrent(claims: SessionClaims): boolean {
    if (this.userRepoInternal !== null) {
      return true;
    }
    return claims.passwordVersion === statelessPasswordVersion();
  }

  statelessPasswordVersionClaim(): string {
    if (this.userRepoInternal === null) {
      return statelessPasswordVersion();
    }
    return "";
  }

  async generateSessionToken(principal: DashboardPrincipal): Promise<string> {
    const nowSec = nowUnixSeconds();
    const claims = new SessionClaims({
      subject: dashboardSubject,
      expiresAt: nowSec + sessionTokenTtlSeconds,
      issuedAt: nowSec,
      type: "token",
      userId: principal.userId,
      email: principal.email,
      isAdmin: principal.isAdmin,
      sessionVersion: principal.sessionVersion,
      passwordVersion: this.statelessPasswordVersionClaim(),
    });
    try {
      return await generateJWTToken(this.secret, marshalSessionClaims(claims));
    } catch (err) {
      throw wrapError("error while generating the jwt token", err);
    }
  }

  async generateRefreshToken(
    principal: DashboardPrincipal,
    tokenId: string,
    expiresAtNs: bigint,
  ): Promise<string> {
    const claims = new SessionClaims({
      subject: dashboardSubject,
      expiresAt: Number(expiresAtNs / 1_000_000_000n),
      issuedAt: nowUnixSeconds(),
      id: tokenId,
      type: "refreshToken",
      userId: principal.userId,
      email: principal.email,
      sessionVersion: principal.sessionVersion,
      passwordVersion: this.statelessPasswordVersionClaim(),
    });
    try {
      return await generateJWTToken(this.secret, marshalSessionClaims(claims));
    } catch (err) {
      throw wrapError("error while generating the jwt token", err);
    }
  }

  // issueSessionPair mints the two JWTs for a refresh token whose
  // ledger row has already been written (or, in stateless mode, for
  // no row at all).
  async issueSessionPair(
    principal: DashboardPrincipal,
    tokenId: string,
    expiresAtNs: bigint,
  ): Promise<DashboardSession> {
    const token = await this.generateSessionToken(principal);
    const refreshToken = await this.generateRefreshToken(
      principal,
      tokenId,
      expiresAtNs,
    );
    return new DashboardSession({ token, refreshToken });
  }

  // startSession opens a new refresh chain: a sign-in, whether by
  // password, by SSO, or the replacement handed back after a
  // password change.
  async startSession(
    ctx: ServiceContext,
    principal: DashboardPrincipal,
  ): Promise<DashboardSession> {
    const expiresAtNs =
      servicesClock().nowWallNs() + BigInt(refreshTokenTtlSeconds) * 1_000_000_000n;
    if (this.refreshTokensInternal === null) {
      return this.issueSessionPair(principal, "", expiresAtNs);
    }
    const tokenId = newUuidString();
    try {
      await this.refreshTokensInternal.insertRefreshToken(
        ctx.signal,
        new InsertRefreshTokenParameters({
          id: tokenId,
          userId: principal.userId,
          familyId: newUuidString(),
          expiresAt: expiresAtNs,
        }),
      );
    } catch (err) {
      throw authUnavailable(err);
    }
    try {
      await this.refreshTokensInternal.deleteExpiredRefreshTokens(
        ctx.signal,
        principal.userId,
      );
    } catch (err) {
      logPrintf("failed to purge expired refresh tokens for user %s: %v", principal.userId, err);
    }
    return this.issueSessionPair(principal, tokenId, expiresAtNs);
  }

  // principalForUser is the single choke point every database-backed
  // sign-in path goes through, which is why the enabled check lives
  // here.
  async principalForUser(
    ctx: ServiceContext,
    user: User,
  ): Promise<DashboardPrincipal> {
    if (!user.enabled) {
      throw errAccountPendingApproval;
    }
    try {
      await (this.userRepoInternal as UserRepository).touchUserLastConnected(
        ctx.signal,
        user.id,
      );
    } catch (err) {
      logPrintf("failed to record last connection for user %s: %v", user.id, err);
    }
    return new DashboardPrincipal({
      userId: user.id,
      email: user.email,
      isAdmin: user.isAdmin,
      sessionVersion: user.sessionVersion,
    });
  }

  async resolveLoginPrincipal(
    ctx: ServiceContext,
    email: string,
    password: string,
  ): Promise<DashboardPrincipal> {
    if (this.userRepoInternal === null) {
      return resolveStatelessPrincipal(email, password);
    }
    let user: User;
    try {
      user = await this.userRepoInternal.getUserByEmail(ctx.signal, email);
    } catch (err) {
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        // Burn the same bcrypt cost as a real comparison so timing
        // cannot enumerate which emails exist.
        await verifyPassword(unknownUserPasswordHash, password);
        throw new PortError("invalid credentials");
      }
      throw authUnavailable(err);
    }
    if (user.passwordHash === "") {
      // SSO-provisioned accounts carry an empty hash; burn the same
      // bcrypt cost rather than leak via timing.
      await verifyPassword(unknownUserPasswordHash, password);
      throw new PortError("invalid credentials");
    }
    if (!(await verifyPassword(user.passwordHash, password))) {
      throw new PortError("invalid credentials");
    }
    if (
      this.ssoEnforcedInternal !== null &&
      this.ssoEnforcedInternal(ctx) &&
      !user.isAdmin
    ) {
      throw errPasswordLoginDisabledBySso;
    }
    return this.principalForUser(ctx, user);
  }

  // resolveRefreshPrincipal re-resolves the account behind a refresh
  // token by its immutable user id, never by email.
  async resolveRefreshPrincipal(
    ctx: ServiceContext,
    userId: string,
  ): Promise<DashboardPrincipal> {
    if (userId === "") {
      throw new PortError("invalid token");
    }
    let user: User;
    try {
      user = await (this.userRepoInternal as UserRepository).getUserById(
        ctx.signal,
        userId,
      );
    } catch (err) {
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        throw new PortError("invalid credentials");
      }
      throw authUnavailable(err);
    }
    return this.principalForUser(ctx, user);
  }

  async loginWithEmailPassword(
    ctx: ServiceContext,
    email: string,
    password: string,
  ): Promise<DashboardSession> {
    let principal: DashboardPrincipal;
    try {
      principal = await this.resolveLoginPrincipal(ctx, email, password);
    } catch (err) {
      this.recordLoginFailure(ctx, email, err);
      throw err;
    }
    this.recordLoginSuccess(ctx, principal);
    return this.startSession(ctx, principal);
  }

  recordLoginSuccess(ctx: ServiceContext, principal: DashboardPrincipal): void {
    if (this.onAuditEventInternal === null) {
      return;
    }
    recordAuditEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        actorType: actorUser,
        actorId: principal.userId,
        actorDisplay: principal.email,
        action: actionUserLogin,
        targetType: "user",
        targetId: principal.userId,
        targetDisplay: principal.email,
        outcome: outcomeSuccess,
      }),
    );
  }

  // recordLoginFailure records rejected credentials. Infrastructure
  // failures (database down, missing ADMIN_EMAIL) are not sign-in
  // attempts and stay out of the log.
  recordLoginFailure(ctx: ServiceContext, email: string, err: unknown): void {
    if (
      this.onAuditEventInternal === null ||
      errorsIs(err, errAuthUnavailable) ||
      errorsIs(err, errAdminEmailNotSet)
    ) {
      return;
    }
    let reason = "invalid_credentials";
    if (errorsIs(err, errPasswordLoginDisabledBySso)) {
      reason = "sso_enforced";
    } else if (errorsIs(err, errAccountPendingApproval)) {
      reason = "pending_approval";
    }
    recordAuditEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        actorType: actorUser,
        actorDisplay: email,
        action: actionUserLogin,
        targetType: "user",
        targetDisplay: email,
        outcome: outcomeFailure,
        metadata: new Map([["reason", reason]]),
      }),
    );
  }

  // issueSession mints the standard dashboard JWT pair for an
  // account authenticated by other means than a password, such as
  // the enterprise SSO callback. The callback itself is enterprise
  // wiring; without a user repository this refuses (fail-closed).
  async issueSession(ctx: ServiceContext, user: User): Promise<DashboardSession> {
    if (this.userRepoInternal === null) {
      throw new PortError(
        "sessions can only be issued for database-backed accounts",
      );
    }
    const principal = await this.principalForUser(ctx, user);
    return this.startSession(ctx, principal);
  }

  // validateSession accepts only a dashboard session JWT and returns
  // who it was minted for, purely from the claims. It does not check
  // the account still exists; authenticateSession does.
  async validateSession(tokenString: string): Promise<DashboardPrincipal> {
    const claims = await this.decodeSessionClaims(tokenString);
    if (claims.type !== "token") {
      throw new PortError("invalid token type");
    }
    if (claims.subject !== dashboardSubject) {
      throw new PortError("invalid token subject");
    }
    if (!this.statelessClaimsAreCurrent(claims)) {
      throw errSessionRevoked;
    }
    return new DashboardPrincipal({
      userId: claims.userId,
      email: claims.email,
      isAdmin: claims.isAdmin,
      sessionVersion: claims.sessionVersion,
    });
  }

  async decodeSessionClaims(tokenString: string): Promise<SessionClaims> {
    const token = await decodeAndExtractJWTToken(this.secret, tokenString, {
      clock: servicesClock(),
    });
    return sessionClaimsFromJwt(token.claims);
  }

  // authenticateSession validates the token and re-reads the account
  // behind it, so a session dies as soon as the account is deleted,
  // disabled, or demoted.
  async authenticateSession(
    ctx: ServiceContext,
    tokenString: string,
  ): Promise<DashboardPrincipal> {
    const principal = await this.validateSession(tokenString);
    if (this.userRepoInternal === null) {
      return principal;
    }
    if (principal.userId === "") {
      // A stateless-deployment token names no user and cannot
      // authenticate here.
      throw errSessionRevoked;
    }
    let user: User;
    try {
      user = await this.userRepoInternal.getUserById(ctx.signal, principal.userId);
    } catch (err) {
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        throw errSessionRevoked;
      }
      throw authUnavailable(err);
    }
    if (!user.enabled || user.sessionVersion !== principal.sessionVersion) {
      throw errSessionRevoked;
    }
    return new DashboardPrincipal({
      userId: user.id,
      email: user.email,
      isAdmin: user.isAdmin,
      sessionVersion: user.sessionVersion,
    });
  }

  // refreshSession trades a refresh token for a new pair and spends
  // the old one. The account re-resolution runs before the spend so a
  // database outage leaves the caller's token intact.
  async refreshSession(
    ctx: ServiceContext,
    tokenString: string,
  ): Promise<DashboardSession> {
    const claims = await this.decodeSessionClaims(tokenString);
    if (claims.type !== "refreshToken") {
      throw new PortError("invalid token type");
    }
    if (claims.subject !== dashboardSubject) {
      throw new PortError("invalid token subject");
    }

    if (this.userRepoInternal === null) {
      if (!this.statelessClaimsAreCurrent(claims)) {
        throw errSessionRevoked;
      }
      const principal = resolveStatelessPrincipal(claims.email, null);
      return this.startSession(ctx, principal);
    }

    const principal = await this.resolveRefreshPrincipal(ctx, claims.userId);
    if (principal.sessionVersion !== claims.sessionVersion) {
      throw errSessionRevoked;
    }
    if (this.refreshTokensInternal === null) {
      return this.startSession(ctx, principal);
    }
    const spentId = claims.id;
    if (spentId === "") {
      // Minted before rotation existed, or forged: no ledger row
      // names it.
      throw errSessionRevoked;
    }

    const successorId = newUuidString();
    const expiresAtNs =
      servicesClock().nowWallNs() + BigInt(refreshTokenTtlSeconds) * 1_000_000_000n;
    try {
      await this.refreshTokensInternal.rotateRefreshToken(
        ctx.signal,
        new RotateRefreshTokenParameters({
          oldId: spentId,
          newId: successorId,
          expiresAt: expiresAtNs,
        }),
      );
    } catch (err) {
      if (errorsAs(err, ErrResourceNotFound) === null) {
        throw authUnavailable(err);
      }
      return this.refreshAfterRefusedRotation(ctx, principal, spentId);
    }
    try {
      await this.refreshTokensInternal.deleteExpiredRefreshTokens(
        ctx.signal,
        principal.userId,
      );
    } catch (err) {
      logPrintf("failed to purge expired refresh tokens for user %s: %v", principal.userId, err);
    }
    return this.issueSessionPair(principal, successorId, expiresAtNs);
  }

  async refreshAfterRefusedRotation(
    ctx: ServiceContext,
    principal: DashboardPrincipal,
    spentId: string,
  ): Promise<DashboardSession> {
    const refreshTokens = this.refreshTokensInternal as RefreshTokenRepository;
    // The rotation refused the token; find out why from its row.
    let spent: RefreshToken;
    try {
      spent = await refreshTokens.getRefreshToken(
        ctx.signal,
        spentId,
        refreshReplayGraceNs,
      );
    } catch (err) {
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        throw errSessionRevoked;
      }
      throw authUnavailable(err);
    }
    // The ledger row must belong to the account the token claims:
    // a mismatch is a corrupt or forged binding, and neither the
    // grace successor nor the replay revocation may act on another
    // account's chain on this principal's say-so.
    if (spent.userId !== principal.userId) {
      logPrintf(
        "🚨 [AUTH] refresh token %s belongs to a different account than its claims; refusing",
        spentId,
      );
      throw errSessionRevoked;
    }
    if (spent.usedAt === null) {
      throw errSessionRevoked;
    }
    if (spent.usedRecently && spent.replacedBy !== null) {
      // Same client racing itself within the grace: hand back the
      // successor already written instead of minting a second one.
      let successor: RefreshToken;
      try {
        successor = await refreshTokens.getRefreshToken(
          ctx.signal,
          spent.replacedBy,
          refreshReplayGraceNs,
        );
      } catch (err) {
        if (errorsAs(err, ErrResourceNotFound) !== null) {
          throw errSessionRevoked;
        }
        throw authUnavailable(err);
      }
      if (
        successor.usedAt !== null ||
        successor.userId !== principal.userId ||
        successor.familyId !== spent.familyId
      ) {
        throw errSessionRevoked;
      }
      return this.issueSessionPair(principal, successor.id, successor.expiresAt);
    }

    // Spent long ago and presented again: a stolen credential. Bump
    // the account's generation to kill every session, not just this
    // family. Both revocations are attempted, but a failure is
    // surfaced as auth-unavailable (500) instead of being logged
    // and then reported as a successful revocation: the caller and
    // the operator must not believe sessions died when they did not.
    const revocationFailures: unknown[] = [];
    try {
      await refreshTokens.deleteRefreshTokenFamily(ctx.signal, spent.familyId);
    } catch (err) {
      logPrintf("failed to revoke refresh token family %s after a replay: %v", spent.familyId, err);
      revocationFailures.push(err);
    }
    try {
      await (this.userRepoInternal as UserRepository).bumpUserSessionVersion(
        ctx.signal,
        principal.userId,
      );
    } catch (err) {
      logPrintf("failed to revoke the sessions of user %s after a replay: %v", principal.userId, err);
      revocationFailures.push(err);
    }
    if (revocationFailures.length > 0) {
      logPrintf(
        "🚨 [AUTH] refresh token replay for user %s: family %s revocation INCOMPLETE (%d failure(s)); sessions may still be live",
        spent.userId,
        spent.familyId,
        revocationFailures.length,
      );
      throw authUnavailable(revocationFailures[0]);
    }
    logPrintf(
      "🚨 [AUTH] refresh token replay for user %s: family %s revoked, every session of the account invalidated",
      spent.userId,
      spent.familyId,
    );
    throw errRefreshTokenReuse;
  }
}

export function newDashboardAuthService(
  userRepo: UserRepository | null,
  refreshTokens: RefreshTokenRepository | null,
): DashboardAuthService {
  return new DashboardAuthService(userRepo, refreshTokens);
}

// DashboardSession is the JWT pair handed to the dashboard on login
// or refresh.
export class DashboardSession {
  token = "";
  refreshToken = "";

  constructor(init?: Partial<DashboardSession>) {
    Object.assign(this, init);
  }
}

// DashboardPrincipal identifies who is behind a validated dashboard
// session. userId is empty in stateless mode, where the ADMIN_EMAIL
// account is not a database row.
export class DashboardPrincipal {
  userId = "";
  email = "";
  isAdmin = false;
  // sessionVersion is always 0 in stateless mode.
  sessionVersion = 0;

  constructor(init?: Partial<DashboardPrincipal>) {
    Object.assign(this, init);
  }
}

// RefreshTokenRepository is the refresh-token rotation ledger. Like
// UserRepository it only exists on the control plane.
export interface RefreshTokenRepository {
  insertRefreshToken(
    ctx: AbortSignal,
    params: InsertRefreshTokenParameters,
  ): Promise<void>;
  // rotateRefreshToken retires one token and issues its successor in
  // the same family, atomically.
  rotateRefreshToken(
    ctx: AbortSignal,
    params: RotateRefreshTokenParameters,
  ): Promise<RefreshToken>;
  getRefreshToken(
    ctx: AbortSignal,
    id: string,
    replayGraceNs: bigint,
  ): Promise<RefreshToken>;
  deleteRefreshTokenFamily(ctx: AbortSignal, familyId: string): Promise<void>;
  deleteExpiredRefreshTokens(ctx: AbortSignal, userId: string): Promise<void>;
}

// errAdminEmailNotSet is surfaced verbatim to the login response.
export const errAdminEmailNotSet = new PortError(
  "ADMIN_EMAIL is not set: stateless mode logs into the dashboard with ADMIN_EMAIL and ADMIN_PASSWORD. Set ADMIN_EMAIL on the server and retry",
  { code: "ErrAdminEmailNotSet" },
);

export const errPasswordLoginDisabledBySso = new PortError(
  "password sign-in is disabled while SSO is active: sign in with SSO instead",
  { code: "ErrPasswordLoginDisabledBySSO" },
);

export const errAccountPendingApproval = new PortError(
  "this account is waiting for an administrator to approve it",
  { code: "ErrAccountPendingApproval" },
);

// dashboardSubject scopes every dashboard JWT to the dashboard
// itself, which keeps the upload tokens minted by the local bucket
// (signed with the same JWT_SECRET) from being accepted here.
export const dashboardSubject = "admin-dashboard";

export const sessionTokenTtlSeconds = 2 * 3600;
export const refreshTokenTtlSeconds = 7 * 24 * 3600;

// refreshReplayGraceNs covers requests racing to refresh the same
// expiring token.
export const refreshReplayGraceNs = 30n * 1_000_000_000n;

export const errSessionRevoked = new PortError(
  "this session is no longer valid: sign in again",
  { code: "ErrSessionRevoked" },
);

export const errRefreshTokenReuse = new PortError(
  "this refresh token was already used: every session from that sign-in has been revoked",
  { code: "ErrRefreshTokenReuse" },
);

// errAuthUnavailable marks login/refresh failures caused by the
// account store being unreachable, which the handlers must surface
// as a 500.
export const errAuthUnavailable = new PortError(
  "could not verify the account against the database",
  { code: "ErrAuthUnavailable" },
);

function authUnavailable(err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  return new PortError(`${errAuthUnavailable.message}: ${detail}`, {
    causes: [errAuthUnavailable, err],
  });
}

// statelessPasswordVersion fingerprints ADMIN_PASSWORD. Stateless
// mode has no ledger to revoke a session through and the JWT secret
// is not derived from the password, so this claim is what makes
// changing ADMIN_PASSWORD retire the sessions minted under the old
// one.
export function statelessPasswordVersion(): string {
  const sum = sha256(utf8Bytes(getEnv("ADMIN_PASSWORD")));
  return hexEncodeToString(sum.slice(0, 8));
}

// SessionClaims is the claim set of both dashboard session JWTs.
// sessionVersion is absent on a token minted before it existed, which
// reads as generation 0.
export class SessionClaims {
  subject = "";
  expiresAt = 0;
  issuedAt = 0;
  id = "";
  type = "";
  userId = "";
  email = "";
  isAdmin = false;
  sessionVersion = 0;
  // passwordVersion is only set in stateless mode.
  passwordVersion = "";

  constructor(init?: Partial<SessionClaims>) {
    Object.assign(this, init);
  }
}

// marshalSessionClaims is Go's struct-claims JSON in field order:
// RegisteredClaims (sub, exp, iat, jti) then the session fields,
// omitempty on isAdmin and pv. The signed bytes are these bytes.
export function marshalSessionClaims(claims: SessionClaims): string {
  const parts: string[] = [];
  if (claims.subject !== "") parts.push('"sub":' + jsonQuote(claims.subject));
  if (claims.expiresAt !== 0) parts.push('"exp":' + String(claims.expiresAt));
  if (claims.issuedAt !== 0) parts.push('"iat":' + String(claims.issuedAt));
  if (claims.id !== "") parts.push('"jti":' + jsonQuote(claims.id));
  parts.push('"type":' + jsonQuote(claims.type));
  parts.push('"userId":' + jsonQuote(claims.userId));
  parts.push('"email":' + jsonQuote(claims.email));
  if (claims.isAdmin) parts.push('"isAdmin":true');
  parts.push('"sv":' + String(claims.sessionVersion));
  if (claims.passwordVersion !== "") {
    parts.push('"pv":' + jsonQuote(claims.passwordVersion));
  }
  return "{" + parts.join(",") + "}";
}

export function sessionClaimsFromJwt(
  claims: Record<string, unknown>,
): SessionClaims {
  const text = (key: string): string =>
    typeof claims[key] === "string" ? (claims[key] as string) : "";
  const num = (key: string): number =>
    typeof claims[key] === "number" ? (claims[key] as number) : 0;
  return new SessionClaims({
    subject: text("sub"),
    expiresAt: num("exp"),
    issuedAt: num("iat"),
    id: text("jti"),
    type: text("type"),
    userId: text("userId"),
    email: text("email"),
    isAdmin: claims["isAdmin"] === true,
    sessionVersion: Math.trunc(num("sv")),
    passwordVersion: text("pv"),
  });
}

// resolveStatelessPrincipal checks credentials against ADMIN_EMAIL
// and ADMIN_PASSWORD. When password is null only the account's
// existence is resolved, for the refresh path.
export function resolveStatelessPrincipal(
  email: string,
  password: string | null,
): DashboardPrincipal {
  const adminEmail = normalizeEmail(getEnv("ADMIN_EMAIL"));
  if (adminEmail === "") {
    throw errAdminEmailNotSet;
  }
  const adminPassword = getEnv("ADMIN_PASSWORD");
  if (adminPassword === "") {
    throw new PortError("admin password is not set, all requests will be rejected");
  }
  if (normalizeEmail(email) !== adminEmail) {
    throw new PortError("invalid credentials");
  }
  if (password !== null && !constantTimeEqual(password, adminPassword)) {
    throw new PortError("invalid credentials");
  }
  return new DashboardPrincipal({ email: adminEmail, isAdmin: true });
}

// Go compares the stateless password with !=; the port compares in
// constant time for equal-length inputs (section 9), a recorded
// hardening that changes no accept/reject outcome.
function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = utf8Bytes(a);
  const bBytes = utf8Bytes(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

// unknownUserPasswordHash is a throwaway bcrypt hash checked when a
// login names an email with no account, so timing cannot enumerate
// accounts.
export const unknownUserPasswordHash =
  "$2a$10$RTxsxJsH5d9yZcM.fDe/kOv28rciQYAnNBOrK0frmWJPZGH1pTzhO";

function nowUnixSeconds(): number {
  return Number(servicesClock().nowWallNs() / 1_000_000_000n);
}
