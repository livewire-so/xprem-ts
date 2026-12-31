// An HTTP value can contain invalid UTF-8 in Go.
type GoString = string | Uint8Array;
type Platform = "ios" | "android";

export interface RequestContext {
  readonly signal: AbortSignal;
  readonly values?: ReadonlyMap<unknown, unknown>;
}

export interface BranchListRequest {
  // TODO(port): runtime HTTP adapter providing header multiplicity and raw query bytes (PORTING D-6 / §11)
  readonly headers: readonly (readonly [string, GoString])[];
  readonly rawQuery: Uint8Array;
  readonly context: RequestContext;
}

export interface ResponseWriter {
  header(): Headers;
  writeHeader(status: number): void;
  write(body: Uint8Array): void;
}

interface SurfableBranchList {
  branches: SurfableBranch[] | null;
  total: bigint;
}

interface SurfableBranch {
  name: string;
  lastUpdateAt: string;
}

interface ExpoProtocolError extends Error {
  readonly statusCode: number;
}

export interface ChannelService {
  // TODO(port): services.ChannelService.ListSurfableBranches (PORTING §1 / G-23)
  listSurfableBranches(
    ctx: RequestContext,
    appId: GoString,
    channelName: GoString,
    runtimeVersion: GoString,
    platform: Platform,
    all: boolean,
  ): Promise<SurfableBranchList>;
}

export interface BranchListDependencies {
  // TODO(port): request-ID UUID generator at the entry point (PORTING §8 / G-20)
  newUuid(): string;
  // TODO(port): handlers.resolveAppID and types.ParsePlatform (PORTING §11 / G-23)
  resolveAppId(r: BranchListRequest): GoString;
  parsePlatform(raw: GoString): Platform;
  // TODO(port): Go log.Printf formatting and runtime output (PORTING §14 / G-21)
  printf(format: string, ...args: (GoString | Error)[]): void;
  // TODO(port): handlers.RenderJSON (PORTING D-2 / §11)
  renderJson(w: ResponseWriter, status: number, payload: SurfableBranchList): void;
  // TODO(port): error traversal, protocol and validation classifiers, and repository sentinel (PORTING D-1)
  errorsAsExpoProtocolError(err: Error): ExpoProtocolError | null;
  isValidationError(err: Error): boolean;
  errorsIs(err: Error, target: Error): boolean;
  readonly errNotSupportedInStatelessMode: Error;
}

// BranchListHandler serves the branches a device may ask to be served instead
// of the one its channel maps to. Device-facing and unauthenticated like the
// rest of the client protocol: the app id, the channel and the runtime version
// are the only claims a device makes, and the channel's branch-surfing setting
// decides whether it is answered at all.
export class BranchListHandler {
  private readonly channelService: ChannelService;
  private readonly deps: BranchListDependencies;

  constructor(channelService: ChannelService, deps: BranchListDependencies) {
    this.channelService = channelService;
    this.deps = deps;
  }

  async handleBranchList(w: ResponseWriter, r: BranchListRequest): Promise<void> {
    const requestId = this.deps.newUuid();

    const appId = this.deps.resolveAppId(r);
    if (appId.length === 0) {
      this.deps.printf("[RequestID: %s] No app id provided", requestId);
      httpError(w, "No app id provided", 400);
      return;
    }

    const channelName = headerGet(r, "expo-channel-name");
    if (channelName.length === 0) {
      this.deps.printf("[RequestID: %s] No channel name provided", requestId);
      httpError(w, "No channel name provided", 400);
      return;
    }

    let runtimeVersion = headerGet(r, "expo-runtime-version");
    if (runtimeVersion.length === 0) {
      runtimeVersion = queryGet(r.rawQuery, "runtimeVersion");
    }
    // Bounded because the answer is cached under it, empty answers included: an
    // unauthenticated caller varying this header would otherwise mint one cache
    // entry per request, and the local cache has no size ceiling. A version
    // string longer than this cannot match anything that was ever published.
    if (runtimeVersion.length === 0 || bytes(runtimeVersion).length > maxRuntimeVersionLen) {
      this.deps.printf("[RequestID: %s] No runtime version provided", requestId);
      httpError(w, "No runtime version provided", 400);
      return;
    }

    // Same rule as the manifest route, which resolves per platform: a list built
    // without it would offer branches whose only update is for the other one, and
    // picking those would quietly land the device back on its channel's branch.
    let rawPlatform = headerGet(r, "expo-platform");
    if (rawPlatform.length === 0) {
      rawPlatform = queryGet(r.rawQuery, "platform");
    }
    let platform: Platform;
    try {
      platform = this.deps.parsePlatform(rawPlatform);
    } catch {
      this.deps.printf("[RequestID: %s] Invalid platform: %s", requestId, rawPlatform);
      httpError(w, 'Invalid platform. Expected "ios" or "android".', 400);
      return;
    }

    // Devices fetch the first page at every launch; "see all" is a deliberate tap
    // by one tester, so the wider answer is never on the launch path.
    const all = queryGet(r.rawQuery, "all") === "1";

    let branches: SurfableBranchList;
    try {
      branches = await this.channelService.listSurfableBranches(r.context, appId, channelName, runtimeVersion, platform, all);
    } catch (err) {
      if (!(err instanceof Error)) {
        throw new TypeError("ChannelService must reject with an Error", { cause: err });
      }
      const [status, message] = branchListErrorResponse(err, this.deps);
      this.deps.printf("[RequestID: %s] Branch list refused for channel %s: %v", requestId, channelName, err);
      if (status === 404) {
        w.header().set(surfingDisabledHeader, "off");
      }
      httpError(w, message, status);
      return;
    }

    // Same as the manifest response: the answer depends on headers a shared
    // cache does not key on, so it must never be stored.
    w.header().set("cache-control", "private, max-age=0");
    this.deps.renderJson(w, 200, branches);
  }
}

export function newBranchListHandler(channelService: ChannelService, deps: BranchListDependencies): BranchListHandler {
  return new BranchListHandler(channelService, deps);
}

const maxRuntimeVersionLen = 128;

// SurfingDisabledHeader marks a 404 that came from this endpoint deciding the
// channel may not surf, rather than from anything else on the way.
export const surfingDisabledHeader = "xprem-branch-surfing";

function branchListErrorResponse(err: Error, deps: BranchListDependencies): [number, string] {
  const svcErr = deps.errorsAsExpoProtocolError(err);
  if (svcErr !== null) {
    return [svcErr.statusCode, svcErr.message];
  }
  if (deps.isValidationError(err)) {
    return [400, err.message];
  }
  if (deps.errorsIs(err, deps.errNotSupportedInStatelessMode)) {
    return [404, "Branch surfing is not enabled for this channel"];
  }
  return [500, "Internal operational error"];
}

function httpError(w: ResponseWriter, message: string, status: number): void {
  const headers = w.header();
  headers.delete("Content-Length");
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  w.writeHeader(status);
  w.write(bytes(message + "\n"));
}

function headerGet(r: BranchListRequest, name: string): GoString {
  return r.headers.find(([key]) => key.toLowerCase() === name)?.[1] ?? "";
}

function bytes(value: GoString): Uint8Array {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

function queryGet(query: Uint8Array, name: string): GoString {
  // URL.Query discards ParseQuery's error and retains the valid pairs.
  for (let start = 0; start < query.length;) {
    const amp = query.indexOf(0x26, start);
    const end = amp < 0 ? query.length : amp;
    const pair = query.subarray(start, end);
    start = end + 1;
    if (pair.includes(0x3b)) {
      continue;
    }
    const equals = pair.indexOf(0x3d);
    const key = equals < 0 ? pair : pair.subarray(0, equals);
    if (queryUnescape(key) === name) {
      const value = equals < 0 ? "" : queryUnescape(pair.subarray(equals + 1));
      if (value !== null) {
        return value;
      }
    }
  }
  return "";
}

function queryUnescape(value: Uint8Array): GoString | null {
  const decoded = new Uint8Array(value.length);
  let length = 0;
  for (let i = 0; i < value.length; i++) {
    const byte = value[i];
    if (byte === 0x25) {
      const high = unhex(value[i + 1]);
      const low = unhex(value[i + 2]);
      if (high < 0 || low < 0) {
        return null;
      }
      decoded[length++] = high * 16 + low;
      i += 2;
    } else {
      decoded[length++] = byte === 0x2b ? 0x20 : byte;
    }
  }
  const result = decoded.subarray(0, length);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result);
  } catch {
    return result;
  }
}

function unhex(byte: number | undefined): number {
  if (byte === undefined) {
    return -1;
  }
  if (byte >= 0x30 && byte <= 0x39) {
    return byte - 0x30;
  }
  const lower = byte | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
}
