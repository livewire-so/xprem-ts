// Port of internal/handlers/dashboard/rollouts_handler.go.
//
// TODO(port): the rollout/update services and their errors come from
// ../services_seam.ts until internal/services is integrated. The
// forgetLastUpdate/preWarmManifestCache free functions are injected
// deps with an explicit unwired policy: forgetLastUpdate is required
// for per-update rollout mutations (the lastUpdate envelope embeds
// the percentage and control update, so mutating without forgetting
// would keep serving the old rollout until TTL) and those handlers
// refuse with 500 before mutating when it is missing;
// preWarmManifestCache is optional warming only, so its absence just
// leaves the next poll to fill the cache. Channel rollouts do not
// use either dep (their mapping cache expires on TTL, as in Go).

import {
  computeGetBranchesCacheKey,
  computeGetChannelsCacheKey,
  computeGetRuntimeVersionsCacheKey,
  computeGetUpdateDetailsCacheKey,
} from "../../dashboard/dashboard.ts";
import { errJsonEOF } from "../../gostd/encoding_json.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
} from "../../repository/errors.ts";
import { marshalChannelRollout } from "../../types/types.marshal.ts";
import {
  type Platform,
  type RolloutUpdate,
  platformAndroid,
  platformIos,
} from "../../types/types.ts";
import { errorsAs, errorsIs } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { renderError, requireDashboardPrincipal, typedErrorStatusMessage } from "../errors.ts";
import {
  type Handler,
  type RequestScope,
  cacheDelete,
  decodeJsonBody,
  jsonResponse,
  logPrintf,
  maxApiBodyBytes,
  noContentResponse,
  serviceContext,
  supervised,
} from "../http_seam.ts";
import {
  type RolloutService,
  RolloutRequestError,
  type UpdateService,
  errRolloutsRequireControlPlane,
} from "../services_seam.ts";
import { updateRolloutResponse } from "./responses.ts";
import { marshalupdateRolloutResponse } from "./responses.marshal.ts";

export interface RolloutHandlerDeps {
  forgetLastUpdate?: (
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ) => Promise<void>;
  preWarmManifestCache?: (
    updateService: UpdateService,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ) => Promise<void>;
}

export class RolloutHandler {
  rolloutService: RolloutService;
  updateService: UpdateService;
  deps: RolloutHandlerDeps;

  constructor(
    rolloutService: RolloutService,
    updateService: UpdateService,
    deps: RolloutHandlerDeps = {},
  ) {
    this.rolloutService = rolloutService;
    this.updateService = updateService;
    this.deps = deps;
  }

  // invalidateUpdateRolloutCaches drops everything a per-update
  // rollout mutation can have staled: the lastUpdate envelopes (which
  // embed the rollout percentage and control), dashboard summaries,
  // and the details of the affected rows. It then pre-warms both
  // platform manifests so the next client hits warm caches.
  async invalidateUpdateRolloutCaches(
    scope: RequestScope,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    affectedRollouts: RolloutUpdate[] | null,
  ): Promise<void> {
    if (this.deps.forgetLastUpdate !== undefined) {
      // A forget failure must not fail a mutation that already
      // succeeded, nor skip the remaining invalidation: absorb and
      // log each platform, as the envelope still expires on TTL.
      for (const platform of [platformIos, platformAndroid]) {
        try {
          await this.deps.forgetLastUpdate(
            appId,
            branchName,
            runtimeVersion,
            platform,
          );
        } catch (err) {
          logPrintf(
            scope,
            "forgetLastUpdate failed for %s/%s/%s/%s: %v",
            appId,
            branchName,
            runtimeVersion,
            platform,
            err,
          );
        }
      }
    }
    const cacheKeys = [
      computeGetRuntimeVersionsCacheKey(appId, branchName),
      computeGetBranchesCacheKey(appId),
      computeGetChannelsCacheKey(appId),
    ];
    for (const affectedRollout of affectedRollouts ?? []) {
      cacheKeys.push(
        computeGetUpdateDetailsCacheKey(
          appId,
          branchName,
          runtimeVersion,
          affectedRollout.updateId,
        ),
      );
      if (affectedRollout.controlUpdateId !== null) {
        cacheKeys.push(
          computeGetUpdateDetailsCacheKey(
            appId,
            branchName,
            runtimeVersion,
            affectedRollout.controlUpdateId,
          ),
        );
      }
    }
    for (const cacheKey of cacheKeys) {
      await cacheDelete(scope, cacheKey);
    }
    if (this.deps.preWarmManifestCache !== undefined) {
      const preWarm = this.deps.preWarmManifestCache;
      supervised(scope, () =>
        preWarm(this.updateService, appId, branchName, runtimeVersion, platformIos),
      );
      supervised(scope, () =>
        preWarm(this.updateService, appId, branchName, runtimeVersion, platformAndroid),
      );
    }
  }

  startChannelRolloutHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const channelName = scope.vars["CHANNEL"] ?? "";
    let requestBody: { branchName: string; percentage: bigint };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ branchName: "", percentage: 0n }, "struct", "struct", [
          { name: "branchName", decode: (d, t) => { t.branchName = d.readString(t.branchName); } },
          { name: "percentage", decode: (d, t) => { t.percentage = d.readInt64(t.percentage, "int"); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    if (requestBody.branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    let channelRollout;
    try {
      channelRollout = await this.rolloutService.startChannelRollout(
        serviceContext(scope),
        appId,
        channelName,
        requestBody.branchName,
        requestBody.percentage,
      );
    } catch (err) {
      return renderRolloutError(
        scope,
        err,
        "An internal error occurred while starting the rollout.",
      );
    }
    const response = jsonResponse(
      201,
      channelRollout === null ? "null" : marshalChannelRollout(channelRollout),
      scope.responseHeaders,
    );
    await invalidateChannelRolloutCaches(scope, appId);
    return response;
  };

  updateChannelRolloutHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const channelName = scope.vars["CHANNEL"] ?? "";
    let requestBody: { percentage: bigint };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ percentage: 0n }, "struct", "struct", [
          { name: "percentage", decode: (d, t) => { t.percentage = d.readInt64(t.percentage, "int"); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    let channelRollout;
    try {
      channelRollout =
        await this.rolloutService.updateChannelRolloutPercentage(
          serviceContext(scope),
          appId,
          channelName,
          requestBody.percentage,
        );
    } catch (err) {
      return renderRolloutError(
        scope,
        err,
        "An internal error occurred while updating the rollout.",
      );
    }
    const response = jsonResponse(
      200,
      channelRollout === null ? "null" : marshalChannelRollout(channelRollout),
      scope.responseHeaders,
    );
    await invalidateChannelRolloutCaches(scope, appId);
    return response;
  };

  endChannelRolloutHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const channelName = scope.vars["CHANNEL"] ?? "";
    let requestBody: { outcome: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ outcome: "" }, "struct", "struct", [
          { name: "outcome", decode: (d, t) => { t.outcome = d.readString(t.outcome); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    try {
      await this.rolloutService.endChannelRollout(
        serviceContext(scope),
        appId,
        channelName,
        requestBody.outcome,
      );
    } catch (err) {
      return renderRolloutError(
        scope,
        err,
        "An internal error occurred while ending the rollout.",
      );
    }
    const response = noContentResponse(scope.responseHeaders);
    await invalidateChannelRolloutCaches(scope, appId);
    return response;
  };

  getUpdateRolloutHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    let activeRollouts: RolloutUpdate[] | null;
    try {
      activeRollouts = await this.rolloutService.getUpdateRollout(
        serviceContext(scope),
        appId,
        branchName,
        runtimeVersion,
      );
    } catch (err) {
      return renderRolloutError(
        scope,
        err,
        "An internal error occurred while fetching the rollout.",
      );
    }
    if (activeRollouts === null) {
      activeRollouts = [];
    }
    return jsonResponse(
      200,
      marshalupdateRolloutResponse(
        new updateRolloutResponse({
          active: activeRollouts.length > 0,
          updates: activeRollouts,
        }),
      ),
      scope.responseHeaders,
    );
  };

  setUpdateRolloutPercentageHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    if (this.deps.forgetLastUpdate === undefined) {
      return renderError(
        scope,
        500,
        "Rollout cache invalidation is not wired.",
      );
    }
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    let requestBody: { percentage: bigint; expectedUpdateId: string | null };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { percentage: 0n, expectedUpdateId: null as string | null },
          "struct",
          "struct",
          [
            { name: "percentage", decode: (d, t) => { t.percentage = d.readInt64(t.percentage, "int"); } },
            {
              name: "expectedUpdateId",
              decode: (d, t) => {
                t.expectedUpdateId = d.readPointer(t.expectedUpdateId, () => "", (d, cur) =>
                  d.readString(cur));
              },
            },
          ],
        ),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    let affectedRollouts: RolloutUpdate[] | null;
    try {
      affectedRollouts =
        await this.rolloutService.setUpdateRolloutPercentage(
          serviceContext(scope),
          appId,
          branchName,
          runtimeVersion,
          requestBody.percentage,
          requestBody.expectedUpdateId,
        );
    } catch (err) {
      return renderRolloutError(
        scope,
        err,
        "An internal error occurred while updating the rollout.",
      );
    }
    const response = noContentResponse(scope.responseHeaders);
    await this.invalidateUpdateRolloutCaches(
      scope,
      appId,
      branchName,
      runtimeVersion,
      affectedRollouts,
    );
    return response;
  };

  revertUpdateRolloutHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    if (this.deps.forgetLastUpdate === undefined) {
      return renderError(
        scope,
        500,
        "Rollout cache invalidation is not wired.",
      );
    }
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    let requestBody = { expectedUpdateId: null as string | null };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { expectedUpdateId: null as string | null },
          "struct",
          "struct",
          [
            {
              name: "expectedUpdateId",
              decode: (d, t) => {
                t.expectedUpdateId = d.readPointer(t.expectedUpdateId, () => "", (d, cur) =>
                  d.readString(cur));
              },
            },
          ],
        ),
      );
    } catch (err) {
      // The body is entirely optional here (expectedUpdateId is a
      // stale-tab guard), so an empty body must not 400.
      if (!errorsIs(err, errJsonEOF)) {
        return renderError(scope, 400, "invalid request body");
      }
    }
    let affectedRollouts: RolloutUpdate[] | null;
    try {
      affectedRollouts = await this.rolloutService.revertUpdateRollout(
        serviceContext(scope),
        appId,
        branchName,
        runtimeVersion,
        requestBody.expectedUpdateId,
      );
    } catch (err) {
      return renderRolloutError(
        scope,
        err,
        "An internal error occurred while reverting the rollout.",
      );
    }
    const response = noContentResponse(scope.responseHeaders);
    await this.invalidateUpdateRolloutCaches(
      scope,
      appId,
      branchName,
      runtimeVersion,
      affectedRollouts,
    );
    return response;
  };
}

export function newRolloutHandler(
  rolloutService: RolloutService,
  updateService: UpdateService,
  deps: RolloutHandlerDeps = {},
): RolloutHandler {
  return new RolloutHandler(rolloutService, updateService, deps);
}

// renderRolloutError maps the rollout service errors onto the RFC
// 7807 responses the dashboard expects; anything unrecognized falls
// back to a 500 with fallbackDetail.
export function renderRolloutError(
  scope: RequestScope,
  err: unknown,
  fallbackDetail: string,
): Response {
  if (errorsIs(err, errRolloutsRequireControlPlane)) {
    return renderError(
      scope,
      400,
      "Progressive rollouts require the database control plane.",
    );
  }
  const valErr = errorsAs(err, ValidationError);
  if (valErr !== null) {
    return renderError(scope, 400, valErr.message);
  }
  const reqErr = errorsAs(err, RolloutRequestError);
  if (reqErr !== null) {
    const { status, message } = typedErrorStatusMessage(
      reqErr.status,
      reqErr.messageText,
      fallbackDetail,
    );
    return renderError(scope, status, message);
  }
  const notFoundErr = errorsAs(err, ErrResourceNotFound);
  if (notFoundErr !== null) {
    return renderError(scope, 404, notFoundErr.message);
  }
  if (errorsAs(err, ErrResourceAlreadyExists) !== null) {
    return renderError(
      scope,
      409,
      "A rollout is already active on this channel. Promote or revert it before starting a new one.",
    );
  }
  return renderError(scope, 500, fallbackDetail);
}

// invalidateChannelRolloutCaches drops the dashboard listings that
// embed channel rollout state. The delivery path's own mapping cache
// is not touched: rollout changes reach devices within its TTL.
export async function invalidateChannelRolloutCaches(
  scope: RequestScope,
  appId: string,
): Promise<void> {
  await cacheDelete(scope, computeGetChannelsCacheKey(appId));
  await cacheDelete(scope, computeGetBranchesCacheKey(appId));
}
