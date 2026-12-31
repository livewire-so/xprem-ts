// Port of internal/handlers/branch_list_handler.go.
//
// TODO(port): the channel service and protocol error come from
// services_seam.ts until internal/services is integrated.

import { byteLength } from "../gostd/strings.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import { marshalSurfableBranchList } from "../types/types.marshal.ts";
import { parsePlatform } from "../types/types.ts";
import { errorsAs, errorsIs } from "../types/errors.ts";
import { isValidationError } from "../validation/validation.ts";
import { renderJson, typedErrorStatusMessage } from "./errors.ts";
import {
  type Handler,
  type RequestScope,
  headerValue,
  httpError,
  logPrintf,
  newUuidString,
  queryValue,
  serviceContext,
} from "./http_seam.ts";
import { resolveAppId } from "./manifest_handler.ts";
import {
  type ChannelService,
  ExpoProtocolError,
} from "./services_seam.ts";

// BranchListHandler serves the branches a device may ask to be served
// instead of the one its channel maps to. Device-facing and
// unauthenticated like the rest of the client protocol: the app id,
// the channel and the runtime version are the only claims a device
// makes, and the channel's branch-surfing setting decides whether it
// is answered at all.
export class BranchListHandler {
  channelService: ChannelService;

  constructor(channelService: ChannelService) {
    this.channelService = channelService;
  }

  handleBranchList: Handler = async (request, scope) => {
    const preset = new Headers(scope.responseHeaders);
    const requestId = newUuidString(scope);

    const appId = resolveAppId(request);
    if (appId === "") {
      logPrintf(scope, "[RequestID: %s] No app id provided", requestId);
      return httpError("No app id provided", 400, preset);
    }

    const channelName = headerValue(request, "expo-channel-name");
    if (channelName === "") {
      logPrintf(scope, "[RequestID: %s] No channel name provided", requestId);
      return httpError("No channel name provided", 400, preset);
    }

    let runtimeVersion = headerValue(request, "expo-runtime-version");
    if (runtimeVersion === "") {
      runtimeVersion = queryValue(request, scope, "runtimeVersion");
    }
    // Bounded because the answer is cached under it, empty answers
    // included: an unauthenticated caller varying this header would
    // otherwise mint one cache entry per request, and the local cache
    // has no size ceiling. A version string longer than this cannot
    // match anything that was ever published.
    if (runtimeVersion === "" || byteLength(runtimeVersion) > maxRuntimeVersionLen) {
      logPrintf(scope, "[RequestID: %s] No runtime version provided", requestId);
      return httpError("No runtime version provided", 400, preset);
    }

    // Same rule as the manifest route, which resolves per platform: a
    // list built without it would offer branches whose only update is
    // for the other one, and picking those would quietly land the
    // device back on its channel's branch.
    let rawPlatform = headerValue(request, "expo-platform");
    if (rawPlatform === "") {
      rawPlatform = queryValue(request, scope, "platform");
    }
    let platform: string;
    try {
      platform = parsePlatform(rawPlatform);
    } catch {
      logPrintf(scope, "[RequestID: %s] Invalid platform: %s", requestId, rawPlatform);
      return httpError(
        'Invalid platform. Expected "ios" or "android".',
        400,
        preset,
      );
    }

    // Devices fetch the first page at every launch; "see all" is a
    // deliberate tap by one tester, so the wider answer is never on
    // the launch path.
    const all = queryValue(request, scope, "all") === "1";

    let branches;
    try {
      branches = await this.channelService.listSurfableBranches(
        serviceContext(scope),
        appId,
        channelName,
        runtimeVersion,
        platform,
        all,
      );
    } catch (err) {
      const [status, message] = branchListErrorResponse(err);
      logPrintf(
        scope,
        "[RequestID: %s] Branch list refused for channel %s: %v",
        requestId,
        channelName,
        err,
      );
      if (status === 404) {
        preset.set(surfingDisabledHeader, "off");
      }
      return httpError(message, status, preset);
    }

    // Same as the manifest response: the answer depends on headers a
    // shared cache does not key on, so it must never be stored.
    const renderScope: RequestScope = {
      ...scope,
      responseHeaders: preset,
    };
    preset.set("cache-control", "private, max-age=0");
    return renderJson(renderScope, 200, () => marshalSurfableBranchList(branches));
  };
}

export function newBranchListHandler(
  channelService: ChannelService,
): BranchListHandler {
  return new BranchListHandler(channelService);
}

export const maxRuntimeVersionLen = 128;

// surfingDisabledHeader marks a 404 that came from this endpoint
// deciding the channel may not surf, rather than from anything else
// on the way.
export const surfingDisabledHeader = "xprem-branch-surfing";

export function branchListErrorResponse(err: unknown): [number, string] {
  const svcErr = errorsAs(err, ExpoProtocolError);
  if (svcErr !== null) {
    const { status, message } = typedErrorStatusMessage(
      svcErr.statusCode,
      svcErr.messageText,
      "Internal operational error",
    );
    return [status, message];
  }
  if (isValidationError(err)) {
    return [400, err instanceof Error ? err.message : String(err)];
  }
  if (errorsIs(err, errNotSupportedInStatelessMode)) {
    return [404, "Branch surfing is not enabled for this channel"];
  }
  return [500, "Internal operational error"];
}
