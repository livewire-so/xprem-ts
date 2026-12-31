// Port of internal/handlers/dashboard/branches_handler.go.
//
// TODO(port): the branch service comes from ../services_seam.ts until
// internal/services is integrated.

import {
  computeGetBranchesCacheKey,
  computeGetChannelsCacheKey,
  computeGetRuntimeVersionsCacheKey,
} from "../../dashboard/dashboard.ts";
import { invalidateChannelMapping } from "../../providers/expo/expo_cache.ts";
import {
  ErrBranchHasActiveChannels,
  ErrBranchInActiveRollout,
  ErrBranchProtected,
  ErrChannelHasActiveRollout,
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
} from "../../repository/errors.ts";
import {
  marshalBranchMapping,
  marshalRuntimeVersionWithStats,
} from "../../types/types.marshal.ts";
import { errorsAs } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { renderError, requireDashboardPrincipal, requireDashboardOrCliPrincipal } from "../errors.ts";
import {
  type Handler,
  cacheDelete,
  cacheGet,
  cacheSet,
  decodeJsonBody,
  jsonResponse,
  marshalSlice,
  maxApiBodyBytes,
  noContentResponse,
  serviceContext,
} from "../http_seam.ts";
import type { BranchService } from "../services_seam.ts";
import { createBranchResponse } from "./responses.ts";
import { marshalcreateBranchResponse } from "./responses.marshal.ts";

export class BranchHandler {
  branchService: BranchService;

  constructor(branchService: BranchService) {
    this.branchService = branchService;
  }

  createBranchHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    let requestBody: { branchName: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ branchName: "" }, "struct", "struct", [
          { name: "branchName", decode: (d, t) => { t.branchName = d.readString(t.branchName); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    if (requestBody.branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    let branchId: bigint;
    try {
      branchId = await this.branchService.createBranch(
        serviceContext(scope),
        appId,
        requestBody.branchName,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      const alreadyExistsErr = errorsAs(err, ErrResourceAlreadyExists);
      if (alreadyExistsErr !== null) {
        return renderError(scope, 409, alreadyExistsErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while creating the branch.",
      );
    }
    return jsonResponse(
      200,
      marshalcreateBranchResponse(
        new createBranchResponse({ branchId: branchId.toString() }),
      ),
      scope.responseHeaders,
    );
  };

  deleteBranchHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    if (branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    try {
      await this.branchService.deleteBranch(
        serviceContext(scope),
        branchName,
        appId,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      const notFoundErr = errorsAs(err, ErrResourceNotFound);
      if (notFoundErr !== null) {
        return renderError(scope, 404, notFoundErr.message);
      }
      const branchErr = errorsAs(err, ErrBranchHasActiveChannels);
      if (branchErr !== null) {
        return renderError(scope, 409, branchErr.message);
      }
      const protectedErr = errorsAs(err, ErrBranchProtected);
      if (protectedErr !== null) {
        return renderError(scope, 409, protectedErr.message);
      }
      const rolloutErr = errorsAs(err, ErrBranchInActiveRollout);
      if (rolloutErr !== null) {
        return renderError(scope, 409, rolloutErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while deleting the branch.",
      );
    }
    return noContentResponse(scope.responseHeaders);
  };

  getBranchesHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const cacheKey = computeGetBranchesCacheKey(appId);
    const cacheValue = await cacheGet(scope, cacheKey);
    if (cacheValue !== "") {
      return jsonResponse(200, cacheValue, scope.responseHeaders);
    }
    let branches;
    try {
      branches = await this.branchService.getBranches(
        serviceContext(scope),
        appId,
      );
    } catch {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching branches.",
      );
    }
    const marshaled = marshalSlice(branches, marshalBranchMapping);
    const response = jsonResponse(200, marshaled, scope.responseHeaders);
    await cacheSet(scope, cacheKey, marshaled, 3600);
    return response;
  };

  getRuntimeVersionsHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardOrCliPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    if (branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    const cacheKey = computeGetRuntimeVersionsCacheKey(appId, branchName);
    const cacheValue = await cacheGet(scope, cacheKey);
    if (cacheValue !== "") {
      return jsonResponse(200, cacheValue, scope.responseHeaders);
    }
    let runtimeVersions;
    try {
      runtimeVersions =
        await this.branchService.getRuntimeVersionsWithUpdateStats(
          serviceContext(scope),
          appId,
          branchName,
        );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching runtime versions.",
      );
    }
    const marshaled = marshalSlice(
      runtimeVersions,
      marshalRuntimeVersionWithStats,
    );
    const response = jsonResponse(200, marshaled, scope.responseHeaders);
    await cacheSet(scope, cacheKey, marshaled, 3600);
    return response;
  };

  updateChannelBranchMappingHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchId = scope.vars["BRANCH_ID"] ?? "";
    // Both identifiers are needed and they are not interchangeable: the
    // remap itself is keyed by the channel's *id* (numeric on the
    // control plane, the provider's channel id on the bucket backend),
    // while the Expo channel mapping cache is keyed by the channel's
    // *name*.
    let requestBody: { releaseChannelId: string; releaseChannelName: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { releaseChannelId: "", releaseChannelName: "" },
          "struct",
          "struct",
          [
            { name: "releaseChannelId", decode: (d, t) => { t.releaseChannelId = d.readString(t.releaseChannelId); } },
            { name: "releaseChannelName", decode: (d, t) => { t.releaseChannelName = d.readString(t.releaseChannelName); } },
          ],
        ),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    const releaseChannelId = requestBody.releaseChannelId;
    if (releaseChannelId === "") {
      return renderError(scope, 400, "Release channel id is empty");
    }
    const releaseChannelName = requestBody.releaseChannelName;
    if (releaseChannelName === "") {
      return renderError(scope, 400, "Release channel name is empty");
    }
    if (branchId === "") {
      return renderError(scope, 400, "Branch ID is empty");
    }
    try {
      await this.branchService.updateChannelBranchMapping(
        serviceContext(scope),
        appId,
        releaseChannelId,
        releaseChannelName,
        branchId,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      const notFoundErr = errorsAs(err, ErrResourceNotFound);
      if (notFoundErr !== null) {
        return renderError(scope, 404, notFoundErr.message);
      }
      const rolloutErr = errorsAs(err, ErrChannelHasActiveRollout);
      if (rolloutErr !== null) {
        return renderError(scope, 409, rolloutErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while updating the channel-branch mapping.",
      );
    }
    const response = noContentResponse(scope.responseHeaders);
    await cacheDelete(scope, computeGetChannelsCacheKey(appId));
    await cacheDelete(scope, computeGetBranchesCacheKey(appId));
    // Remapping the channel is exactly what makes the provider's
    // entry stale.
    try {
      await invalidateChannelMapping(appId, releaseChannelName);
    } catch {
      // Best-effort, as in Go.
    }
    return response;
  };
}

export function newBranchHandler(
  branchService: BranchService,
): BranchHandler {
  return new BranchHandler(branchService);
}
