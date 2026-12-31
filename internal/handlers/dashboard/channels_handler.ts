// Port of internal/handlers/dashboard/channels_handler.go.
//
// TODO(port): the channel service comes from ../services_seam.ts until
// internal/services is integrated.

import { computeGetChannelsCacheKey } from "../../dashboard/dashboard.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errNotSupportedInStatelessMode,
} from "../../repository/errors.ts";
import { marshalChannelMapping } from "../../types/types.marshal.ts";
import { BranchSurfing } from "../../types/types.ts";
import { errorsAs, errorsIs } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { renderError, requireDashboardPrincipal } from "../errors.ts";
import {
  type Handler,
  cacheGet,
  cacheSet,
  decodeJsonBody,
  jsonResponse,
  marshalSlice,
  maxApiBodyBytes,
  noContentResponse,
  serviceContext,
} from "../http_seam.ts";
import type { ChannelService } from "../services_seam.ts";
import { createChannelResponse } from "./responses.ts";
import { marshalcreateChannelResponse } from "./responses.marshal.ts";

export class ChannelHandler {
  channelService: ChannelService;

  constructor(channelService: ChannelService) {
    this.channelService = channelService;
  }

  createChannelHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    let requestBody: { branchName: string | null; channelName: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { branchName: null as string | null, channelName: "" },
          "struct",
          "struct",
          [
            {
              name: "branchName",
              decode: (d, t) => {
                t.branchName = d.readPointer(t.branchName, () => "", (d, cur: string) =>
                  d.readString(cur));
              },
            },
            { name: "channelName", decode: (d, t) => { t.channelName = d.readString(t.channelName); } },
          ],
        ),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    if (requestBody.channelName === "") {
      return renderError(scope, 400, "Channel name is empty");
    }
    if (requestBody.branchName !== null && requestBody.branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    let channelId: bigint;
    try {
      channelId = await this.channelService.createChannel(
        serviceContext(scope),
        appId,
        requestBody.branchName,
        requestBody.channelName,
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
        "An internal error occurred while creating the channel.",
      );
    }
    return jsonResponse(
      200,
      marshalcreateChannelResponse(
        new createChannelResponse({ channelId: channelId.toString() }),
      ),
      scope.responseHeaders,
    );
  };

  deleteChannelHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const channelName = scope.vars["CHANNEL"] ?? "";
    if (channelName === "") {
      return renderError(scope, 400, "Channel name is empty");
    }
    try {
      await this.channelService.deleteChannel(
        serviceContext(scope),
        channelName,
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
      return renderError(
        scope,
        500,
        "An internal error occurred while deleting the channel.",
      );
    }
    return noContentResponse(scope.responseHeaders);
  };

  setBranchSurfingHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const channelName = scope.vars["CHANNEL"] ?? "";
    if (channelName === "") {
      return renderError(scope, 400, "Channel name is empty");
    }
    let requestBody: { enabled: boolean; pattern: string };
    try {
      requestBody = await decodeJsonBody(request, 4 << 10, (d) =>
        d.readStruct({ enabled: false as boolean, pattern: "" }, "struct", "struct", [
          { name: "enabled", decode: (d, t) => { t.enabled = d.readBool(t.enabled); } },
          { name: "pattern", decode: (d, t) => { t.pattern = d.readString(t.pattern); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    // Required, never defaulted: a PUT replaces the whole setting, so
    // filling a missing pattern in would silently widen a channel
    // that named a narrower one. Exposing every branch has to be
    // spelled "*".
    if (requestBody.pattern === "") {
      return renderError(
        scope,
        400,
        'Pattern is empty; use "*" to expose every branch',
      );
    }
    try {
      await this.channelService.setBranchSurfing(
        serviceContext(scope),
        appId,
        channelName,
        new BranchSurfing({
          enabled: requestBody.enabled,
          pattern: requestBody.pattern,
        }),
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
      if (errorsIs(err, errNotSupportedInStatelessMode)) {
        return renderError(
          scope,
          400,
          err instanceof Error ? err.message : String(err),
        );
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while updating branch surfing.",
      );
    }
    return noContentResponse(scope.responseHeaders);
  };

  getChannelsHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const cacheKey = computeGetChannelsCacheKey(appId);
    const cacheValue = await cacheGet(scope, cacheKey);
    if (cacheValue !== "") {
      return jsonResponse(200, cacheValue, scope.responseHeaders);
    }
    let channels;
    try {
      channels = await this.channelService.getChannels(
        serviceContext(scope),
        appId,
      );
    } catch {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching channels.",
      );
    }
    const marshaled = marshalSlice(channels, marshalChannelMapping);
    const response = jsonResponse(200, marshaled, scope.responseHeaders);
    await cacheSet(scope, cacheKey, marshaled, 3600);
    return response;
  };
}

export function newChannelHandler(
  channelService: ChannelService,
): ChannelHandler {
  return new ChannelHandler(channelService);
}
