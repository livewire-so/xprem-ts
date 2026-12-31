// Port of internal/handlers/manifest_handler.go.
//
// TODO(port): the protocol service, its params, and the header
// dictionary come from services_seam.ts until internal/services is
// integrated; see that file's header. The dictionary constructor and
// setSurfBlocked are injected deps for the same reason.

import { legacyFallbackAppId, mainSigningKeyId } from "../../config/apps.ts";
import { strconvParseInt } from "../gostd/strconv.ts";
import { byteLength } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { normalUpdate, parsePlatform } from "../types/types.ts";
import { PortError, errorsAs } from "../types/errors.ts";
import {
  type Handler,
  type RequestScope,
  headerValue,
  httpError,
  logPrintf,
  mergePresetHeaders,
  newUuidString,
  queryValue,
  serviceContext,
  withResponseHeaders,
} from "./http_seam.ts";
import {
  ExpoProtocolError,
  type ExpoProtocolService,
  type HeaderDictionary,
  ManifestRequestParams,
  type UpdateDecision,
  serverDefinedHeadersHeader,
} from "./services_seam.ts";
import { typedErrorStatusMessage } from "./errors.ts";
import { setUploadedContentHeaders } from "./uploaded_content.ts";

// DeviceCheckIn is everything one manifest poll tells the device
// registry: who polled, from where, what it currently runs, and which
// updates crashed on it. The seam's vocabulary type, kept on this side
// on purpose (the leaf-vocabulary pattern): the wired recorder
// consumes it without the handler importing the recorder's package.
export class DeviceCheckIn {
  appId = "";
  easClientId = "";
  // currentUpdateId is the update the device is RUNNING (the launched
  // update: one that crashed at launch never appears here). A device
  // on the embedded bundle reports the embedded update's OWN id, which
  // no updates table row matches; absent only on clients that sent no
  // header.
  currentUpdateId = "";
  // failedUpdateIdsRaw is the Expo-Recent-Failed-Update-IDs header
  // verbatim (a structured-field list of quoted UUIDs); parsing
  // belongs to the consumer.
  failedUpdateIdsRaw = "";
  // fatalError is the Expo-Fatal-Error header: the crash detail, sent
  // by the client exactly once, on the first poll after the crash.
  fatalError = "";
  // rejected marks a poll the server answered with an error. Such a
  // poll is no evidence that a device exists and must leave nothing
  // durable behind, so the recorder keeps only the crash detail, in
  // memory, to re-attach to the next poll that does resolve. Only set
  // on a poll carrying one: every other signal a check-in holds
  // survives on its own (the failed-id header is sticky, the device
  // re-registers on its next poll), while the crash detail is sent
  // once and is gone if this request drops it.
  rejected = false;
  // Hardware and OS of the device, spelled as expo-device spells them,
  // plus the store version of the binary. Telemetry-only: the manifest
  // headers carry nothing of the sort, so these are empty on every
  // poll and empty always means "not reported", never "changed to
  // empty".
  deviceModel = "";
  osName = "";
  osVersion = "";
  appVersion = "";
  // channelName is the expo-channel-name header; empty on telemetry
  // check-ins.
  channelName = "";
  // platform and runtimeVersion are what the device declares it runs,
  // which names the embedded bundle where currentUpdateId cannot.
  platform = "";
  runtimeVersion = "";
  // observedAt is when the device was running currentUpdateId (unix
  // nanoseconds). Zero means "as this arrives", which is what a
  // manifest poll means: it answers the device live. Telemetry sets
  // it to the newest record of the batch, which may be much older,
  // and that is the difference the registry needs to stop a late
  // backlog from overwriting fresher news.
  observedAt: bigint = zeroTime;

  constructor(init?: Partial<DeviceCheckIn>) {
    Object.assign(this, init);
  }
}

export type DeviceCheckInRecorder = (
  ctx: AbortSignal,
  checkIn: DeviceCheckIn,
) => void | Promise<void>;

// ExpoProtocolHandlerDeps carries the services free functions the
// handler needs. Without them a blocked-surf verdict cannot be
// encoded, and the handler refuses rather than silently dropping it:
// a device that never learns the verdict re-asks for the refused
// branch on every poll.
export interface ExpoProtocolHandlerDeps {
  newHeaderDictionary?: () => HeaderDictionary;
  setSurfBlocked?: (
    dictionary: HeaderDictionary,
    carriedTokens: string,
    token: string,
  ) => void;
}

export class ExpoProtocolHandler {
  protocolService: ExpoProtocolService;
  // onDeviceCheckIn, when wired, registers the polling device in the
  // universal device registry. A method-value seam like the audit
  // recorder: the composition root wires it when the registry is
  // enabled, and it must never block or fail the manifest path (the
  // wired side runs its registry write in the background).
  onDeviceCheckIn: DeviceCheckInRecorder | null = null;
  deps: ExpoProtocolHandlerDeps;

  constructor(
    protocolService: ExpoProtocolService,
    deps: ExpoProtocolHandlerDeps = {},
  ) {
    this.protocolService = protocolService;
    this.deps = deps;
  }

  // setOnDeviceCheckIn wires the device check-in recorder; null (never
  // called) keeps manifest polls side-effect free.
  setOnDeviceCheckIn(fn: DeviceCheckInRecorder | null): void {
    this.onDeviceCheckIn = fn;
  }

  // reportRejectedCrash hands the one-shot crash detail of a refused
  // poll to the registry seam, and only that: no remote address, so
  // nothing resolves a place for a device we are not registering. A
  // poll carrying no crash detail is not reported at all, which keeps
  // a refused request exactly as free of side effects as it was. The
  // caller decides WHEN to reach here, and only does so for a
  // transient failure: there is nothing to hold a detail for when the
  // answer is that the app does not exist.
  reportRejectedCrash(
    scope: RequestScope,
    appId: string,
    params: ManifestRequestParams,
  ): void {
    if (
      this.onDeviceCheckIn === null ||
      params.clientId === "" ||
      params.expoFatalError === ""
    ) {
      return;
    }
    this.recordCheckIn(
      scope,
      new DeviceCheckIn({
        appId,
        easClientId: params.clientId,
        fatalError: params.expoFatalError,
        rejected: true,
      }),
    );
  }

  // recordCheckIn invokes the recorder without letting it block or
  // fail the manifest path: a synchronous throw or a rejected promise
  // is logged and absorbed, which is the contract the seam documents.
  recordCheckIn(scope: RequestScope, checkIn: DeviceCheckIn): void {
    if (this.onDeviceCheckIn === null) {
      return;
    }
    try {
      const result = this.onDeviceCheckIn(scope.signal, checkIn);
      if (result instanceof Promise) {
        const supervised = result.catch((err: unknown) => {
          logPrintf(scope, "device check-in recorder failed: %v", err);
        });
        if (scope.waitUntil !== undefined) {
          scope.waitUntil(supervised);
        }
      }
    } catch (err) {
      logPrintf(scope, "device check-in recorder failed: %v", err);
    }
  }

  handleManifest: Handler = async (request, scope) => {
    const preset = new Headers(scope.responseHeaders);
    setUploadedContentHeaders(preset);
    const requestId = newUuidString(scope);

    let params: ManifestRequestParams;
    try {
      params = manifestParams(request, scope, requestId);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] %v", requestId, err);
      return httpError(
        err instanceof Error ? err.message : String(err),
        400,
        preset,
      );
    }
    const appId = params.appId;
    const ctx = serviceContext(scope);

    let result: UpdateDecision;
    try {
      result = await this.protocolService.resolveUpdateForDevice(ctx, params);
    } catch (err) {
      const svcErr = errorsAs(err, ExpoProtocolError);
      let status = 500;
      let message = "Internal operational error";
      if (svcErr !== null) {
        ({ status, message } = typedErrorStatusMessage(
          svcErr.statusCode,
          svcErr.messageText,
          "Internal operational error",
        ));
      }
      if (status >= 500) {
        this.reportRejectedCrash(scope, appId, params);
      }
      return httpError(message, status, preset);
    }
    if (this.onDeviceCheckIn !== null && params.clientId !== "") {
      this.recordCheckIn(
        scope,
        new DeviceCheckIn({
          appId,
          easClientId: params.clientId,
          currentUpdateId: params.currentUpdateId,
          failedUpdateIdsRaw: params.recentFailedUpdateIds,
          fatalError: params.expoFatalError,
          channelName: params.channelName,
          platform: params.platform,
          runtimeVersion: params.runtimeVersion,
        }),
      );
    }

    // Set before any response is written so it also rides a
    // noUpdateAvailable.
    let serverHeaders: Record<string, string>;
    try {
      serverHeaders = this.serverDefinedHeaderValues(params, result);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] %v", requestId, err);
      return httpError("Internal operational error", 500, preset);
    }
    const refusedBranch = result.blockedSurf?.branchName ?? "";

    // Signing verification point: params.signingKeyId is nonempty
    // whenever the device asked for a signature, and the put* methods
    // must sign with exactly that key or fail. An unknown or retired
    // keyid is a service error (Go: keyStore.PrivateSigningKey
    // refuses), never a reason to serve the manifest unsigned or
    // under a different key; the handler's part is to render that
    // failure as a 500 and never retry unsigned.
    let response: Response;
    try {
      if (result.update === null) {
        logPrintf(
          scope,
          "[RequestID: %s] No update found for runtimeVersion: %s in branch: %s",
          requestId,
          params.runtimeVersion,
          result.branchName,
        );
        response = await this.protocolService.putNoUpdateAvailableInResponse(
          ctx,
          params,
        );
      } else if (result.updateType === normalUpdate) {
        response = await this.protocolService.putUpdateInResponse(
          ctx,
          params,
          result.update,
          refusedBranch,
        );
      } else {
        response = await this.protocolService.putRollbackInResponse(
          ctx,
          params,
          result.update,
        );
      }
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] %v", requestId, err);
      this.reportRejectedCrash(scope, appId, params);
      return httpError("Internal operational error", 500, preset);
    }
    return withResponseHeaders(
      mergePresetHeaders(response, preset),
      serverHeaders,
    );
  };

  serverDefinedHeaderValues(
    params: ManifestRequestParams,
    result: UpdateDecision,
  ): Record<string, string> {
    if (result.blockedSurf === null) {
      return {};
    }
    const { newHeaderDictionary, setSurfBlocked } = this.deps;
    if (newHeaderDictionary === undefined || setSurfBlocked === undefined) {
      throw new PortError(
        "branch surf verdict cannot be encoded: header dictionary seam is not wired",
      );
    }
    const dictionary = newHeaderDictionary();
    setSurfBlocked(dictionary, params.surfBlockTokens, result.blockedSurf.token);
    const encoded = dictionary.encode();
    return encoded === ""
      ? {}
      : { [serverDefinedHeadersHeader]: encoded };
  }
}

export function newExpoProtocolHandler(
  protocolService: ExpoProtocolService,
  deps: ExpoProtocolHandlerDeps = {},
): ExpoProtocolHandler {
  return new ExpoProtocolHandler(protocolService, deps);
}

// resolveAppId returns the app a manifest or asset request targets.
// The expo-app-id header wins when present. When it is absent the
// caller is a v1 client that cannot send it, so we fall back to the
// deploy's legacy app: see legacyFallbackAppId, which returns "" when
// there is none and leaves the request to be rejected.
export function resolveAppId(request: Request): string {
  const appId = headerValue(request, "expo-app-id");
  if (appId !== "") {
    return appId;
  }
  return legacyFallbackAppId();
}

// maxRequestedBranchLen bounds the branch a device may ask for. A name
// longer than one that could ever exist is not a branch, and this
// header is the only client-supplied value on the manifest path that
// reaches the query layer and the logs; its two siblings are both
// bounded before use.
export const maxRequestedBranchLen = 128;

// requestedBranch reads the surf header, dropping a value too long to
// name a branch. Dropped rather than rejected: an over-long header
// makes the request a plain poll, where refusing it would take an
// update away from a device whose only fault is a header nobody asked
// it to send.
export function requestedBranch(request: Request): string {
  const branchName = headerValue(request, "xprem-branch");
  if (byteLength(branchName) > maxRequestedBranchLen) {
    return "";
  }
  return branchName;
}

export const maxExpectSignatureLen = 1024;

// maxManifestHeaderLen bounds the client-supplied manifest identity
// headers (app id, channel, runtime version) at the same 128 bytes
// the branch header and the validation package's name cap use: a
// longer value cannot name anything that exists, and these values
// reach the query layer, cache keys, and logs.
export const maxManifestHeaderLen = 128;

// requestedSigningKey reads the expo-expect-signature dictionary. A
// value that is not a dictionary with a string keyid ("true", "1"),
// or is too long to be parsed, still asks for a signature: it gets
// the original key. Only an absent header asks for none. Fail-closed
// throughout: no parse outcome downgrades a signed manifest to an
// unsigned one.
export function requestedSigningKey(header: string[]): string {
  if (header.length === 0 || (header.length === 1 && header[0] === "")) {
    return "";
  }
  const value = header.join(", ");
  if (byteLength(value) > maxExpectSignatureLen) {
    return mainSigningKeyId;
  }
  const members = parseSfvDictionary(value);
  if (members === null) {
    return mainSigningKeyId;
  }
  const keyid = members.get("keyid");
  if (typeof keyid === "string" && keyid !== "") {
    return keyid;
  }
  return mainSigningKeyId;
}

// parseSfvDictionary parses an RFC 8941 dictionary into member values:
// strings stay strings, every other item (token, number, boolean,
// byte sequence, inner list, bare member) is a non-string marker.
// Returns null on any syntax error, matching the Go parser refusing
// the whole header. Duplicate keys keep the last value, as the Go
// dictionary does.
const sfvNonString = Symbol("sfvNonString");
type SfvValue = string | typeof sfvNonString;

export function parseSfvDictionary(
  value: string,
): Map<string, SfvValue> | null {
  const members = new Map<string, SfvValue>();
  let pos = 0;
  const skipOws = (): void => {
    while (value[pos] === " " || value[pos] === "\t") pos++;
  };
  skipOws();
  if (pos >= value.length) {
    return members;
  }
  for (;;) {
    const key = parseSfvKey(value, pos);
    if (key === null) return null;
    pos = key.end;
    let member: SfvValue = sfvNonString;
    if (value[pos] === "=") {
      pos++;
      const item = parseSfvItemOrInnerList(value, pos);
      if (item === null) return null;
      member = item.value;
      pos = item.end;
    } else {
      const params = parseSfvParameters(value, pos);
      if (params === null) return null;
      pos = params;
    }
    members.set(key.name, member);
    skipOws();
    if (pos >= value.length) {
      return members;
    }
    if (value[pos] !== ",") return null;
    pos++;
    skipOws();
    if (pos >= value.length) return null;
  }
}

function parseSfvKey(
  value: string,
  pos: number,
): { name: string; end: number } | null {
  const first = value[pos];
  if (first === undefined || !/[a-z*]/.test(first)) return null;
  let end = pos + 1;
  while (end < value.length && /[a-z0-9_*.\-]/.test(value[end])) end++;
  return { name: value.slice(pos, end), end };
}

function parseSfvParameters(value: string, pos: number): number | null {
  while (value[pos] === ";") {
    pos++;
    while (value[pos] === " ") pos++;
    const key = parseSfvKey(value, pos);
    if (key === null) return null;
    pos = key.end;
    if (value[pos] === "=") {
      pos++;
      const item = parseSfvBareItem(value, pos);
      if (item === null) return null;
      pos = item.end;
    }
  }
  return pos;
}

function parseSfvItemOrInnerList(
  value: string,
  pos: number,
): { value: SfvValue; end: number } | null {
  if (value[pos] === "(") {
    pos++;
    for (;;) {
      while (value[pos] === " ") pos++;
      if (value[pos] === ")") {
        pos++;
        break;
      }
      if (pos >= value.length) return null;
      const item = parseSfvBareItem(value, pos);
      if (item === null) return null;
      pos = item.end;
      const params = parseSfvParameters(value, pos);
      if (params === null) return null;
      pos = params;
      if (value[pos] !== " " && value[pos] !== ")") return null;
    }
    const params = parseSfvParameters(value, pos);
    if (params === null) return null;
    return { value: sfvNonString, end: params };
  }
  const item = parseSfvBareItem(value, pos);
  if (item === null) return null;
  const params = parseSfvParameters(value, item.end);
  if (params === null) return null;
  return { value: item.value, end: params };
}

// parseSfvBareItem parses one RFC 8941 bare item. Only strings keep
// their value; the caller only ever asks whether keyid is a string.
function parseSfvBareItem(
  value: string,
  pos: number,
): { value: SfvValue; end: number } | null {
  const ch = value[pos];
  if (ch === undefined) return null;
  if (ch === '"') {
    let end = pos + 1;
    let out = "";
    for (;;) {
      const c = value[end];
      if (c === undefined) return null;
      if (c === '"') {
        return { value: out, end: end + 1 };
      }
      if (c === "\\") {
        const next = value[end + 1];
        if (next !== '"' && next !== "\\") return null;
        out += next;
        end += 2;
        continue;
      }
      const code = c.codePointAt(0) as number;
      if (code < 0x20 || code > 0x7e) return null;
      out += c;
      end++;
    }
  }
  if (ch === "?") {
    if (value[pos + 1] !== "0" && value[pos + 1] !== "1") return null;
    return { value: sfvNonString, end: pos + 2 };
  }
  if (ch === ":") {
    const close = value.indexOf(":", pos + 1);
    if (close < 0) return null;
    const inner = value.slice(pos + 1, close);
    // httpsfv decodes with Go's base64.StdEncoding: the length is a
    // multiple of 4 and padding is at most two "=" at the very end.
    // A sequence Go cannot decode fails the whole dictionary.
    if (
      inner.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(inner) ||
      (inner.endsWith("==") && inner.length < 4) ||
      (inner.endsWith("=") && !inner.endsWith("==") && inner.length < 4)
    ) {
      return null;
    }
    return { value: sfvNonString, end: close + 1 };
  }
  if (ch === "@") {
    // httpsfv v1.1.2 dates are integer seconds (RFC 9651): a
    // fractional part makes parseDate refuse the dictionary.
    const num = parseSfvNumber(value, pos + 1);
    if (num === null) return null;
    if (value.slice(pos + 1, num).includes(".")) return null;
    return { value: sfvNonString, end: num };
  }
  if (ch === "%") {
    if (value[pos + 1] !== '"') return null;
    let end = pos + 2;
    const decoded: number[] = [];
    for (;;) {
      const c = value[end];
      if (c === undefined) return null;
      if (c === '"') {
        // httpsfv refuses a display string whose decoded bytes are
        // not valid UTF-8.
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(
            new Uint8Array(decoded),
          );
        } catch {
          return null;
        }
        return { value: sfvNonString, end: end + 1 };
      }
      if (c === "%") {
        // Percent hex is lowercase only in httpsfv's unhex.
        const hex = value.slice(end + 1, end + 3);
        if (!/^[0-9a-f]{2}$/.test(hex)) return null;
        decoded.push(parseInt(hex, 16));
        end += 3;
        continue;
      }
      // A raw backslash is refused: inside a display string it must
      // be percent-encoded (%5c), never an escape introducer.
      // httpsfv v1.1.2 accepts it raw, but the member is a
      // DisplayString either way, so keyid negotiation still falls
      // back to the original key exactly as Go does.
      if (c === "\\") return null;
      const code = c.codePointAt(0) as number;
      if (code < 0x20 || code > 0x7e) return null;
      decoded.push(code);
      end++;
    }
  }
  if (/[0-9-]/.test(ch)) {
    const num = parseSfvNumber(value, pos);
    if (num === null) return null;
    return { value: sfvNonString, end: num };
  }
  if (/[A-Za-z*]/.test(ch)) {
    let end = pos + 1;
    while (end < value.length && /[A-Za-z0-9!#$%&'*+\-.^_`|~:/]/.test(value[end])) {
      end++;
    }
    return { value: sfvNonString, end };
  }
  return null;
}

// parseSfvNumber validates an RFC 8941 integer or decimal and returns
// the end position: optional minus, 1-15 digits, and for a decimal a
// dot with 1-3 fractional digits inside the same budget.
function parseSfvNumber(value: string, pos: number): number | null {
  let end = pos;
  if (value[end] === "-") end++;
  const intStart = end;
  while (end < value.length && /[0-9]/.test(value[end])) end++;
  const intDigits = end - intStart;
  if (intDigits === 0) return null;
  if (value[end] === ".") {
    if (intDigits > 12) return null;
    end++;
    const fracStart = end;
    while (end < value.length && /[0-9]/.test(value[end])) end++;
    const fracDigits = end - fracStart;
    if (fracDigits === 0 || fracDigits > 3) return null;
    return end;
  }
  if (intDigits > 15) return null;
  return end;
}

// manifestParams reads a manifest poll into its parameters. Kept apart
// from the handler so the header-to-field mapping is reachable without
// an HTTP round trip: every field below is a wire contract, and a
// dropped one fails silently.
export function manifestParams(
  request: Request,
  scope: RequestScope,
  requestId: string,
): ManifestRequestParams {
  const appId = resolveAppId(request);
  if (appId === "" || byteLength(appId) > maxManifestHeaderLen) {
    throw new PortError("No app id provided");
  }

  const channelName = headerValue(request, "expo-channel-name");
  if (channelName === "" || byteLength(channelName) > maxManifestHeaderLen) {
    throw new PortError("No channel name provided");
  }

  let protocolVersion: bigint;
  try {
    protocolVersion = strconvParseInt(
      headerValue(request, "expo-protocol-version"),
      10,
      64,
    );
  } catch {
    throw new PortError("Invalid protocol version");
  }

  let rawPlatform = headerValue(request, "expo-platform");
  if (rawPlatform === "") {
    rawPlatform = queryValue(request, scope, "platform");
  }
  let platform: string;
  try {
    platform = parsePlatform(rawPlatform);
  } catch {
    throw new PortError("Invalid platform");
  }

  let runtimeVersion = headerValue(request, "expo-runtime-version");
  if (runtimeVersion === "") {
    runtimeVersion = queryValue(request, scope, "runtimeVersion");
  }
  if (runtimeVersion === "" || byteLength(runtimeVersion) > maxManifestHeaderLen) {
    throw new PortError("No runtime version provided");
  }

  const expectSignature = headerValue(request, "expo-expect-signature");
  return new ManifestRequestParams({
    requestId,
    appId,
    channelName,
    platform,
    runtimeVersion,
    protocolVersion,
    xpremBranch: requestedBranch(request),
    surfBlockTokens: headerValue(request, "xprem-surf-blocked"),
    clientId: headerValue(request, "EAS-Client-ID"),
    currentUpdateId: headerValue(request, "expo-current-update-id"),
    embeddedUpdateId: headerValue(request, "expo-embedded-update-id"),
    signingKeyId: requestedSigningKey(
      expectSignature === "" ? [] : [expectSignature],
    ),
    expoFatalError: headerValue(request, "expo-fatal-error"),
    recentFailedUpdateIds: headerValue(request, "Expo-Recent-Failed-Update-Ids"),
  });
}
