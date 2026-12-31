// Idiomatic edition (pilot double translation) of internal/handlers/manifest_handler.go.
// Fetch Request/Response instead of net/http; the protocol service is injected.
export interface DeviceCheckIn {
  appId: string;
  easClientId: string;
  currentUpdateId: string;
  failedUpdateIdsRaw: string;
  fatalError: string;
  rejected: boolean;
  deviceModel: string;
  osName: string;
  osVersion: string;
  appVersion: string;
  channelName: string;
  platform: string;
  runtimeVersion: string;
  observedAt: Date | null;
}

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
  updateType: number; // types.UpdateType: NormalUpdate = 0 (iota), rollback otherwise
  blockedSurf: { branchName: string; token: string } | null;
}

export class ExpoProtocolError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "ExpoProtocolError";
    this.statusCode = statusCode;
  }
}

export interface ManifestProtocolService {
  resolveUpdateForDevice(params: ManifestRequestParams): Promise<UpdateDecision>;
  putNoUpdateAvailableInResponse(params: ManifestRequestParams, headers: Headers): Promise<Response>;
  putUpdateInResponse(params: ManifestRequestParams, update: { updateId: string }, refusedBranch: string, headers: Headers): Promise<Response>;
  putRollbackInResponse(params: ManifestRequestParams, update: { updateId: string }, headers: Headers): Promise<Response>;
}

export interface ManifestHandlerOptions {
  legacyFallbackAppId?: () => string;
  mainSigningKeyId?: string;
  newRequestId?: () => string;
  setUploadedContentHeaders?: (headers: Headers) => void;
  log?: (message: string) => void;
  // HeaderDictionary/SetSurfBlocked equivalents (services package, untranslated).
  encodeServerDefinedHeaders?: (params: ManifestRequestParams, result: UpdateDecision) => string;
}

export const maxRequestedBranchLen = 128;
export const maxExpectSignatureLen = 1024;
export const surfBlockedHeader = "xprem-surf-blocked";
export const serverDefinedHeadersHeader = "expo-server-defined-headers";

const byteLen = (s: string): number => new TextEncoder().encode(s).length;

export function resolveAppId(request: Request, legacyFallbackAppId: () => string = () => ""): string {
  return request.headers.get("expo-app-id") || legacyFallbackAppId();
}

export function requestedBranch(request: Request): string {
  const branchName = request.headers.get("xprem-branch") ?? "";
  return byteLen(branchName) > maxRequestedBranchLen ? "" : branchName;
}

// Minimal RFC 8941 dictionary reader for the one member this handler needs:
// keyid as a string item. Anything unparseable still asks for a signature and
// gets the main key (Go behavior via httpsfv).
export function requestedSigningKey(header: string[], mainSigningKeyId = "main"): string {
  if (header.length === 0 || (header.length === 1 && header[0] === "")) return "";
  const value = header.join(", ");
  if (byteLen(value) > maxExpectSignatureLen) return mainSigningKeyId;
  const match = value.match(/(?:^|,)\s*keyid\s*=\s*"((?:\\.|[^"\\])*)"/);
  if (!match) return mainSigningKeyId;
  const id = match[1].replace(/\\(.)/g, "$1");
  return id === "" ? mainSigningKeyId : id;
}

function parsePlatform(raw: string): string {
  if (raw === "ios" || raw === "android") return raw;
  throw new Error("Invalid platform");
}

export function manifestParams(
  request: Request,
  requestId: string,
  options: ManifestHandlerOptions = {},
): ManifestRequestParams {
  const appId = resolveAppId(request, options.legacyFallbackAppId);
  if (appId === "") throw new Error("No app id provided");
  const channelName = request.headers.get("expo-channel-name") ?? "";
  if (channelName === "") throw new Error("No channel name provided");
  const rawProtocol = request.headers.get("expo-protocol-version") ?? "";
  if (!/^[+-]?\d+$/.test(rawProtocol)) throw new Error("Invalid protocol version");
  let protocolVersion: bigint;
  try {
    protocolVersion = BigInt(rawProtocol);
    if (protocolVersion > 9223372036854775807n || protocolVersion < -9223372036854775808n) throw new RangeError();
  } catch {
    throw new Error("Invalid protocol version");
  }
  const url = new URL(request.url);
  const platform = parsePlatform(request.headers.get("expo-platform") || url.searchParams.get("platform") || "");
  const runtimeVersion = request.headers.get("expo-runtime-version") || url.searchParams.get("runtimeVersion") || "";
  if (runtimeVersion === "") throw new Error("No runtime version provided");
  const expectSignature = request.headers.get("expo-expect-signature");
  return {
    requestId,
    appId,
    channelName,
    platform,
    runtimeVersion,
    protocolVersion,
    xpremBranch: requestedBranch(request),
    surfBlockTokens: request.headers.get(surfBlockedHeader) ?? "",
    clientId: request.headers.get("EAS-Client-ID") ?? "",
    currentUpdateId: request.headers.get("expo-current-update-id") ?? "",
    embeddedUpdateId: request.headers.get("expo-embedded-update-id") ?? "",
    signingKeyId: requestedSigningKey(expectSignature === null ? [] : [expectSignature], options.mainSigningKeyId),
    expoFatalError: request.headers.get("expo-fatal-error") ?? "",
    recentFailedUpdateIds: request.headers.get("Expo-Recent-Failed-Update-Ids") ?? "",
  };
}

const emptyCheckIn = (partial: Partial<DeviceCheckIn>): DeviceCheckIn => ({
  appId: "", easClientId: "", currentUpdateId: "", failedUpdateIdsRaw: "", fatalError: "",
  rejected: false, deviceModel: "", osName: "", osVersion: "", appVersion: "",
  channelName: "", platform: "", runtimeVersion: "", observedAt: null, ...partial,
});

export class ExpoProtocolHandler {
  private onDeviceCheckIn: ((checkIn: DeviceCheckIn) => void) | null = null;
  private protocolService: ManifestProtocolService;
  private options: ManifestHandlerOptions;

  constructor(protocolService: ManifestProtocolService, options: ManifestHandlerOptions = {}) {
    this.protocolService = protocolService;
    this.options = options;
  }

  setOnDeviceCheckIn(fn: ((checkIn: DeviceCheckIn) => void) | null): void {
    this.onDeviceCheckIn = fn;
  }

  private reportRejectedCrash(appId: string, params: ManifestRequestParams): void {
    if (!this.onDeviceCheckIn || params.clientId === "" || params.expoFatalError === "") return;
    this.onDeviceCheckIn(emptyCheckIn({
      appId, easClientId: params.clientId, fatalError: params.expoFatalError, rejected: true,
    }));
  }

  async handleManifest(request: Request): Promise<Response> {
    const headers = new Headers();
    this.options.setUploadedContentHeaders?.(headers);
    const requestId = this.options.newRequestId?.() ?? crypto.randomUUID();
    const log = this.options.log ?? (() => {});
    let params: ManifestRequestParams;
    try {
      params = manifestParams(request, requestId, this.options);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log(`[RequestID: ${requestId}] ${message}`);
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(`${message}\n`, { status: 400, headers });
    }
    let result: UpdateDecision;
    try {
      result = await this.protocolService.resolveUpdateForDevice(params);
    } catch (e) {
      const svcErr = e instanceof ExpoProtocolError ? e : null;
      const status = svcErr?.statusCode ?? 500;
      const message = svcErr?.message ?? "Internal operational error";
      if (status >= 500) this.reportRejectedCrash(params.appId, params);
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(`${message}\n`, { status, headers });
    }
    if (this.onDeviceCheckIn && params.clientId !== "") {
      this.onDeviceCheckIn(emptyCheckIn({
        appId: params.appId,
        easClientId: params.clientId,
        currentUpdateId: params.currentUpdateId,
        failedUpdateIdsRaw: params.recentFailedUpdateIds,
        fatalError: params.expoFatalError,
        channelName: params.channelName,
        platform: params.platform,
        runtimeVersion: params.runtimeVersion,
      }));
    }
    const encoded = this.options.encodeServerDefinedHeaders?.(params, result) ?? "";
    if (encoded !== "") headers.set(serverDefinedHeadersHeader, encoded);
    const refusedBranch = result.blockedSurf?.branchName ?? "";
    if (result.update === null) {
      log(`[RequestID: ${requestId}] No update found for runtimeVersion: ${params.runtimeVersion} in branch: ${result.branchName}`);
      return this.protocolService.putNoUpdateAvailableInResponse(params, headers);
    }
    if (result.updateType === 0) {
      return this.protocolService.putUpdateInResponse(params, result.update, refusedBranch, headers);
    }
    return this.protocolService.putRollbackInResponse(params, result.update, headers);
  }
}
