// Port of internal/oauth/service.go.
//
// Pending seam: DashboardPrincipal, RefreshTokenRepository,
// errAuthUnavailable and errSessionRevoked are services-package
// declarations (dashboard_auth_service.go) whose shard has not landed
// in this base. They are declared here with Go's exact shapes and
// messages so this package compiles and is judged on its own; at
// integration they move to internal/services/dashboard_auth_service.ts
// and these copies are deleted, preserving sentinel identity — two
// same-named sentinels must never coexist (PORTING.md section 5).

import { getEnv } from "../../config/config.ts";
import { errorf } from "../gostd/fmt.ts";
import { parseUrl, type Url } from "../gostd/net_url.ts";
import { byteLength, trimSpace } from "../gostd/strings.ts";
import { newUuidString } from "../repository/pgtypes.ts";
import {
  InsertOAuthClientParameters,
  type OAuthClient,
} from "../repository/oauth_client_postgres.ts";
import type {
  InsertOAuthAuthorizationCodeParameters,
  OAuthAuthorizationCode,
} from "../repository/oauth_code_postgres.ts";
import type {
  InsertRefreshTokenParameters,
  RefreshToken,
  RotateRefreshTokenParameters,
} from "../repository/refresh_token_postgres.ts";
import type { User } from "../repository/user_postgres.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";

const maxRedirectUris = 10;
const maxRedirectUriLen = 512;
const maxClientNameLen = 256;
const fallbackClientName = "MCP client";

// scopeMcp is the single coarse scope this server issues; finer scopes wait
// until the MCP server exposes tools worth splitting over. Go declares it
// in handler.go; it lives here so authorize/token/handler share it without
// an import cycle.
export const scopeMcp = "mcp";

// errInvalidClientMetadata rejects a registration; its message is safe to
// return to the client as the RFC 7591 error_description.
export const errInvalidClientMetadata = new PortError(
  "invalid client metadata",
  { code: "ErrInvalidClientMetadata" },
);

// Pending seam (services.ErrAuthUnavailable): marks login/refresh
// failures caused by the account store being unreachable.
export const errAuthUnavailable = new PortError(
  "could not verify the account against the database",
  { code: "ErrAuthUnavailable" },
);

// Pending seam (services.ErrSessionRevoked): a syntactically valid
// token no longer matches the account behind it.
export const errSessionRevoked = new PortError(
  "this session is no longer valid: sign in again",
  { code: "ErrSessionRevoked" },
);

// Pending seam (services.DashboardPrincipal): who is behind a
// validated dashboard session. userId is empty in stateless mode.
export class DashboardPrincipal {
  userId = "";
  email = "";
  isAdmin = false;
  // sessionVersion is always 0 in stateless mode, which has no users
  // table to bump. Go int32.
  sessionVersion = 0;

  constructor(init?: Partial<DashboardPrincipal>) {
    Object.assign(this, init);
  }
}

// PrincipalContext is the request-context object the auth middleware
// stamps (services.PrincipalFromContext / WithPrincipal): the
// principal, the caller's cancellation signal, and the entry-point
// values handlers read (peer address, env lookup). Missing principal
// is null, never a zero principal — consent fails closed on it.
export interface PrincipalContext {
  principal: DashboardPrincipal | null;
  signal: AbortSignal;
  peerAddress?: string | null;
  rawTarget?: string | null;
  httpVersion?: string | null;
  getenv?: (key: string) => string;
}

export function principalFromContext(
  ctx: PrincipalContext,
): DashboardPrincipal | null {
  return ctx.principal;
}

export interface ClientRepository {
  insertOAuthClient(
    ctx: AbortSignal,
    params: InsertOAuthClientParameters,
  ): Promise<void>;
  getOAuthClient(ctx: AbortSignal, id: string): Promise<OAuthClient>;
}

// CodeRepository is the authorization-code ledger.
export interface CodeRepository {
  insertOAuthAuthorizationCode(
    ctx: AbortSignal,
    params: InsertOAuthAuthorizationCodeParameters,
  ): Promise<void>;
  consumeOAuthAuthorizationCode(
    ctx: AbortSignal,
    id: string,
  ): Promise<OAuthAuthorizationCode>;
  deleteExpiredOAuthAuthorizationCodes(ctx: AbortSignal): Promise<void>;
}

// Pending seam (services.RefreshTokenRepository): the refresh-token
// rotation ledger. replayGrace is a time.Duration, bigint nanoseconds.
export interface RefreshTokenRepository {
  insertRefreshToken(
    ctx: AbortSignal,
    params: InsertRefreshTokenParameters,
  ): Promise<void>;
  rotateRefreshToken(
    ctx: AbortSignal,
    params: RotateRefreshTokenParameters,
  ): Promise<RefreshToken>;
  getRefreshToken(
    ctx: AbortSignal,
    id: string,
    replayGrace: bigint,
  ): Promise<RefreshToken>;
  deleteRefreshTokenFamily(ctx: AbortSignal, familyId: string): Promise<void>;
  deleteExpiredRefreshTokens(ctx: AbortSignal, userId: string): Promise<void>;
}

// UserRepository is the slice of the users table the token flows need.
export interface UserRepository {
  getUserById(ctx: AbortSignal, id: string): Promise<User>;
  // bumpUserSessionVersion is the replay response: it retires every session
  // of the account, dashboard included.
  bumpUserSessionVersion(ctx: AbortSignal, id: string): Promise<void>;
}

// Client is a registered OAuth client: a public client (no secret) pinned to
// the redirect URIs it declared at registration.
export class Client {
  id = "";
  name = "";
  redirectUris: string[] | null = null;

  constructor(init?: Partial<Client>) {
    Object.assign(this, init);
  }
}

export interface OAuthServiceDeps {
  clock?: Clock;
  randomBytes?: (length: number) => Uint8Array;
  // secret overrides the JWT_SECRET env read Go performs in the
  // constructor; tests inject it, production leaves it unset.
  secret?: string;
}

export class OAuthService {
  readonly clientRepo: ClientRepository;
  readonly codeRepo: CodeRepository;
  readonly refreshRepo: RefreshTokenRepository | null;
  readonly userRepo: UserRepository | null;
  readonly secret: string;
  readonly clock: Clock;
  readonly randomBytes: (length: number) => Uint8Array;

  constructor(
    clientRepo: ClientRepository,
    codeRepo: CodeRepository,
    refreshRepo: RefreshTokenRepository | null,
    userRepo: UserRepository | null,
    deps?: OAuthServiceDeps,
  ) {
    this.clientRepo = clientRepo;
    this.codeRepo = codeRepo;
    this.refreshRepo = refreshRepo;
    this.userRepo = userRepo;
    this.secret = deps?.secret ?? getEnv("JWT_SECRET");
    this.clock = deps?.clock ?? systemClock;
    this.randomBytes =
      deps?.randomBytes ??
      ((length) => crypto.getRandomValues(new Uint8Array(length)));
  }

  newUuid(): string {
    return newUuidString(this.randomBytes);
  }

  // registerClient validates the requested metadata and stores a new client.
  // Errors wrapping errInvalidClientMetadata are the caller's fault; anything
  // else is the database.
  async registerClient(
    ctx: AbortSignal,
    name: string,
    redirectUris: string[] | null,
  ): Promise<Client> {
    name = trimSpace(name);
    if (name === "") {
      name = fallbackClientName;
    }
    // Go measures len(name) in bytes.
    if (byteLength(name) > maxClientNameLen) {
      throw errorf(
        "%w: client_name exceeds %d characters",
        errInvalidClientMetadata,
        maxClientNameLen,
      );
    }
    if (redirectUris === null || redirectUris.length === 0) {
      throw errorf(
        "%w: redirect_uris is required",
        errInvalidClientMetadata,
      );
    }
    if (redirectUris.length > maxRedirectUris) {
      throw errorf(
        "%w: at most %d redirect_uris are allowed",
        errInvalidClientMetadata,
        maxRedirectUris,
      );
    }
    for (const raw of redirectUris) {
      validateRedirectUri(raw);
    }

    const client = new Client({
      id: this.newUuid(),
      name,
      redirectUris,
    });
    await this.clientRepo.insertOAuthClient(
      ctx,
      new InsertOAuthClientParameters({
        id: client.id,
        name: client.name,
        redirectUris: client.redirectUris,
      }),
    );
    return client;
  }
}

export function newOAuthService(
  clientRepo: ClientRepository,
  codeRepo: CodeRepository,
  refreshRepo: RefreshTokenRepository | null,
  userRepo: UserRepository | null,
  deps?: OAuthServiceDeps,
): OAuthService {
  return new OAuthService(clientRepo, codeRepo, refreshRepo, userRepo, deps);
}

// executableSchemes are the schemes a browser runs instead of navigating to.
// The consent screen hands the approved redirect_uri to location.assign, so one
// of these would execute on the dashboard origin.
const executableSchemes = new Set([
  "javascript",
  "data",
  "vbscript",
  "blob",
  "file",
  "about",
  "filesystem",
  "view-source",
]);

// validateRedirectUri accepts https URIs, custom app schemes, and plain http
// only towards a loopback host, per the OAuth 2.1 rules for public clients.
export function validateRedirectUri(raw: string): void {
  if (raw === "" || byteLength(raw) > maxRedirectUriLen) {
    throw errorf(
      "%w: redirect_uri is empty or exceeds %d characters",
      errInvalidClientMetadata,
      maxRedirectUriLen,
    );
  }
  let u: Url;
  try {
    u = parseUrl(raw);
  } catch {
    throw errorf(
      "%w: redirect_uri %q is not an absolute URI",
      errInvalidClientMetadata,
      raw,
    );
  }
  if (u.scheme === "") {
    throw errorf(
      "%w: redirect_uri %q is not an absolute URI",
      errInvalidClientMetadata,
      raw,
    );
  }
  if (u.fragment !== "") {
    throw errorf(
      "%w: redirect_uri %q must not contain a fragment",
      errInvalidClientMetadata,
      raw,
    );
  }
  // parseUrl lowercases the scheme, so this matches JaVaScRiPt: too.
  if (executableSchemes.has(u.scheme)) {
    throw errorf(
      "%w: redirect_uri %q uses a scheme the browser executes",
      errInvalidClientMetadata,
      raw,
    );
  }
  // Opaque is non-empty for scheme:payload forms; a redirect target is always
  // hierarchical (scheme://host/path or scheme:/path).
  if (u.opaque !== "") {
    throw errorf(
      "%w: redirect_uri %q is not a hierarchical URI",
      errInvalidClientMetadata,
      raw,
    );
  }
  if (u.scheme === "http" && !isLoopbackHost(hostname(u.host))) {
    throw errorf(
      "%w: redirect_uri %q uses http on a non-loopback host",
      errInvalidClientMetadata,
      raw,
    );
  }
}

// hostname is url.URL.Hostname: the host without its port, IPv6
// brackets stripped.
export function hostname(host: string): string {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(1, end);
  }
  const colon = host.lastIndexOf(":");
  if (colon !== -1 && /^\d*$/.test(host.slice(colon + 1))) {
    return host.slice(0, colon);
  }
  return host;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}
