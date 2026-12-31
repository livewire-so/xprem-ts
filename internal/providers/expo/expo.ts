// Port of internal/providers/expo/expo.go.
//
// The "operationName" header values below are a contract with the test mocks
// (test/helpers.go and friends match on them), not a reflection of the Go
// function names, they intentionally kept their original "FetchExpo…"
// spelling when this package was split out of providers and the prefix was
// dropped. Renaming one to match its function silently breaks the mock
// that matches it.
//
// Divergences forced by the platform/seams (recorded for MAPPING.tsv):
// - Every Go function that does I/O is async here (fetch + async Cache).
//   fetchBranches(appId): Promise<string[]> and
//   createBranch(appId, branch): Promise<void> match the branch shard's
//   assumption exactly.
// - makeGraphQLRequest returns the decoded body instead of filling a
//   result out-parameter; the anonymous response structs become local
//   structural decoders over gostd jsonUnmarshal.
// TODO(port): replace the structural decoders with the D-21 generated
// marshal/decode pairs when the generator lands (D-21). Until then a
// field of the wrong JSON type reads as its zero value instead of a
// Go decode error, except where a check below rejects it explicitly.
// - Go's http.Client (no timeout on the GraphQL client, redirect follow
//   up to 10) becomes fetch defaults (follow up to 20, no timeout);
//   network-failure error text is the fetch TypeError's, not Go's
//   *url.Error text (PORTING.md section 11).
// TODO(port): operational decision — the GraphQL client inherits Go's
// missing timeout, so a hung api.expo.dev hangs every caller that
// passes context.Background(); decide a deadline (and which callers
// may exceed it) before this serves production traffic
// - Divergence (fail-closed): Go's expo.go callers ignore the GraphQL
//   errors array and read zero values (createBranch even reports
//   success for a rejected mutation). This port throws on a non-empty
//   errors array in every caller, matching import.go/history.go.

import { getAppConfig } from "../../../config/apps.ts";
import { isTestMode } from "../../../config/config.ts";
import { getJson, setJson } from "../../cache/json.ts";
import { jsonQuote, jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { stringFromUtf8, trimSpace, utf8Bytes } from "../../gostd/strings.ts";
import { PortError } from "../../types/errors.ts";
import {
  appNameCacheKey,
  appNameCacheTTLSeconds,
  channelMappingCacheKey,
  channelMappingCacheTTLSeconds,
  expoProviderDeps,
  selfUsernameCacheKey,
  selfUsernameCacheTTLSeconds,
  unknownAppNameCacheTTLSeconds,
  userAccountCacheTTLSeconds,
  userAccountSessionCacheKey,
  userAccountTokenCacheKey,
  type Auth,
} from "./expo_cache.ts";

export type { Auth };

export class UserAccount {
  id = "";
  username = "";
  email = "";

  constructor(init?: Partial<UserAccount>) {
    Object.assign(this, init);
  }
}

export class BranchMapping {
  branchName = "";
  branchId = "";
  // null is Go's nil *string (unmapped channel), distinct from "".
  channelName: string | null = null;

  constructor(init?: Partial<BranchMapping>) {
    Object.assign(this, init);
  }
}

export class Channel {
  id = "";
  name = "";
  branchId = "";

  constructor(init?: Partial<Channel>) {
    Object.assign(this, init);
  }
}

// RawBranchMapping is the wire shape of a channel's branchMapping field as
// returned by the EAS API, before it is resolved into a BranchMapping.
// branchMappingLogic stays raw JSON text (Go json.RawMessage).
export class RawBranchMapping {
  version = 0;
  data: { branchId: string; branchMappingLogic: string }[] | null = null;

  constructor(init?: Partial<RawBranchMapping>) {
    Object.assign(this, init);
  }
}

// ChannelResolution mirrors internal/types.ChannelResolution (types.ts is
// another shard; rollout is never set by this provider).
export class ChannelResolution {
  id = "";
  branchName = "";
  rollout: unknown = null;

  constructor(init?: Partial<ChannelResolution>) {
    Object.assign(this, init);
  }
}

// errNoExpoUser marks a credential Expo answered without a user: unknown,
// expired or revoked, or a robot token, which has no username to compare.
export const errNoExpoUser = new PortError(
  "expo credential does not resolve to a user",
  { code: "ErrNoExpoUser" },
);

export function hasCredential(auth: Auth): boolean {
  return (
    (auth.token !== null && trimSpace(auth.token) !== "") ||
    (auth.sessionSecret !== null && trimSpace(auth.sessionSecret) !== "")
  );
}

export async function validateAuth(
  appId: string,
  expoAuth: Auth,
): Promise<UserAccount> {
  if (!hasCredential(expoAuth)) {
    throw new PortError("no valid Expo auth provided");
  }
  const expoAccount = await fetchUserAccountInformations(expoAuth);
  if (expoAccount === null) {
    throw new PortError("no expo account found");
  }
  // Both sides must resolve to a real username before they are compared.
  // fetchSelfUsername answers "" when the server's own token is missing or
  // Expo is unreachable, and a caller's empty username must never equal
  // it: two empty strings would read as the same user.
  if (trimSpace(expoAccount.username) === "") {
    throw new PortError("expo account has no username");
  }
  const selfExpoUsername = await fetchSelfUsername(appId);
  if (trimSpace(selfExpoUsername) === "") {
    throw new PortError(
      "could not resolve the Expo user of the server access token",
    );
  }
  if (selfExpoUsername !== expoAccount.username) {
    throw new PortError("expo account does not match self expo username");
  }
  return expoAccount;
}

// getAccessToken returns the Expo access token configured for the given
// app in the v2 apps config. Returns "" if the app is unknown so callers
// that treat it as "missing token" produce the same auth-failure path.
export function getAccessToken(appId: string): string {
  const override = expoProviderDeps().getAccessToken;
  if (override !== null) {
    return override(appId);
  }
  try {
    return getAppConfig(appId).accessToken;
  } catch {
    return "";
  }
}

// canonicalHeaderName is Go's textproto.CanonicalMIMEHeaderKey: the
// first letter and any letter after '-' uppercase, the rest lowercase
// ("expo-session" -> "Expo-Session", "operationName" -> "Operationname").
// Header maps are keyed by this form so an override that differs only
// in case replaces the original instead of riding alongside it (fetch
// would comma-join the two values).
export function canonicalHeaderName(name: string): string {
  let upperNext = true;
  let out = "";
  for (const ch of name) {
    if (upperNext && ch >= "a" && ch <= "z") {
      out += ch.toUpperCase();
    } else if (!upperNext && ch >= "A" && ch <= "Z") {
      out += ch.toLowerCase();
    } else {
      out += ch;
    }
    upperNext = ch === "-";
  }
  return out;
}

export function setAuthHeaders(
  expoAuth: Auth,
  headers: Record<string, string>,
): void {
  if (expoAuth.token !== null) {
    headers[canonicalHeaderName("Authorization")] = "Bearer " + expoAuth.token;
  }
  if (expoAuth.sessionSecret !== null) {
    headers[canonicalHeaderName("expo-session")] = expoAuth.sessionSecret;
  }
}

// goJsonMarshal encodes a value the way Go's json.Marshal does for the
// shapes GraphQL variables carry: map keys sorted, strings through
// jsonQuote (HTML escaping: <, >, & become \u003c etc.).
// TODO(port): float formatting follows JSON.stringify, not Go's
// strconv shortest-form rules; variables here are strings and ints
export function goJsonMarshal(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "string") {
    return jsonQuote(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(goJsonMarshal).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return (
    "{" +
    keys.map((k) => jsonQuote(k) + ":" + goJsonMarshal(record[k])).join(",") +
    "}"
  );
}

// makeGraphQLRequest posts one GraphQL operation to the Expo API and
// returns the decoded JSON body. signal is Go's ctx; callers that passed
// context.Background() pass a never-aborting signal (see below).
export async function makeGraphQLRequest(
  signal: AbortSignal,
  query: string,
  variables: Record<string, unknown> | null,
  expoAuth: Auth,
  headers: Record<string, string>,
): Promise<unknown> {
  const deps = expoProviderDeps();
  // Go marshals map[string]interface{} with sorted keys ("query" before
  // "variables") and HTML-escaped strings; variables nil marshals as
  // null. goJsonMarshal reproduces those bytes.
  const body = goJsonMarshal({ query, variables });
  const requestHeaders: Record<string, string> = {
    "Content-Type": "application/json",
  };
  setAuthHeaders(expoAuth, requestHeaders);
  for (const [key, value] of Object.entries(headers)) {
    // Header.Set semantics: a case-variant override replaces, never
    // duplicates.
    requestHeaders[canonicalHeaderName(key)] = value;
  }
  const resp = await deps.fetch("https://api.expo.dev/graphql", {
    method: "POST",
    headers: requestHeaders,
    body,
    signal,
  });
  if (resp.status !== 200) {
    let responseBody: string;
    try {
      responseBody = stringFromUtf8(new Uint8Array(await resp.arrayBuffer()));
    } catch {
      throw new PortError(
        "GraphQL request failed with status: " +
          statusText(resp) +
          " and unable to read response body",
      );
    }
    throw new PortError(
      "GraphQL request failed with status: " +
        statusText(resp) +
        " message: " +
        responseBody,
    );
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  return jsonUnmarshal(bytes);
}

const httpStatusReasons: Record<number, string> = {
  100: "Continue", 101: "Switching Protocols", 102: "Processing",
  103: "Early Hints", 200: "OK", 201: "Created", 202: "Accepted",
  203: "Non-Authoritative Information", 204: "No Content",
  205: "Reset Content", 206: "Partial Content", 207: "Multi-Status",
  208: "Already Reported", 226: "IM Used", 300: "Multiple Choices",
  301: "Moved Permanently", 302: "Found", 303: "See Other",
  304: "Not Modified", 305: "Use Proxy", 307: "Temporary Redirect",
  308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized",
  402: "Payment Required", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 406: "Not Acceptable",
  407: "Proxy Authentication Required", 408: "Request Timeout",
  409: "Conflict", 410: "Gone", 411: "Length Required",
  412: "Precondition Failed", 413: "Request Entity Too Large",
  414: "Request URI Too Long", 415: "Unsupported Media Type",
  416: "Requested Range Not Satisfiable", 417: "Expectation Failed",
  418: "I'm a teapot", 421: "Misdirected Request",
  422: "Unprocessable Entity", 423: "Locked", 424: "Failed Dependency",
  425: "Too Early", 426: "Upgrade Required", 428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons", 500: "Internal Server Error",
  501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable",
  504: "Gateway Timeout", 505: "HTTP Version Not Supported",
  507: "Insufficient Storage", 508: "Loop Detected",
  510: "Not Extended", 511: "Network Authentication Required",
};

// Go resp.Status is "200 OK" form: code, space, reason phrase. Fetch
// leaves statusText empty on HTTP/2 (no reason phrase on the wire),
// where Go's client synthesizes it from the code; do the same. An
// unknown code keeps the bare number, as Go's trimmed form does.
export function statusText(resp: Response): string {
  if (resp.statusText !== "") {
    return `${resp.status} ${resp.statusText}`;
  }
  const reason = httpStatusReasons[resp.status];
  return reason === undefined ? String(resp.status) : `${resp.status} ${reason}`;
}

// neverAbortingSignal is Go's context.Background() at the call sites that
// use it: no deadline, no cancellation (PORTING.md section 7).
export function neverAbortingSignal(): AbortSignal {
  return new AbortController().signal;
}

function testModeHeaders(operationName: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (isTestMode()) {
    headers["operationName"] = operationName;
  }
  return headers;
}

// Structural decode helpers over jsonUnmarshal output. A field of the
// wrong JSON type is a decode error in Go; here it reads as the zero
// value, which the callers' empty checks then reject the same way.
export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

// throwIfGraphQLErrors fails closed on a GraphQL errors array (see the
// divergence note at the top of this file). A malformed errors field
// (not an array, or a message that is not a string) is a decode error,
// as Go's struct decode makes it, never an empty message.
export function throwIfGraphQLErrors(resp: unknown): void {
  const errors = asRecord(resp)["errors"];
  if (errors === undefined || errors === null) {
    return;
  }
  if (!Array.isArray(errors)) {
    throw new PortError(
      "json: cannot unmarshal into GraphQL errors: errors is not an array",
    );
  }
  if (errors.length === 0) {
    return;
  }
  const message = asRecord(errors[0])["message"];
  if (typeof message !== "string") {
    throw new PortError(
      "json: cannot unmarshal into GraphQL errors: message is not a string",
    );
  }
  throw new PortError("the Expo API answered: " + message);
}

export function dataAppById(resp: unknown): Record<string, unknown> {
  return asRecord(asRecord(asRecord(resp)["data"])["app"])["byId"] as Record<
    string,
    unknown
  >;
}

export async function fetchChannels(appId: string): Promise<Channel[] | null> {
  const query = `
		query FetchAppChannel($appId: String!) {
			app {
				byId(appId: $appId) {
					id
					updateChannels(offset: 0, limit: 10000) {
						id
						name
					}
				}
			}
		}
	`;
  const expoToken = getAccessToken(appId);
  const resp = await makeGraphQLRequest(
    neverAbortingSignal(),
    query,
    { appId },
    { token: expoToken, sessionSecret: null },
    testModeHeaders("FetchExpoChannels"),
  );
  throwIfGraphQLErrors(resp);
  const channels = asRecord(dataAppById(resp))["updateChannels"];
  if (!Array.isArray(channels)) {
    return null; // Go nil slice
  }
  return channels.map((c) => {
    const record = asRecord(c);
    return new Channel({
      id: asString(record["id"]),
      name: asString(record["name"]),
      branchId: asString(record["branchId"]),
    });
  });
}

export async function fetchBranches(appId: string): Promise<string[]> {
  const query = `
		query FetchAppChannel($appId: String!) {
			app {
				byId(appId: $appId) {
					id
					updateBranches(offset: 0, limit: 10000) {
						id
						name
					}
				}
			}
		}
	`;
  const expoToken = getAccessToken(appId);
  const resp = await makeGraphQLRequest(
    neverAbortingSignal(),
    query,
    { appId },
    { token: expoToken, sessionSecret: null },
    testModeHeaders("FetchExpoBranches"),
  );
  throwIfGraphQLErrors(resp);
  const branches: string[] = [];
  for (const branch of asArray(asRecord(dataAppById(resp))["updateBranches"])) {
    branches.push(asString(asRecord(branch)["name"]));
  }
  return branches;
}

function decodeUserAccount(value: unknown): UserAccount {
  const record = asRecord(value);
  return new UserAccount({
    id: asString(record["id"]),
    username: asString(record["username"]),
    email: asString(record["email"]),
  });
}

function marshalUserAccount(account: UserAccount): string {
  return JSON.stringify({
    id: account.id,
    username: account.username,
    email: account.email,
  });
}

export async function fetchUserAccountInformations(
  expoAuth: Auth,
): Promise<UserAccount> {
  const deps = expoProviderDeps();
  // An empty credential gets no cache key: hashing "" would share one
  // entry across every empty-token caller (credentialFingerprint in
  // expo_cache.ts makes the same distinction).
  let cacheKey = "";
  if (expoAuth.token !== null && expoAuth.token !== "") {
    cacheKey = userAccountTokenCacheKey(expoAuth.token);
  } else if (expoAuth.sessionSecret !== null && expoAuth.sessionSecret !== "") {
    cacheKey = userAccountSessionCacheKey(expoAuth.sessionSecret);
  }
  if (cacheKey !== "" && deps.cache !== null) {
    const [account, ok] = await getJson(
      deps.cache,
      cacheKey,
      decodeUserAccount,
    );
    if (ok && account !== null) {
      return account;
    }
  }

  const query = `
		query GetCurrentUserAccount {
			me {
				id
				username
				email
			}
		}
	`;

  // Expo answers HTTP 200 with `me: null` (or a GraphQL `errors` array)
  // for a credential it does not recognize, and a robot token has no user
  // at all. Decoding into a zero-value UserAccount would turn that into
  // an "account" with an empty username, so the null is kept visible and
  // rejected below.
  const resp = asRecord(
    await makeGraphQLRequest(
      neverAbortingSignal(),
      query,
      null,
      expoAuth,
      testModeHeaders("FetchExpoUserAccountInformations"),
    ),
  );
  const errors = resp["errors"];
  if (errors !== undefined && errors !== null) {
    if (!Array.isArray(errors)) {
      throw new PortError(
        "json: cannot unmarshal into GraphQL errors: errors is not an array",
      );
    }
    if (errors.length > 0) {
      const message = asRecord(errors[0])["message"];
      if (typeof message !== "string") {
        throw new PortError(
          "json: cannot unmarshal into GraphQL errors: message is not a string",
        );
      }
      throw new PortError(
        sprintf("expo rejected the credential: %s", message),
      );
    }
  }
  const me = asRecord(resp["data"])["me"];
  if (
    me === null ||
    me === undefined ||
    trimSpace(asString(asRecord(me)["username"])) === ""
  ) {
    throw errNoExpoUser;
  }
  const account = decodeUserAccount(me);

  if (cacheKey !== "" && deps.cache !== null) {
    await setJson(
      deps.cache,
      cacheKey,
      account,
      userAccountCacheTTLSeconds,
      marshalUserAccount,
    );
  }
  return account;
}

export async function fetchSelfUsername(appId: string): Promise<string> {
  const deps = expoProviderDeps();
  const token = getAccessToken(appId);
  if (trimSpace(token) === "") {
    // No server token (unknown app or none configured): nothing to ask Expo.
    return "";
  }
  const cacheKey = selfUsernameCacheKey(token);
  if (deps.cache !== null) {
    const cachedValue = await deps.cache.get(cacheKey);
    if (cachedValue !== "") {
      return cachedValue;
    }
  }
  let expoAccount: UserAccount;
  try {
    expoAccount = await fetchUserAccountInformations({
      token,
      sessionSecret: null,
    });
  } catch {
    return "";
  }
  if (deps.cache !== null) {
    try {
      await deps.cache.set(
        cacheKey,
        expoAccount.username,
        selfUsernameCacheTTLSeconds,
      );
    } catch {
      // Go discards the Set error.
    }
  }
  return expoAccount.username;
}

// unknownAppName negative-caches a failed or empty name lookup so callers
// do not repeat the GraphQL round-trip on every call while Expo is
// unreachable.
const unknownAppName = "\x00unknown";

// fetchAppName returns the app's display name as configured on Expo, or ""
// when it cannot be resolved (missing/invalid token, network failure).
// Used as a dashboard display fallback in stateless mode, where the flat
// env carries no name, so best-effort by design: callers fall back to the id.
export async function fetchAppName(
  signal: AbortSignal,
  appId: string,
): Promise<string> {
  const deps = expoProviderDeps();
  const token = getAccessToken(appId);
  const cacheKey = appNameCacheKey(appId, token);
  if (deps.cache !== null) {
    const cachedValue = await deps.cache.get(cacheKey);
    if (cachedValue !== "") {
      if (cachedValue === unknownAppName) {
        return "";
      }
      return cachedValue;
    }
  }
  const query = `
		query FetchAppName($appId: String!) {
			app {
				byId(appId: $appId) {
					id
					name
				}
			}
		}
	`;
  let resp: unknown;
  try {
    resp = await makeGraphQLRequest(
      signal,
      query,
      { appId },
      { token, sessionSecret: null },
      testModeHeaders("FetchExpoAppName"),
    );
    throwIfGraphQLErrors(resp);
  } catch (err) {
    deps.logPrintf(
      sprintf(
        "[Expo] could not resolve app name for %s, falling back to the app id: %v",
        appId,
        err instanceof Error ? err.message : String(err),
      ),
    );
    // A caller-side abort says nothing about the app name: never
    // negative-cache it, or one cancelled request poisons the lookup
    // for the whole negative TTL. (Go caches it; recorded divergence.)
    if (signal.aborted) {
      return "";
    }
    if (deps.cache !== null) {
      try {
        await deps.cache.set(
          cacheKey,
          unknownAppName,
          unknownAppNameCacheTTLSeconds,
        );
      } catch {
        // Go discards the Set error.
      }
    }
    return "";
  }
  const name = asString(asRecord(dataAppById(resp))["name"]);
  if (deps.cache !== null) {
    try {
      if (name !== "") {
        await deps.cache.set(cacheKey, name, appNameCacheTTLSeconds);
      } else {
        await deps.cache.set(
          cacheKey,
          unknownAppName,
          unknownAppNameCacheTTLSeconds,
        );
      }
    } catch {
      // Go discards the Set error.
    }
  }
  return name;
}

// decodeRawBranchMapping parses a channel's branchMapping JSON string the
// way Go's json.Unmarshal into RawBranchMapping does; a malformed string
// throws the gostd JSON error.
export function decodeRawBranchMapping(raw: string): RawBranchMapping {
  const parsed = asRecord(jsonUnmarshal(utf8Bytes(raw)));
  const data = parsed["data"];
  return new RawBranchMapping({
    version: typeof parsed["version"] === "number" ? parsed["version"] : 0,
    data: Array.isArray(data)
      ? data.map((entry) => {
          const record = asRecord(entry);
          const logic = record["branchMappingLogic"];
          return {
            branchId: asString(record["branchId"]),
            // Go keeps the raw bytes; re-encoding the decoded value
            // preserves the only distinction callers test (the JSON
            // string "true" vs an object).
            branchMappingLogic:
              logic === undefined ? "" : JSON.stringify(logic),
          };
        })
      : null,
  });
}

// plainMappingBranchId returns the branch id of the first plain ("true")
// mapping entry, or "" when there is none.
export function plainMappingBranchId(mapping: RawBranchMapping): string {
  for (const entry of mapping.data ?? []) {
    let logic: unknown;
    try {
      logic = jsonUnmarshal(utf8Bytes(entry.branchMappingLogic));
    } catch {
      continue;
    }
    if (logic === "true") {
      return entry.branchId;
    }
  }
  return "";
}

function decodeChannelResolution(value: unknown): ChannelResolution {
  const record = asRecord(value);
  return new ChannelResolution({
    id: asString(record["id"]),
    branchName: asString(record["branchName"]),
    rollout: record["rollout"] ?? null,
  });
}

function marshalChannelResolution(resolution: ChannelResolution): string {
  // Go marshals the struct with omitempty on rollout; this provider never
  // sets it, so the cached payload is id+branchName only.
  return JSON.stringify({
    id: resolution.id,
    branchName: resolution.branchName,
  });
}

export async function fetchChannelMapping(
  appId: string,
  channelName: string,
): Promise<ChannelResolution | null> {
  const deps = expoProviderDeps();
  const cacheKey = channelMappingCacheKey(appId, channelName);
  if (deps.cache !== null) {
    const [mapping, ok] = await getJson(
      deps.cache,
      cacheKey,
      decodeChannelResolution,
    );
    if (ok && mapping !== null) {
      return mapping;
    }
  }

  const query = `
		query FetchAppChannel($appId: String!, $channelName: String!) {
			app {
				byId(appId: $appId) {
					id
					updateBranches(offset: 0, limit: 10000) {
						id
						name
					}
					updateChannelByName(name: $channelName) {
						id
						name
						branchMapping
					}
				}
			}
		}
	`;

  const expoToken = getAccessToken(appId);
  const resp = await makeGraphQLRequest(
    neverAbortingSignal(),
    query,
    { appId, channelName },
    { token: expoToken, sessionSecret: null },
    testModeHeaders("FetchExpoChannelMapping"),
  );
  throwIfGraphQLErrors(resp);

  const byId = asRecord(dataAppById(resp));
  const updateChannelByName = asRecord(byId["updateChannelByName"]);
  const branchMapping = decodeRawBranchMapping(
    asString(updateChannelByName["branchMapping"]),
  );

  const branchId = plainMappingBranchId(branchMapping);
  if (branchId === "") {
    return null;
  }

  let branchName = "";
  for (const branch of asArray(byId["updateBranches"])) {
    const record = asRecord(branch);
    if (asString(record["id"]) === branchId) {
      branchName = asString(record["name"]);
      break;
    }
  }
  if (branchName === "") {
    return null;
  }

  const result = new ChannelResolution({
    id: asString(updateChannelByName["id"]),
    branchName,
  });
  if (deps.cache !== null) {
    await setJson(
      deps.cache,
      cacheKey,
      result,
      channelMappingCacheTTLSeconds,
      marshalChannelResolution,
    );
  }
  return result;
}

export async function fetchBranchesMapping(
  appId: string,
): Promise<BranchMapping[] | null> {
  const query = `
		query FetchAppChannel($appId: String!) {
			app {
				byId(appId: $appId) {
					id
					updateBranches(offset: 0, limit: 10000) {
						id
						name
					}
					updateChannels(offset: 0, limit: 10000) {
						id
						name
						branchMapping
					}
				}
			}
		}
	`;

  const expoToken = getAccessToken(appId);
  const resp = await makeGraphQLRequest(
    neverAbortingSignal(),
    query,
    { appId },
    { token: expoToken, sessionSecret: null },
    testModeHeaders("FetchExpoBranches"),
  );
  throwIfGraphQLErrors(resp);

  const byId = asRecord(dataAppById(resp));
  const branchIdToChannels = new Map<string, string[]>();
  for (const channel of asArray(byId["updateChannels"])) {
    const record = asRecord(channel);
    const mapping = decodeRawBranchMapping(asString(record["branchMapping"]));
    for (const entry of mapping.data ?? []) {
      let logic: unknown;
      try {
        logic = jsonUnmarshal(utf8Bytes(entry.branchMappingLogic));
      } catch {
        continue;
      }
      if (logic === "true") {
        const names = branchIdToChannels.get(entry.branchId) ?? [];
        names.push(asString(record["name"]));
        branchIdToChannels.set(entry.branchId, names);
      }
    }
  }

  let branchMappings: BranchMapping[] | null = null;
  for (const branch of asArray(byId["updateBranches"])) {
    const record = asRecord(branch);
    const branchId = asString(record["id"]);
    const branchName = asString(record["name"]);
    const channelNames = branchIdToChannels.get(branchId);
    branchMappings ??= [];
    if (channelNames === undefined || channelNames.length === 0) {
      branchMappings.push(
        new BranchMapping({ branchName, branchId, channelName: null }),
      );
      continue;
    }
    for (const channelName of channelNames) {
      branchMappings.push(
        new BranchMapping({ branchName, branchId, channelName }),
      );
    }
  }
  return branchMappings;
}

export async function createBranch(appId: string, branch: string): Promise<void> {
  const query = `
		mutation CreateUpdateBranchForAppMutation($appId: ID!, $name: String!) {
		  updateBranch {
			createUpdateBranchForApp(appId: $appId, name: $name) {
			  id
			}
		  }
		}
	`;
  const token = getAccessToken(appId);
  const resp = await makeGraphQLRequest(
    neverAbortingSignal(),
    query,
    { appId, name: branch },
    { token, sessionSecret: null },
    testModeHeaders("CreateBranch"),
  );
  // A rejected mutation must not report success (Go ignores the errors
  // array here; recorded fail-closed divergence).
  throwIfGraphQLErrors(resp);
}

export class App {
  id = "";
  name = "";

  constructor(init?: Partial<App>) {
    Object.assign(this, init);
  }
}
