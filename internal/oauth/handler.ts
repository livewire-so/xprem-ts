// Port of internal/oauth/handler.go. Go's (ResponseWriter, *Request)
// handlers become (Request, PrincipalContext) => Promise<Response>;
// the router shard adapts at integration.
//
// Pending seams: the Render* helpers mirror internal/handlers/errors.go
// and the Limiter/Decision pair mirrors internal/ratelimit/ratelimit.go;
// neither shard is in this base. They are declared here with Go's exact
// wire behavior and move to their home packages at integration.

import { baseUrl, getEnv } from "../../config/config.ts";
import { jsonEncodeAny, jsonField, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { parseQuery } from "../gostd/net_url.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { clientIp } from "../helpers/client_ip.ts";
import type { Addr } from "../gostd/net_netip.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import {
  createAuthorizationCode,
  denyAuthorization,
  encodeValues,
  errInvalidAuthorizationRequest,
  validateAuthorizationRequest,
  AuthorizationRequest,
} from "./authorize.ts";
import {
  errInvalidClientMetadata,
  principalFromContext,
  scopeMcp,
  type OAuthService,
  type PrincipalContext,
} from "./service.ts";
import {
  errInvalidGrant,
  exchangeAuthorizationCode,
  refreshAccessToken,
  resourceMetadataUrl,
  resourceUrl,
  ExchangeAuthorizationCodeRequest,
} from "./token.ts";

// consentPath is where the dashboard consent screen lives; the authorize
// endpoint hands the browser to it with the request in the query.
const consentPath = "/dashboard/oauth/consent";

const maxTokenRequestBody = 32 * 1024;
const maxRegisterRequestBody = 16 * 1024;

// Pending seam (ratelimit.Decision): retryAfter is a time.Duration,
// bigint nanoseconds.
export interface LimiterDecision {
  allowed: boolean;
  retryAfter: bigint;
}

// Pending seam (ratelimit.Limiter): the two OAuth buckets. Go's nil
// *Limiter allows everything; a null limiter here does the same.
export interface OAuthLimiter {
  checkOAuthRegister(ip: Addr): Promise<LimiterDecision>;
  recordOAuthRegister(ip: Addr): Promise<void>;
  checkOAuthToken(ip: Addr): Promise<LimiterDecision>;
  recordOAuthTokenFailure(ip: Addr): Promise<void>;
}

export type OAuthHandlerFunc = (
  request: Request,
  context: PrincipalContext,
) => Promise<Response>;

// OAuthHandler serves the authorization-server endpoints and the MCP resource
// metadata. The consent POST rides the dashboard session middleware like every
// other dashboard route.
export class OAuthHandler {
  readonly service: OAuthService;
  readonly limiter: OAuthLimiter | null;

  constructor(service: OAuthService, limiter: OAuthLimiter | null) {
    this.service = service;
    this.limiter = limiter;
  }

  // withCors lets browser-based MCP clients reach the OAuth endpoints
  // cross-origin; these endpoints authenticate with Bearer tokens, never
  // cookies, so a wildcard origin exposes nothing.
  withCors(next: OAuthHandlerFunc): OAuthHandlerFunc {
    return async (request, context) => {
      const headers = new Headers();
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      headers.set(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, mcp-protocol-version",
      );
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers });
      }
      const response = await next(request, context);
      const merged = new Headers(response.headers);
      headers.forEach((value, name) => merged.set(name, value));
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: merged,
      });
    };
  }

  // protectedResourceMetadata is the RFC 9728 document pointing MCP clients at
  // this server's authorization server.
  async protectedResourceMetadata(): Promise<Response> {
    return renderJson(200, {
      resource: resourceUrl(),
      authorization_servers: [baseUrl()],
      scopes_supported: [scopeMcp],
      bearer_methods_supported: ["header"],
    });
  }

  // authorizationServerMetadata is the RFC 8414 discovery document MCP clients
  // read before registering.
  async authorizationServerMetadata(): Promise<Response> {
    return renderJson(200, {
      issuer: baseUrl(),
      authorization_endpoint: baseUrl() + "/oauth/authorize",
      token_endpoint: baseUrl() + "/oauth/token",
      registration_endpoint: baseUrl() + "/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [scopeMcp],
    });
  }

  // registerClient is RFC 7591 dynamic client registration, public clients only.
  async registerClient(
    request: Request,
    context: PrincipalContext,
  ): Promise<Response> {
    const ip = requestClientIp(request, context);
    if (this.limiter !== null) {
      const decision = await this.limiter.checkOAuthRegister(ip);
      if (!decision.allowed) return renderThrottled(decision.retryAfter);
    }
    let body: {
      clientName: string;
      redirectUris: string[] | null;
      tokenEndpointAuthMethod: string;
    };
    try {
      body = parseRegisterBody(await readBodyCapped(request, maxRegisterRequestBody));
    } catch {
      return renderRegistrationError("request body is not valid JSON");
    }
    if (
      body.tokenEndpointAuthMethod !== "" &&
      body.tokenEndpointAuthMethod !== "none"
    ) {
      return renderRegistrationError(
        'only token_endpoint_auth_method "none" is supported',
      );
    }
    let client;
    try {
      client = await this.service.registerClient(
        context.signal,
        body.clientName,
        body.redirectUris,
      );
    } catch (err) {
      if (errorsIs(err, errInvalidClientMetadata)) {
        return renderRegistrationError(
          err instanceof Error ? err.message : String(err),
        );
      }
      return renderError(500, "Could not register the client, try again later");
    }
    if (this.limiter !== null) {
      await this.limiter.recordOAuthRegister(ip);
    }
    return renderJson(201, {
      client_id: client.id,
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Number(
        this.service.clock.nowWallNs() / 1_000_000_000n,
      ),
    });
  }

  // authorize validates the request and hands the browser to the dashboard
  // consent screen. An invalid request is answered in place, never redirected:
  // its redirect_uri is exactly what cannot be trusted yet.
  async authorize(
    request: Request,
    context: PrincipalContext,
  ): Promise<Response> {
    const req = authorizationRequestFromQuery(request, context);
    let client;
    try {
      client = await validateAuthorizationRequest(
        this.service,
        context.signal,
        req,
      );
    } catch (err) {
      if (errorsIs(err, errInvalidAuthorizationRequest)) {
        return renderError(
          400,
          err instanceof Error ? err.message : String(err),
        );
      }
      return renderError(
        500,
        "Could not process the authorization request, try again later",
      );
    }
    const query = new Map<string, string[]>([
      ["client_id", [req.clientId]],
      ["client_name", [client.name]],
      ["redirect_uri", [req.redirectUri]],
      ["response_type", [req.responseType]],
      ["code_challenge", [req.codeChallenge]],
      ["code_challenge_method", [req.codeChallengeMethod]],
    ]);
    if (req.scope !== "") query.set("scope", [req.scope]);
    if (req.state !== "") query.set("state", [req.state]);
    if (req.resource !== "") query.set("resource", [req.resource]);
    // Go http.Redirect for GET: 302, Location, text/html body.
    const location = baseUrl() + consentPath + "?" + encodeValues(query);
    return new Response(
      `<a href="${location.replace(/"/g, "&quot;")}">Found</a>.\n`,
      {
        status: 302,
        headers: {
          Location: location,
          "Content-Type": "text/html; charset=utf-8",
        },
      },
    );
  }

  // consent records the signed-in user's answer and returns where the browser
  // should go next; the dashboard navigates there itself.
  async consent(
    request: Request,
    context: PrincipalContext,
  ): Promise<Response> {
    const principal = principalFromContext(context);
    if (principal === null) {
      return renderError(401, "This action requires a dashboard session");
    }
    const form = await parseFormBody(request);
    if (form === null) {
      return renderError(400, "invalid form body");
    }
    const req = authorizationRequestFromValues(form);
    let redirectUrl: string;
    try {
      switch (formGet(form, "decision")) {
        case "approve":
          redirectUrl = await createAuthorizationCode(
            this.service,
            context.signal,
            principal.userId,
            req,
          );
          break;
        case "deny":
          redirectUrl = await denyAuthorization(
            this.service,
            context.signal,
            req,
          );
          break;
        default:
          return renderError(400, "decision must be approve or deny");
      }
    } catch (err) {
      if (errorsIs(err, errInvalidAuthorizationRequest)) {
        return renderError(
          400,
          err instanceof Error ? err.message : String(err),
        );
      }
      return renderError(500, "Could not record the consent, try again later");
    }
    return renderJson(200, { redirectUrl });
  }

  // token serves the authorization_code and refresh_token grants.
  async token(
    request: Request,
    context: PrincipalContext,
  ): Promise<Response> {
    const response = await this.tokenInner(request, context);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  private async tokenInner(
    request: Request,
    context: PrincipalContext,
  ): Promise<Response> {
    const ip = requestClientIp(request, context);
    if (this.limiter !== null) {
      const decision = await this.limiter.checkOAuthToken(ip);
      if (!decision.allowed) return renderThrottled(decision.retryAfter);
    }
    const form = await parseFormBody(request, maxTokenRequestBody);
    if (form === null) {
      return renderTokenError("invalid_request", "request body is not a valid form");
    }
    const grantType = formGet(form, "grant_type");
    let tokenResponse;
    try {
      switch (grantType) {
        case "authorization_code":
          tokenResponse = await exchangeAuthorizationCode(
            this.service,
            context.signal,
            new ExchangeAuthorizationCodeRequest({
              code: formGet(form, "code"),
              clientId: formGet(form, "client_id"),
              redirectUri: formGet(form, "redirect_uri"),
              codeVerifier: formGet(form, "code_verifier"),
              resource: formGet(form, "resource"),
            }),
          );
          break;
        case "refresh_token":
          tokenResponse = await refreshAccessToken(
            this.service,
            context.signal,
            formGet(form, "refresh_token"),
          );
          break;
        default:
          return renderTokenError(
            "unsupported_grant_type",
            'only grant_type "authorization_code" and "refresh_token" are supported',
          );
      }
    } catch (err) {
      if (errorsIs(err, errInvalidGrant)) {
        if (this.limiter !== null) {
          await this.limiter.recordOAuthTokenFailure(ip);
        }
        return renderTokenError(
          "invalid_grant",
          "the grant is invalid, expired, or was already used",
        );
      }
      return renderError(500, "Could not process the token request, try again later");
    }
    return renderJson(200, {
      access_token: tokenResponse.accessToken,
      token_type: "Bearer",
      expires_in: tokenResponse.expiresIn,
      refresh_token: tokenResponse.refreshToken,
      scope: tokenResponse.scope,
    });
  }
}

export function newOAuthHandler(
  service: OAuthService,
  limiter: OAuthLimiter | null,
): OAuthHandler {
  return new OAuthHandler(service, limiter);
}

function requestClientIp(request: Request, context: PrincipalContext): Addr {
  return clientIp(
    request,
    context.peerAddress ?? null,
    context.getenv ?? ((key) => getEnv(key)),
  );
}

export function authorizationRequestFromQuery(
  request: Request,
  context: PrincipalContext,
): AuthorizationRequest {
  // Prefer the raw target: request.url is normalized by the runtime
  // and can rewrite the query the client actually sent.
  let rawQuery = "";
  const rawTarget = context.rawTarget ?? null;
  if (rawTarget !== null) {
    const question = rawTarget.indexOf("?");
    rawQuery = question === -1 ? "" : rawTarget.slice(question + 1);
  } else {
    rawQuery = new URL(request.url).search.replace(/^\?/, "");
  }
  return authorizationRequestFromValues(parseQuery(rawQuery).values);
}

export function authorizationRequestFromValues(
  values: Map<string, string[]>,
): AuthorizationRequest {
  return new AuthorizationRequest({
    clientId: formGet(values, "client_id"),
    redirectUri: formGet(values, "redirect_uri"),
    responseType: formGet(values, "response_type"),
    codeChallenge: formGet(values, "code_challenge"),
    codeChallengeMethod: formGet(values, "code_challenge_method"),
    scope: formGet(values, "scope"),
    state: formGet(values, "state"),
    resource: formGet(values, "resource"),
  });
}

// formGet is url.Values.Get: the first value, or "".
export function formGet(values: Map<string, string[]>, key: string): string {
  return values.get(key)?.[0] ?? "";
}

// parseFormBody is r.ParseForm restricted to the body (PostForm),
// capped the way the handlers cap it. Null on any parse error,
// including the semicolons Go rejects.
export async function parseFormBody(
  request: Request,
  cap: number = maxTokenRequestBody,
): Promise<Map<string, string[]> | null> {
  let text: string;
  try {
    text = await readBodyCapped(request, cap);
  } catch {
    return null;
  }
  const { values, error } = parseQuery(text);
  return error === null ? values : null;
}

// readBodyCapped is http.MaxBytesReader + io.ReadAll: over the cap is
// an error, and the body decodes as UTF-8 with Go's replacement of
// invalid sequences handled by the caller's parser.
export async function readBodyCapped(
  request: Request,
  cap: number,
): Promise<string> {
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > cap) {
    throw new PortError("http: request body too large");
  }
  return new TextDecoder("utf-8").decode(buffer);
}

function parseRegisterBody(text: string): {
  clientName: string;
  redirectUris: string[] | null;
  tokenEndpointAuthMethod: string;
} {
  const decoded = jsonUnmarshal(utf8Bytes(text));
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new PortError("json: cannot unmarshal into register request");
  }
  const record = decoded as Record<string, unknown>;
  const stringField = (tag: string): string => {
    const value = jsonField(record, tag);
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
      throw new PortError(`json: cannot unmarshal into ${tag}`);
    }
    return value;
  };
  const rawUris = jsonField(record, "redirect_uris");
  let redirectUris: string[] | null = null;
  if (rawUris !== undefined && rawUris !== null) {
    if (!Array.isArray(rawUris)) {
      throw new PortError("json: cannot unmarshal into redirect_uris");
    }
    redirectUris = rawUris.map((entry) => {
      if (typeof entry !== "string") {
        throw new PortError("json: cannot unmarshal into redirect_uris");
      }
      return entry;
    });
  }
  return {
    clientName: stringField("client_name"),
    redirectUris,
    tokenEndpointAuthMethod: stringField("token_endpoint_auth_method"),
  };
}

function renderRegistrationError(description: string): Response {
  return renderJson(400, {
    error: "invalid_client_metadata",
    error_description: description,
  });
}

function renderTokenError(error: string, description: string): Response {
  return renderJson(400, { error, error_description: description });
}

// --- Pending seam: internal/handlers/errors.go -----------------------

const statusTexts: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  429: "Too Many Requests",
  500: "Internal Server Error",
};

export function statusText(status: number): string {
  return statusTexts[status] ?? "";
}

// renderJson is handlers.RenderJSON: map keys sorted by Go's map
// marshal, no trailing newline, application/json.
export function renderJson(status: number, body: unknown): Response {
  let text: string;
  try {
    text = jsonEncodeAny(body);
  } catch {
    return renderError(500, "An internal error occurred.");
  }
  return new Response(text, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// renderError is handlers.RenderError: RFC 9457 problem+json with the
// json.Encoder trailing newline.
export function renderError(status: number, detail: string): Response {
  const body =
    jsonEncodeAny({ title: statusText(status), status, detail }) + "\n";
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/problem+json; charset=utf-8" },
  });
}

// renderThrottled is handlers.RenderThrottled.
export function renderThrottled(retryAfterNs: bigint): Response {
  let seconds = Number(retryAfterNs / 1_000_000_000n);
  if (seconds < 1) seconds = 1;
  const response = renderError(429, "Too many attempts. Try again later.");
  const headers = new Headers(response.headers);
  headers.set("Retry-After", String(seconds));
  return new Response(response.body, { status: 429, headers });
}

export { resourceMetadataUrl };
