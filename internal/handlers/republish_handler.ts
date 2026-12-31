// Port of internal/handlers/republish_handler.go.
//
// TODO(port): the deployment service comes from services_seam.ts until
// internal/services is integrated, and republishGroupResponse has no
// generated marshaler yet (the generator cannot load the services
// package), so its JSON is assembled from gostd primitives in Go field
// order.

import { jsonQuote } from "../gostd/encoding_json.ts";
import { marshalUpdate } from "../types/types.marshal.ts";
import { Update, parsePlatform } from "../types/types.ts";
import { errorsAs, errorsIs } from "../types/errors.ts";
import { activeRolloutConflictMessage, renderCliAuthError, typedErrorStatusMessage } from "./errors.ts";
import {
  type Handler,
  httpError,
  jsonResponse,
  logPrintf,
  marshalSlice,
  newUuidString,
  queryValue,
  serviceContext,
} from "./http_seam.ts";
import {
  type DeploymentService,
  RepublishError,
  errActiveRolloutBlocksPublish,
  errPublishGroupNotFound,
  errUnauthorized,
} from "./services_seam.ts";
import { parsePublishGroupTarget } from "./upload_handler.ts";

export class RepublishHandler {
  deploymentService: DeploymentService;

  constructor(deploymentService: DeploymentService) {
    this.deploymentService = deploymentService;
  }

  // handleRepublish re-publishes previous updates, in one of two
  // modes: ?updateId=<id>&platform=ios|android republishes that single
  // update (historical behavior), ?publishGroup=<uuid> republishes
  // every member of that publish group on its own platform, the new
  // rows sharing a new server-minted group returned in the response.
  handleRepublish: Handler = async (request, scope) => {
    const preset = new Headers(scope.responseHeaders);
    const requestId = newUuidString(scope);
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const rawPlatform = queryValue(request, scope, "platform");
    let publishGroup: string | null;
    try {
      publishGroup = parsePublishGroupTarget(request, scope);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] %v", requestId, err);
      return httpError(
        err instanceof Error ? err.message : String(err),
        400,
        preset,
      );
    }
    if (
      publishGroup !== null &&
      (rawPlatform !== "" || queryValue(request, scope, "updateId") !== "")
    ) {
      logPrintf(
        scope,
        "[RequestID: %s] Both updateId/platform and publishGroup provided",
        requestId,
      );
      return httpError(
        "Provide either an updateId and platform or a publishGroup, not both",
        400,
        preset,
      );
    }
    let platform = "";
    if (publishGroup === null) {
      try {
        platform = parsePlatform(rawPlatform);
      } catch {
        logPrintf(scope, "[RequestID: %s] Invalid platform: %s", requestId, rawPlatform);
        return httpError("Invalid platform", 400, preset);
      }
    }
    if (branchName === "") {
      logPrintf(scope, "[RequestID: %s] No branch provided", requestId);
      return httpError("No branch provided", 400, preset);
    }
    const runtimeVersion = queryValue(request, scope, "runtimeVersion");
    if (runtimeVersion === "") {
      logPrintf(scope, "[RequestID: %s] No runtime version provided", requestId);
      return httpError("No runtime version provided", 400, preset);
    }
    const commitHash = queryValue(request, scope, "commitHash");
    const ctx = serviceContext(scope);

    if (publishGroup !== null) {
      let result;
      try {
        result = await this.deploymentService.republishPublishGroup(
          ctx,
          appId,
          branchName,
          runtimeVersion,
          publishGroup,
        );
      } catch (err) {
        if (errorsIs(err, errUnauthorized)) {
          return renderCliAuthError(scope, err);
        }
        if (errorsIs(err, errActiveRolloutBlocksPublish)) {
          logPrintf(
            scope,
            "[RequestID: %s] Group republish blocked by active rollout: %v",
            requestId,
            err,
          );
          return httpError(activeRolloutConflictMessage, 409, preset);
        }
        if (errorsIs(err, errPublishGroupNotFound)) {
          logPrintf(scope, "[RequestID: %s] Publish group %s not found", requestId, publishGroup);
          return httpError(
            err instanceof Error ? err.message : String(err),
            404,
            preset,
          );
        }
        const rErr = errorsAs(err, RepublishError);
        if (rErr !== null) {
          logPrintf(scope, "[RequestID: %s] Group republish error: %v", requestId, err);
          // The group path surfaces the wrapped error text, where the
          // single path below surfaces only the typed message; the
          // status is still validated before it reaches the wire.
          const { status, message } = typedErrorStatusMessage(
            rErr.status,
            err instanceof Error ? err.message : String(err),
            "An unexpected error occurred during republish",
          );
          return httpError(message, status, preset);
        }
        logPrintf(scope, "[RequestID: %s] Unexpected error during group republish: %v", requestId, err);
        return httpError("An unexpected error occurred during republish", 500, preset);
      }
      logPrintf(
        scope,
        "[RequestID: %s] Publish group %s republished as group %s (%d platforms)",
        requestId,
        publishGroup,
        result.publishGroup,
        result.updates?.length ?? 0,
      );
      // The new group of the created rows; its presence is also how
      // the CLI knows the server understood the group semantics.
      const body =
        `{"publishGroup":${jsonQuote(result.publishGroup)},"updates":` +
        `${marshalSlice(result.updates, marshalUpdate)}}\n`;
      return jsonResponse(200, body, preset, {
        "expo-publish-group": result.publishGroup,
      });
    }

    const updateId = queryValue(request, scope, "updateId");
    if (updateId === "") {
      logPrintf(scope, "[RequestID: %s] No updateId provided", requestId);
      return httpError("No updateId provided", 400, preset);
    }
    const previousUpdate = new Update({
      appId,
      branch: branchName,
      runtimeVersion,
      updateId,
    });
    let newUpdate;
    try {
      newUpdate = await this.deploymentService.republishUpdate(
        ctx,
        previousUpdate,
        platform,
        commitHash,
        null,
      );
    } catch (err) {
      if (errorsIs(err, errUnauthorized)) {
        return renderCliAuthError(scope, err);
      }
      if (errorsIs(err, errActiveRolloutBlocksPublish)) {
        logPrintf(scope, "[RequestID: %s] Republish blocked by active rollout: %v", requestId, err);
        return httpError(activeRolloutConflictMessage, 409, preset);
      }
      const rErr = errorsAs(err, RepublishError);
      if (rErr !== null) {
        logPrintf(scope, "[RequestID: %s] Republish error: %v", requestId, rErr);
        const { status, message } = typedErrorStatusMessage(
          rErr.status,
          rErr.messageText,
          "An unexpected error occurred during republish",
        );
        return httpError(message, status, preset);
      }
      logPrintf(scope, "[RequestID: %s] Unexpected error during republish: %v", requestId, err);
      return httpError("An unexpected error occurred during republish", 500, preset);
    }
    // A nil *Update from the service marshals as null in Go.
    return jsonResponse(
      200,
      (newUpdate === null ? "null" : marshalUpdate(newUpdate)) + "\n",
      preset,
    );
  };
}

export function newRepublishHandler(
  deploymentService: DeploymentService,
): RepublishHandler {
  return new RepublishHandler(deploymentService);
}

// republishGroupResponse is the group-mode success body.
export class republishGroupResponse {
  publishGroup = "";
  updates: Update[] | null = null;

  constructor(init?: Partial<republishGroupResponse>) {
    Object.assign(this, init);
  }
}
