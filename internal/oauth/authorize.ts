// Port of internal/oauth/authorize.go. Go methods on OAuthService
// become standalone functions taking the service first, since the
// class is declared in service.ts (declaration-order divergence,
// recorded for integration).

import { configLogger } from "../../config/config.ts";
import { errorf } from "../gostd/fmt.ts";
import {
  parseQuery,
  parseUrl,
  queryEscape,
  urlString,
} from "../gostd/net_url.ts";
import { byteLength } from "../gostd/strings.ts";
import { ErrResourceNotFound } from "../repository/errors.ts";
import { InsertOAuthAuthorizationCodeParameters } from "../repository/oauth_code_postgres.ts";
import { parseUuid } from "../update/failed_ids.ts";
import { errorsAs, PortError } from "../types/errors.ts";
import { errAuthUnavailable } from "../services/dashboard_auth_service.ts";
import { Client, scopeMcp, type OAuthService } from "./service.ts";
import { resourceUrl } from "./token.ts";

// authorizationCodeTtl only covers the redirect from the consent click to the
// token exchange; login happens before the code is minted. Nanoseconds.
const authorizationCodeTtlNs = 60_000_000_000n;

// errInvalidAuthorizationRequest rejects an authorization request; its message
// is safe to show to the user.
export const errInvalidAuthorizationRequest = new PortError(
  "invalid authorization request",
  { code: "ErrInvalidAuthorizationRequest" },
);

// AuthorizationRequest is the query an OAuth client sends to the authorize
// endpoint, echoed through the consent screen and back.
export class AuthorizationRequest {
  clientId = "";
  redirectUri = "";
  responseType = "";
  codeChallenge = "";
  codeChallengeMethod = "";
  scope = "";
  state = "";
  resource = "";

  constructor(init?: Partial<AuthorizationRequest>) {
    Object.assign(this, init);
  }
}

// validateAuthorizationRequest checks a request against the registered client
// and this server's capabilities, and returns the client for display. Nothing
// is ever redirected to a URI this validation has not approved.
export async function validateAuthorizationRequest(
  service: OAuthService,
  ctx: AbortSignal,
  req: AuthorizationRequest,
): Promise<Client> {
  if (parseUuid(req.clientId) === null) {
    throw errorf("%w: unknown client_id", errInvalidAuthorizationRequest);
  }
  let stored;
  try {
    stored = await service.clientRepo.getOAuthClient(ctx, req.clientId);
  } catch (err) {
    if (errorsAs(err, ErrResourceNotFound) !== null) {
      throw errorf("%w: unknown client_id", errInvalidAuthorizationRequest);
    }
    throw errorf("%w: %v", errAuthUnavailable, err);
  }
  const client = new Client({
    id: stored.id,
    name: stored.name,
    redirectUris: stored.redirectUris,
  });
  if (!(client.redirectUris ?? []).includes(req.redirectUri)) {
    throw errorf(
      "%w: redirect_uri is not registered for this client",
      errInvalidAuthorizationRequest,
    );
  }
  if (req.responseType !== "code") {
    throw errorf(
      '%w: only response_type "code" is supported',
      errInvalidAuthorizationRequest,
    );
  }
  if (req.codeChallengeMethod !== "S256") {
    throw errorf(
      '%w: only code_challenge_method "S256" is supported (PKCE is required)',
      errInvalidAuthorizationRequest,
    );
  }
  // 43-128 chars per RFC 7636; anything else is not a S256 challenge.
  // Go measures bytes.
  const challengeLength = byteLength(req.codeChallenge);
  if (challengeLength < 43 || challengeLength > 128) {
    throw errorf(
      "%w: code_challenge is malformed",
      errInvalidAuthorizationRequest,
    );
  }
  if (req.scope !== "" && req.scope !== scopeMcp) {
    throw errorf(
      "%w: unsupported scope %q",
      errInvalidAuthorizationRequest,
      req.scope,
    );
  }
  if (req.resource !== "" && req.resource !== resourceUrl()) {
    throw errorf(
      "%w: unknown resource %q",
      errInvalidAuthorizationRequest,
      req.resource,
    );
  }
  return client;
}

// denyAuthorization answers a refused consent: no code, but the client waiting
// on its redirect_uri still gets told, with the same validation as an
// approval so a forged request cannot turn the denial into an open redirect.
export async function denyAuthorization(
  service: OAuthService,
  ctx: AbortSignal,
  req: AuthorizationRequest,
): Promise<string> {
  await validateAuthorizationRequest(service, ctx, req);
  const redirect = parseUrl(req.redirectUri);
  const query = parseQuery(redirect.rawQuery).values;
  query.set("error", ["access_denied"]);
  if (req.state !== "") {
    query.set("state", [req.state]);
  }
  redirect.rawQuery = encodeValues(query);
  return urlString(redirect);
}

// createAuthorizationCode turns an approved consent into a single-use code and
// returns the full redirect URL delivering it to the client.
export async function createAuthorizationCode(
  service: OAuthService,
  ctx: AbortSignal,
  userId: string,
  req: AuthorizationRequest,
): Promise<string> {
  await validateAuthorizationRequest(service, ctx, req);
  const code = service.newUuid();
  try {
    await service.codeRepo.deleteExpiredOAuthAuthorizationCodes(ctx);
  } catch (err) {
    // Best-effort housekeeping: an unrelated sweep failure must not block
    // this user's consent.
    configLogger().printf(
      "failed to sweep expired oauth authorization codes: %v",
      err,
    );
  }
  await service.codeRepo.insertOAuthAuthorizationCode(
    ctx,
    new InsertOAuthAuthorizationCodeParameters({
      id: code,
      clientId: req.clientId,
      userId,
      redirectUri: req.redirectUri,
      codeChallenge: req.codeChallenge,
      scope: scopeMcp,
      expiresAt: service.clock.nowWallNs() + authorizationCodeTtlNs,
    }),
  );

  // The URI parses: it survived registration validation and the exact-match
  // check above.
  const redirect = parseUrl(req.redirectUri);
  const query = parseQuery(redirect.rawQuery).values;
  query.set("code", [code]);
  if (req.state !== "") {
    query.set("state", [req.state]);
  }
  redirect.rawQuery = encodeValues(query);
  return urlString(redirect);
}

// encodeValues is url.Values.Encode: keys sorted bytewise, each
// key=value query-escaped, repeated values in order.
export function encodeValues(values: Map<string, string[]>): string {
  const keys = [...values.keys()].sort((a, b) => {
    const aBytes = new TextEncoder().encode(a);
    const bBytes = new TextEncoder().encode(b);
    const length = Math.min(aBytes.length, bBytes.length);
    for (let i = 0; i < length; i++) {
      if (aBytes[i] !== bBytes[i]) return aBytes[i] - bBytes[i];
    }
    return aBytes.length - bBytes.length;
  });
  const parts: string[] = [];
  for (const key of keys) {
    for (const value of values.get(key) ?? []) {
      parts.push(`${queryEscape(key)}=${queryEscape(value)}`);
    }
  }
  return parts.join("&");
}
