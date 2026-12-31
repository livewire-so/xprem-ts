// Stage-3 pilot. Local stubs below replace untranslated MIT dependencies.
// The Web API passes Headers to the response writers and omits Go context.
// Fetch folds repeated header lines, so Header.Get cannot recover the first
// line. Signature negotiation already joins lines with the same separator.
// Query values assume UTF-8. Web Crypto supplies the default UUID source
// when the pilot caller does not inject one. Logging uses the supplied hook.
// The class forwards to the handler body below to preserve Go declaration order.

export interface DeviceCheckIn {
  appId: string;
  easClientId: string;
  // The launched update, including the embedded bundle's own ID.
  currentUpdateId: string;
  // The consumer parses the structured list of quoted UUIDs.
  failedUpdateIdsRaw: string;
  // Sent once, on the first poll after a crash.
  fatalError: string;
  // A rejected poll leaves no durable record. Keep only its crash detail.
  rejected: boolean;
  // Telemetry only. Empty means the device did not report the value.
  deviceModel: string;
  osName: string;
  osVersion: string;
  appVersion: string;
  channelName: string;
  platform: string;
  runtimeVersion: string;
  // null represents Go's zero time. A manifest poll observes the device live.
  observedAt: Date | null;
}

type OnDeviceCheckIn = (checkIn: DeviceCheckIn) => void;

export class ExpoProtocolHandler {
  private readonly protocolService: ManifestProtocolService;
  private readonly options: ManifestHandlerOptions;
  private onDeviceCheckIn: OnDeviceCheckIn | null = null;

  constructor(service: ManifestProtocolService, options: ManifestHandlerOptions = {}) {
    this.protocolService = service;
    this.options = options;
  }

  // The recorder schedules its own background work. Leave it null to disable it.
  setOnDeviceCheckIn(fn: OnDeviceCheckIn | null): void {
    this.onDeviceCheckIn = fn;
  }

  async handleManifest(request: Request): Promise<Response> {
    return handleManifest(request, this.protocolService, this.options, this.onDeviceCheckIn);
  }
}

// Older clients cannot supply an app ID. Only those polls use the legacy app.
export function resolveAppId(request: Request, legacyFallback?: () => string): string {
  const appId = request.headers.get("expo-app-id");
  if (appId) {
    return appId;
  }
  return legacyFallback?.() ?? "";
}

// Only transient failures retain the one-shot crash detail for the next poll.
function reportRejectedCrash(
  onDeviceCheckIn: OnDeviceCheckIn | null,
  appId: string,
  params: ManifestRequestParams,
): void {
  if (onDeviceCheckIn === null || params.clientId === "" || params.expoFatalError === "") {
    return;
  }
  onDeviceCheckIn({
    appId,
    easClientId: params.clientId,
    currentUpdateId: "",
    failedUpdateIdsRaw: "",
    fatalError: params.expoFatalError,
    rejected: true,
    deviceModel: "",
    osName: "",
    osVersion: "",
    appVersion: "",
    channelName: "",
    platform: "",
    runtimeVersion: "",
    observedAt: null,
  });
}

export const maxRequestedBranchLen = 128;

// An overlong branch name leaves the device eligible for an ordinary poll.
export function requestedBranch(request: Request): string {
  const branchName = request.headers.get("xprem-branch") ?? "";
  if (new TextEncoder().encode(branchName).length > maxRequestedBranchLen) {
    return "";
  }
  return branchName;
}

export const maxExpectSignatureLen = 1024;

// Even an unusable dictionary asks for a signature with the original key.
export function requestedSigningKey(header: string[], mainSigningKeyId = "main"): string {
  if (header.length === 0 || (header.length === 1 && header[0] === "")) {
    return "";
  }
  const value = header.join(", ");
  const originalKey = mainSigningKeyId || "main";
  if (new TextEncoder().encode(value).length > maxExpectSignatureLen) {
    return originalKey;
  }
  return dictionaryKeyId(value) || originalKey;
}

export function manifestParams(
  request: Request,
  requestId: string,
  options: ManifestHandlerOptions = {},
): ManifestRequestParams {
  const appId = resolveAppId(request, options.legacyFallbackAppId);
  if (appId === "") {
    throw new PortError("No app id provided");
  }

  const headers = request.headers;
  const channelName = headers.get("expo-channel-name") ?? "";
  if (channelName === "") {
    throw new PortError("No channel name provided");
  }

  const rawVersion = headers.get("expo-protocol-version") ?? "";
  if (!/^[+-]?[0-9]+$/.test(rawVersion)) {
    throw new PortError("Invalid protocol version");
  }
  const protocolVersion = BigInt(rawVersion);
  if (BigInt.asIntN(64, protocolVersion) !== protocolVersion) {
    throw new PortError("Invalid protocol version");
  }

  const rawPlatform = headers.get("expo-platform") || queryGet(request, "platform");
  if (rawPlatform !== "ios" && rawPlatform !== "android") {
    throw new PortError("Invalid platform");
  }

  const runtimeVersion = headers.get("expo-runtime-version") || queryGet(request, "runtimeVersion");
  if (runtimeVersion === "") {
    throw new PortError("No runtime version provided");
  }

  const expectSignature = headers.get("expo-expect-signature");
  return {
    requestId,
    appId,
    channelName,
    platform: rawPlatform,
    runtimeVersion,
    protocolVersion,
    xpremBranch: requestedBranch(request),
    surfBlockTokens: headers.get(surfBlockedHeader) ?? "",
    clientId: headers.get("EAS-Client-ID") ?? "",
    currentUpdateId: headers.get("expo-current-update-id") ?? "",
    embeddedUpdateId: headers.get("expo-embedded-update-id") ?? "",
    signingKeyId: requestedSigningKey(
      expectSignature === null ? [] : [expectSignature],
      options.mainSigningKeyId,
    ),
    expoFatalError: headers.get("expo-fatal-error") ?? "",
    recentFailedUpdateIds: headers.get("Expo-Recent-Failed-Update-Ids") ?? "",
  };
}

function serverDefinedHeaders(params: ManifestRequestParams, result: UpdateDecision): string {
  if (result.blockedSurf !== null) {
    return setSurfBlocked(params.surfBlockTokens, result.blockedSurf.token);
  }
  return "";
}

function writeServerDefinedHeaders(headers: Headers, encoded: string): void {
  if (encoded !== "") {
    headers.set(serverDefinedHeadersHeader, encoded);
  }
}

async function handleManifest(
  request: Request,
  protocolService: ManifestProtocolService,
  options: ManifestHandlerOptions,
  onDeviceCheckIn: OnDeviceCheckIn | null,
): Promise<Response> {
  const headers = new Headers();
  (options.setUploadedContentHeaders ?? setUploadedContentHeaders)(headers);
  const newRequestId = options.newRequestId ?? crypto.randomUUID.bind(crypto);
  const requestId = newRequestId();

  let params: ManifestRequestParams;
  try {
    params = manifestParams(request, requestId, options);
  } catch (err) {
    if (!(err instanceof PortError)) {
      throw err;
    }
    options.log?.("[RequestID: " + requestId + "] " + err.message);
    return httpError(headers, err.message, 400);
  }
  const appId = params.appId;

  let result: UpdateDecision;
  try {
    result = await protocolService.resolveUpdateForDevice({ ...params });
  } catch (err) {
    const svcErr = errorsAs(err, ExpoProtocolError);
    const status = svcErr?.statusCode ?? 500;
    const message = svcErr?.message ?? "Internal operational error";
    if (status >= 500) {
      reportRejectedCrash(onDeviceCheckIn, appId, params);
    }
    return httpError(headers, message, status);
  }
  if (onDeviceCheckIn !== null && params.clientId !== "") {
    onDeviceCheckIn({
      appId,
      easClientId: params.clientId,
      currentUpdateId: params.currentUpdateId,
      failedUpdateIdsRaw: params.recentFailedUpdateIds,
      fatalError: params.expoFatalError,
      rejected: false,
      deviceModel: "",
      osName: "",
      osVersion: "",
      appVersion: "",
      channelName: params.channelName,
      platform: params.platform,
      runtimeVersion: params.runtimeVersion,
      observedAt: null,
    });
  }

  // Set before writing the response so noUpdateAvailable carries the verdict too.
  const encode = options.encodeServerDefinedHeaders ?? serverDefinedHeaders;
  writeServerDefinedHeaders(headers, encode({ ...params }, { ...result }));
  const refusedBranch = result.blockedSurf?.branchName ?? "";

  // Response writers own signing. Let signing failures propagate to the caller.
  if (result.update === null) {
    options.log?.(
      "[RequestID: " + requestId + "] No update found for runtimeVersion: " +
      params.runtimeVersion + " in branch: " + result.branchName,
    );
    return protocolService.putNoUpdateAvailableInResponse(params, headers);
  }

  if (result.updateType === normalUpdate) {
    return protocolService.putUpdateInResponse(params, { ...result.update }, refusedBranch, headers);
  } else {
    return protocolService.putRollbackInResponse(params, { ...result.update }, headers);
  }
}

// Pilot stubs for services, types, configuration and handler dependencies.
export interface ManifestRequestParams {
  requestId: string;
  appId: string;
  channelName: string;
  platform: string;
  runtimeVersion: string;
  protocolVersion: bigint;
  clientId: string;
  currentUpdateId: string;
  embeddedUpdateId: string;
  signingKeyId: string;
  expoFatalError: string;
  recentFailedUpdateIds: string;
  xpremBranch: string;
  surfBlockTokens: string;
}

export interface UpdateDecision {
  update: { updateId: string } | null;
  branchName: string;
  updateType: number;
  blockedSurf: { branchName: string; token: string } | null;
}

const normalUpdate = 0;

class PortError extends Error {
  readonly code: string;
  readonly causes: unknown[] = [];

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    this.code = this.name;
  }
}

export class ExpoProtocolError extends PortError {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface ManifestProtocolService {
  resolveUpdateForDevice(params: ManifestRequestParams): Promise<UpdateDecision>;
  putNoUpdateAvailableInResponse(params: ManifestRequestParams, headers: Headers): Promise<Response>;
  putUpdateInResponse(
    params: ManifestRequestParams,
    update: { updateId: string },
    refusedBranch: string,
    headers: Headers,
  ): Promise<Response>;
  putRollbackInResponse(
    params: ManifestRequestParams,
    update: { updateId: string },
    headers: Headers,
  ): Promise<Response>;
}

export interface ManifestHandlerOptions {
  legacyFallbackAppId?: () => string;
  mainSigningKeyId?: string;
  newRequestId?: () => string;
  setUploadedContentHeaders?: (headers: Headers) => void;
  log?: (msg: string) => void;
  encodeServerDefinedHeaders?: (params: ManifestRequestParams, result: UpdateDecision) => string;
}

export const surfBlockedHeader = "xprem-surf-blocked";
export const serverDefinedHeadersHeader = "expo-server-defined-headers";

function setUploadedContentHeaders(headers: Headers): void {
  headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  headers.set("X-Content-Type-Options", "nosniff");
}

// Only one dictionary member is contributed by this handler. Keep the newest
// verdict first and drop whole tokens when the member would exceed its bound.
function setSurfBlocked(carriedTokens: string, token: string): string {
  const maxSurfBlockTokens = 5;
  const maxSurfBlockTokensRaw = 2048;
  const maxHeaderDictionaryValue = 512;
  if (/[^\x20-\x7e]/.test(token) || token.length > maxHeaderDictionaryValue) {
    return "";
  }
  const raw = new TextEncoder().encode(carriedTokens).subarray(0, maxSurfBlockTokensRaw);
  const carried = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw)
    .split(",")
    .map((s) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""))
    .filter((s) => /^[A-Za-z0-9_-]+$/.test(s))
    .slice(0, maxSurfBlockTokens);
  const tokens = [token];
  let size = token.length;
  for (const carriedToken of carried) {
    if (tokens.length === maxSurfBlockTokens) {
      break;
    }
    if (tokens.includes(carriedToken) || size + 1 + carriedToken.length > maxHeaderDictionaryValue) {
      continue;
    }
    tokens.push(carriedToken);
    size += 1 + carriedToken.length;
  }
  const value = tokens.join(",");
  return value === "" ? "" : surfBlockedHeader + '="' + value.replace(/["\\]/g, "\\$&") + '"';
}

// Pilot substitutes for errors.As, http.Error and URL.Query().Get.
function errorsAs<T extends Error>(err: unknown, target: new (...args: never[]) => T): T | null {
  const pending = [err];
  const seen = new Set<Error>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current instanceof target) {
      return current;
    }
    if (!(current instanceof Error) || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if ("causes" in current && Array.isArray(current.causes)) {
      for (let i = current.causes.length - 1; i >= 0; i--) {
        pending.push(current.causes[i]);
      }
    } else if (current instanceof AggregateError) {
      pending.push(...current.errors.slice().reverse());
    } else {
      pending.push(current.cause);
    }
  }
  return null;
}

function httpError(headers: Headers, message: string, status: number): Response {
  headers.delete("Content-Length");
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(message + "\n", { status, headers });
}

function queryGet(request: Request, key: string): string {
  // Go discards malformed pairs and keeps the first surviving value per key.
  for (const pair of new URL(request.url).search.slice(1).split("&")) {
    if (pair.includes(";") || /%(?![0-9a-fA-F]{2})/.test(pair)) {
      continue;
    }
    const value = new URLSearchParams("?" + pair).get(key);
    if (value !== null) {
      return value;
    }
  }
  return "";
}

// Pilot substitute for httpsfv.UnmarshalDictionary (RFC 8941). Validate every
// member, including parameters and inner lists, before trusting a string keyid.
function dictionaryKeyId(value: string): string {
  let pos = 0;
  let id = "";

  function take(pattern: RegExp): string {
    pattern.lastIndex = pos;
    const match = pattern.exec(value);
    if (match === null) {
      return "";
    }
    pos = pattern.lastIndex;
    return match[0];
  }

  function key(): string {
    return take(/[a-z*][a-z0-9_.*-]*/y);
  }

  // Keep the wire spelling so a token can never be mistaken for a string.
  function bareItem(): string {
    return take(/"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\["\\])*"/y)
      || take(/[A-Za-z*][A-Za-z0-9!#$%&'*+.^_\x60|~:/-]*/y)
      || take(/-?(?:[0-9]{1,12}\.[0-9]{1,3}|[0-9]{1,15})/y)
      || take(/\?[01]/y)
      || take(/:(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?:/y);
  }

  function parameters(): boolean {
    while (take(/; */y)) {
      if (!key() || (take(/=/y) && !bareItem())) {
        return false;
      }
    }
    return true;
  }

  function innerList(): boolean {
    take(/ +/y);
    while (!take(/\)/y)) {
      if (!bareItem() || !parameters()) {
        return false;
      }
      if (value[pos] !== ")" && !take(/ +/y)) {
        return false;
      }
    }
    return true;
  }

  take(/ +/y);
  while (true) {
    const member = key();
    if (!member) {
      return "";
    }
    let item = "";
    if (take(/=/y)) {
      if (take(/\(/y)) {
        if (!innerList()) {
          return "";
        }
      } else {
        item = bareItem();
        if (!item) {
          return "";
        }
      }
    }
    if (!parameters()) {
      return "";
    }
    if (member === "keyid") {
      id = item.startsWith('"') ? item.slice(1, -1).replace(/\\(["\\])/g, "$1") : "";
    }
    take(/[ \t]+/y);
    if (pos === value.length) {
      return id;
    }
    if (!take(/,[ \t]*/y)) {
      return "";
    }
  }
}
