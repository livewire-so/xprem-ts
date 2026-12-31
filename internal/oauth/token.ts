// Port of internal/oauth/token.go. Go methods on OAuthService become
// standalone functions taking the service first (see authorize.ts).

import { baseUrl, configLogger } from "../../config/config.ts";
import { base64RawUrlEncode } from "../gostd/encoding_base64.ts";
import { jsonQuote } from "../gostd/encoding_json.ts";
import { errorf } from "../gostd/fmt.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import { byteLength, utf8Bytes } from "../gostd/strings.ts";
import {
  decodeAndExtractJWTToken,
  generateJWTToken,
} from "../crypto/jwt.ts";
import { ErrResourceNotFound } from "../repository/errors.ts";
import {
  InsertRefreshTokenParameters,
  RotateRefreshTokenParameters,
} from "../repository/refresh_token_postgres.ts";
import { parseUuid } from "../update/failed_ids.ts";
import { errorsAs, PortError } from "../types/errors.ts";
import {
  DashboardPrincipal,
  errAuthUnavailable,
  errSessionRevoked,
} from "../services/dashboard_auth_service.ts";
import { scopeMcp, type OAuthService } from "./service.ts";

// mcpSubject is what separates an MCP access token from every other JWT this
// server signs with the same secret; the dashboard tokens carry their own sub
// and each side's validation refuses the other's.
const mcpSubject = "mcp";

const accessTokenTtlNs = 3_600_000_000_000n;
const refreshTokenTtlNs = 7n * 24n * 3_600_000_000_000n;
// refreshReplayGrace covers a client racing itself; same semantics as the
// dashboard ledger.
const refreshReplayGraceNs = 30_000_000_000n;

// errInvalidGrant covers every way a code or refresh token can be refused;
// the token endpoint answers all of them with the RFC 6749 invalid_grant so
// a probe learns nothing about which check failed.
export const errInvalidGrant = new PortError("invalid grant", {
  code: "ErrInvalidGrant",
});

// resourceUrl is the RFC 8707 identifier of the MCP server, carried as the
// aud claim of every access token and required back at verification.
export function resourceUrl(): string {
  return baseUrl() + "/mcp";
}

// resourceMetadataUrl is where a 401 sends clients to discover how to
// authenticate (RFC 9728).
export function resourceMetadataUrl(): string {
  return baseUrl() + "/.well-known/oauth-protected-resource/mcp";
}

// McpClaims is the claim set of both MCP OAuth JWTs. type and id are only set
// on the refresh token, audience and scope only on the access token.
// Times are bigint Unix nanoseconds; marshal truncates to whole
// seconds, jwt.NewNumericDate's TimePrecision.
export class McpClaims {
  subject = "";
  audience: string[] | null = null;
  expiresAt: bigint | null = null;
  issuedAt: bigint | null = null;
  id = "";
  type = "";
  userId = "";
  sessionVersion = 0;
  scope = "";

  constructor(init?: Partial<McpClaims>) {
    Object.assign(this, init);
  }
}

// marshalMcpClaims is Go's json.Marshal of mcpClaims: embedded
// RegisteredClaims fields first (iss, sub, aud, exp, nbf, iat, jti,
// omitempty), a single audience as a bare string (ClaimStrings), then
// type/userId/sv/scope. Signed bytes are never re-serialized
// (PORTING.md section 4), so this string is what generateJWTToken
// signs verbatim.
export function marshalMcpClaims(claims: McpClaims): string {
  const parts: string[] = [];
  if (claims.subject !== "") {
    parts.push(`"sub":${jsonQuote(claims.subject)}`);
  }
  if (claims.audience !== null && claims.audience.length > 0) {
    parts.push(
      claims.audience.length === 1
        ? `"aud":${jsonQuote(claims.audience[0])}`
        : `"aud":[${claims.audience.map(jsonQuote).join(",")}]`,
    );
  }
  if (claims.expiresAt !== null) {
    parts.push(`"exp":${numericDateSeconds(claims.expiresAt)}`);
  }
  if (claims.issuedAt !== null) {
    parts.push(`"iat":${numericDateSeconds(claims.issuedAt)}`);
  }
  if (claims.id !== "") {
    parts.push(`"jti":${jsonQuote(claims.id)}`);
  }
  if (claims.type !== "") {
    parts.push(`"type":${jsonQuote(claims.type)}`);
  }
  parts.push(`"userId":${jsonQuote(claims.userId)}`);
  parts.push(`"sv":${claims.sessionVersion}`);
  if (claims.scope !== "") {
    parts.push(`"scope":${jsonQuote(claims.scope)}`);
  }
  return "{" + parts.join(",") + "}";
}

function numericDateSeconds(unixNs: bigint): string {
  // jwt.TimePrecision is one second; Truncate floors post-epoch times.
  const seconds =
    unixNs >= 0n
      ? unixNs / 1_000_000_000n
      : -((-unixNs + 999_999_999n) / 1_000_000_000n);
  return seconds.toString();
}

// parseMcpClaims decodes the verified claims record into McpClaims,
// fail-closed on type mismatches Go's struct decode would reject.
export function parseMcpClaims(record: Record<string, unknown>): McpClaims {
  const claims = new McpClaims();
  const stringField = (name: string): string => {
    const value = record[name];
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
      throw new PortError(
        `json: cannot unmarshal ${typeof value} into Go struct field mcpClaims.${name} of type string`,
      );
    }
    return value;
  };
  claims.subject = stringField("sub");
  const aud = record["aud"];
  if (typeof aud === "string") {
    claims.audience = [aud];
  } else if (Array.isArray(aud)) {
    claims.audience = aud.map((entry) => {
      if (typeof entry !== "string") {
        throw new PortError(
          "json: cannot unmarshal non-string into Go struct field mcpClaims.aud of type string",
        );
      }
      return entry;
    });
  } else if (aud !== undefined && aud !== null) {
    throw new PortError(
      "json: cannot unmarshal non-string into Go struct field mcpClaims.aud of type jwt.ClaimStrings",
    );
  }
  const exp = record["exp"];
  if (typeof exp === "number") {
    claims.expiresAt = BigInt(Math.trunc(exp)) * 1_000_000_000n;
  } else if (exp !== undefined && exp !== null) {
    throw new PortError(
      "json: cannot unmarshal non-number into Go struct field mcpClaims.exp of type jwt.NumericDate",
    );
  }
  const iat = record["iat"];
  if (typeof iat === "number") {
    claims.issuedAt = BigInt(Math.trunc(iat)) * 1_000_000_000n;
  }
  claims.id = stringField("jti");
  claims.type = stringField("type");
  claims.userId = stringField("userId");
  const sv = record["sv"];
  if (sv !== undefined && sv !== null) {
    if (typeof sv !== "number" || !Number.isInteger(sv)) {
      throw new PortError(
        "json: cannot unmarshal non-integer into Go struct field mcpClaims.sv of type int32",
      );
    }
    claims.sessionVersion = Number(BigInt.asIntN(32, BigInt(sv)));
  }
  claims.scope = stringField("scope");
  return claims;
}

// issueAccessToken mints the Bearer token the token endpoint hands out.
export async function issueAccessToken(
  service: OAuthService,
  principal: DashboardPrincipal,
): Promise<string> {
  const nowNs = service.clock.nowWallNs();
  try {
    return await generateJWTToken(
      service.secret,
      marshalMcpClaims(
        new McpClaims({
          subject: mcpSubject,
          audience: [resourceUrl()],
          expiresAt: nowNs + accessTokenTtlNs,
          issuedAt: nowNs,
          userId: principal.userId,
          sessionVersion: principal.sessionVersion,
          scope: scopeMcp,
        }),
      ),
    );
  } catch (err) {
    throw errorf("error while generating the mcp access token: %w", err);
  }
}

// TokenResponse is what the token endpoint returns for both grants.
export class TokenResponse {
  accessToken = "";
  refreshToken = "";
  expiresIn: bigint = 0n;
  scope = "";

  constructor(init?: Partial<TokenResponse>) {
    Object.assign(this, init);
  }
}

// ExchangeAuthorizationCodeRequest is the authorization_code grant as sent by
// the client.
export class ExchangeAuthorizationCodeRequest {
  code = "";
  clientId = "";
  redirectUri = "";
  codeVerifier = "";
  resource = "";

  constructor(init?: Partial<ExchangeAuthorizationCodeRequest>) {
    Object.assign(this, init);
  }
}

// constantTimeEqual is subtle.ConstantTimeCompare: 1 only for
// equal-length equal bytes, XOR-accumulated (PORTING.md section 9).
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// exchangeAuthorizationCode trades a consented code for a token pair. The code
// is consumed before anything is verified: a failed exchange must burn it, or
// its PKCE challenge could be brute-forced by retrying.
export async function exchangeAuthorizationCode(
  service: OAuthService,
  ctx: AbortSignal,
  req: ExchangeAuthorizationCodeRequest,
): Promise<TokenResponse> {
  if (parseUuid(req.code) === null) {
    throw errInvalidGrant;
  }
  const verifierLength = byteLength(req.codeVerifier);
  if (verifierLength < 43 || verifierLength > 128) {
    throw errInvalidGrant;
  }
  let code;
  try {
    code = await service.codeRepo.consumeOAuthAuthorizationCode(ctx, req.code);
  } catch (err) {
    if (errorsAs(err, ErrResourceNotFound) !== null) {
      throw errInvalidGrant;
    }
    throw errorf("%w: %v", errAuthUnavailable, err);
  }
  // The exchange must replay exactly what the user consented to.
  if (code.clientId !== req.clientId || code.redirectUri !== req.redirectUri) {
    throw errInvalidGrant;
  }
  if (req.resource !== "" && req.resource !== resourceUrl()) {
    throw errInvalidGrant;
  }
  const digest = sha256(utf8Bytes(req.codeVerifier));
  const challenge = base64RawUrlEncode(digest);
  if (
    !constantTimeEqual(utf8Bytes(challenge), utf8Bytes(code.codeChallenge))
  ) {
    throw errInvalidGrant;
  }

  const principal = await principalForUser(service, ctx, code.userId);
  const refreshRepo = requireRefreshRepo(service);
  const tokenId = service.newUuid();
  const expiresAt = service.clock.nowWallNs() + refreshTokenTtlNs;
  try {
    await refreshRepo.insertRefreshToken(
      ctx,
      new InsertRefreshTokenParameters({
        id: tokenId,
        userId: principal.userId,
        familyId: service.newUuid(),
        expiresAt,
      }),
    );
  } catch (err) {
    throw errorf("%w: %v", errAuthUnavailable, err);
  }
  try {
    await refreshRepo.deleteExpiredRefreshTokens(ctx, principal.userId);
  } catch (err) {
    configLogger().printf(
      "failed to purge expired refresh tokens for user %s: %v",
      principal.userId,
      err,
    );
  }
  return issueTokenPair(service, principal, tokenId, expiresAt);
}

// refreshAccessToken trades a refresh token for a new pair and spends the old
// one; rotation, replay grace and replay revocation mirror the dashboard's
// RefreshSession over the same ledger.
export async function refreshAccessToken(
  service: OAuthService,
  ctx: AbortSignal,
  tokenString: string,
): Promise<TokenResponse> {
  let claims: McpClaims;
  try {
    const decoded = await decodeAndExtractJWTToken(service.secret, tokenString, {
      clock: service.clock,
    });
    claims = parseMcpClaims(decoded.claims);
  } catch {
    throw errInvalidGrant;
  }
  if (claims.subject !== mcpSubject || claims.type !== "refreshToken") {
    throw errInvalidGrant;
  }
  if (claims.userId === "") {
    throw errInvalidGrant;
  }
  const principal = await principalForUser(service, ctx, claims.userId);
  if (principal.sessionVersion !== claims.sessionVersion) {
    throw errInvalidGrant;
  }
  const spentId = claims.id;
  if (spentId === "") {
    throw errInvalidGrant;
  }

  const refreshRepo = requireRefreshRepo(service);
  const successorId = service.newUuid();
  const expiresAt = service.clock.nowWallNs() + refreshTokenTtlNs;
  try {
    await refreshRepo.rotateRefreshToken(
      ctx,
      new RotateRefreshTokenParameters({
        oldId: spentId,
        newId: successorId,
        expiresAt,
      }),
    );
  } catch (err) {
    if (errorsAs(err, ErrResourceNotFound) === null) {
      throw errorf("%w: %v", errAuthUnavailable, err);
    }
    return refreshReplayPath(service, ctx, principal, spentId);
  }
  try {
    await refreshRepo.deleteExpiredRefreshTokens(ctx, principal.userId);
  } catch (err) {
    configLogger().printf(
      "failed to purge expired refresh tokens for user %s: %v",
      principal.userId,
      err,
    );
  }
  return issueTokenPair(service, principal, successorId, expiresAt);
}

async function refreshReplayPath(
  service: OAuthService,
  ctx: AbortSignal,
  principal: DashboardPrincipal,
  spentId: string,
): Promise<TokenResponse> {
  const refreshRepo = requireRefreshRepo(service);
  // The rotation refused the token; find out why from its row.
  let spent;
  try {
    spent = await refreshRepo.getRefreshToken(ctx, spentId, refreshReplayGraceNs);
  } catch (err) {
    if (errorsAs(err, ErrResourceNotFound) !== null) {
      throw errInvalidGrant;
    }
    throw errorf("%w: %v", errAuthUnavailable, err);
  }
  if (spent.usedAt === null) {
    throw errInvalidGrant;
  }
  if (spent.usedRecently && spent.replacedBy !== null) {
    // Same client racing itself within refreshReplayGrace: hand back the
    // successor already written instead of minting a second one.
    let successor;
    try {
      successor = await refreshRepo.getRefreshToken(
        ctx,
        spent.replacedBy,
        refreshReplayGraceNs,
      );
    } catch (err) {
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        throw errInvalidGrant;
      }
      throw errorf("%w: %v", errAuthUnavailable, err);
    }
    if (successor.usedAt !== null) {
      // Double rotation: the successor was already spent too, so the
      // chain has forked — one of the presenters is not the client
      // that raced itself. Treat it as replay, not as grace.
      await revokeAfterReplay(service, ctx, principal, spent);
      throw errInvalidGrant;
    }
    if (successor.expiresAt <= service.clock.nowWallNs()) {
      throw errInvalidGrant;
    }
    return issueTokenPair(service, principal, successor.id, successor.expiresAt);
  }

  // Spent long ago and presented again: a stolen credential.
  await revokeAfterReplay(service, ctx, principal, spent);
  throw errInvalidGrant;
}

// revokeAfterReplay kills every session of the account, not just
// this family. Failure policy: the session-version bump runs first
// (it alone invalidates every token, family included), then the
// family delete. Each step retries a bounded number of times; a
// step that still fails propagates as errAuthUnavailable (the token
// endpoint answers 500) instead of being logged and swallowed —
// and because a failed bump leaves the family rows in place, the
// client's retry re-enters this path and retries the revocation
// rather than finding the evidence deleted.
async function revokeAfterReplay(
  service: OAuthService,
  ctx: AbortSignal,
  principal: DashboardPrincipal,
  spent: { userId: string; familyId: string },
): Promise<void> {
  const refreshRepo = requireRefreshRepo(service);
  const userRepo = service.userRepo;
  if (userRepo === null) {
    throw errorf(
      "%w: %v",
      errAuthUnavailable,
      new PortError("no user repository"),
    );
  }
  await retryRevocationStep(
    () => userRepo.bumpUserSessionVersion(ctx, principal.userId),
    "revoke the sessions of user %s after a replay",
    principal.userId,
  );
  await retryRevocationStep(
    () => refreshRepo.deleteRefreshTokenFamily(ctx, spent.familyId),
    "revoke oauth refresh token family %s after a replay",
    spent.familyId,
  );
  configLogger().printf(
    "🚨 [OAUTH] refresh token replay for user %s: family %s revoked, every session of the account invalidated",
    spent.userId,
    spent.familyId,
  );
}

async function retryRevocationStep(
  step: () => Promise<void>,
  what: string,
  subject: string,
): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await step();
      return;
    } catch (err) {
      lastError = err;
      configLogger().printf(
        "failed to " + what + " (attempt %d): %v",
        subject,
        attempt + 1,
        err,
      );
    }
  }
  throw errorf("%w: %v", errAuthUnavailable, lastError);
}

// principalForUser re-reads the account; every grant dies with it.
export async function principalForUser(
  service: OAuthService,
  ctx: AbortSignal,
  userId: string,
): Promise<DashboardPrincipal> {
  const userRepo = service.userRepo;
  if (userRepo === null) {
    // Go dereferences the nil repository and panics; fail closed
    // instead of minting for an unread account.
    throw errorf("%w: %v", errAuthUnavailable, new PortError("no user repository"));
  }
  let user;
  try {
    user = await userRepo.getUserById(ctx, userId);
  } catch (err) {
    if (errorsAs(err, ErrResourceNotFound) !== null) {
      throw errInvalidGrant;
    }
    throw errorf("%w: %v", errAuthUnavailable, err);
  }
  if (!user.enabled) {
    throw errInvalidGrant;
  }
  return new DashboardPrincipal({
    userId: user.id,
    email: user.email,
    isAdmin: user.isAdmin,
    sessionVersion: user.sessionVersion,
  });
}

function requireRefreshRepo(service: OAuthService) {
  if (service.refreshRepo === null) {
    throw errorf(
      "%w: %v",
      errAuthUnavailable,
      new PortError("no refresh token repository"),
    );
  }
  return service.refreshRepo;
}

export async function issueTokenPair(
  service: OAuthService,
  principal: DashboardPrincipal,
  tokenId: string,
  expiresAt: bigint,
): Promise<TokenResponse> {
  const accessToken = await issueAccessToken(service, principal);
  let refreshToken: string;
  try {
    refreshToken = await generateJWTToken(
      service.secret,
      marshalMcpClaims(
        new McpClaims({
          subject: mcpSubject,
          expiresAt,
          issuedAt: service.clock.nowWallNs(),
          id: tokenId,
          type: "refreshToken",
          userId: principal.userId,
          sessionVersion: principal.sessionVersion,
        }),
      ),
    );
  } catch (err) {
    throw errorf("error while generating the mcp refresh token: %w", err);
  }
  return new TokenResponse({
    accessToken,
    refreshToken,
    expiresIn: accessTokenTtlNs / 1_000_000_000n,
    scope: scopeMcp,
  });
}

// authenticateMcpToken validates an access token and re-reads the account
// behind it, mirroring what AuthenticateSession does for dashboard JWTs: the
// signature proves the token was valid when minted, the user row says whether
// it still is. The returned time is the token's expiration (bigint
// Unix nanoseconds).
export async function authenticateMcpToken(
  service: OAuthService,
  ctx: AbortSignal,
  tokenString: string,
): Promise<{ principal: DashboardPrincipal; expiresAt: bigint }> {
  const decoded = await decodeAndExtractJWTToken(service.secret, tokenString, {
    clock: service.clock,
  });
  const claims = parseMcpClaims(decoded.claims);
  if (claims.subject !== mcpSubject) {
    throw new PortError("invalid token subject");
  }
  // Access tokens carry no type and exactly the mcp scope; a token
  // minted for another purpose (the refresh type above all) or with
  // a different scope is not an access token even if its audience
  // happens to match.
  if (claims.type !== "") {
    throw new PortError("invalid token type");
  }
  if (claims.scope !== scopeMcp) {
    throw new PortError("invalid token scope");
  }
  if (
    claims.audience === null ||
    claims.audience.length !== 1 ||
    claims.audience[0] !== resourceUrl()
  ) {
    throw new PortError("invalid token audience");
  }
  if (claims.expiresAt === null) {
    throw new PortError("invalid token expiration");
  }
  const expiresAt = claims.expiresAt;
  if (claims.userId === "") {
    throw errSessionRevoked;
  }

  const userRepo = service.userRepo;
  if (userRepo === null) {
    throw errorf("%w: %v", errAuthUnavailable, new PortError("no user repository"));
  }
  let user;
  try {
    user = await userRepo.getUserById(ctx, claims.userId);
  } catch (err) {
    if (errorsAs(err, ErrResourceNotFound) !== null) {
      throw errSessionRevoked;
    }
    throw errorf("%w: %v", errAuthUnavailable, err);
  }
  if (!user.enabled || user.sessionVersion !== claims.sessionVersion) {
    throw errSessionRevoked;
  }
  return {
    principal: new DashboardPrincipal({
      userId: user.id,
      email: user.email,
      isAdmin: user.isAdmin,
      sessionVersion: user.sessionVersion,
    }),
    expiresAt,
  };
}
