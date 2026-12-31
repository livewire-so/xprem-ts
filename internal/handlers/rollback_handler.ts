// Port of internal/handlers/rollback_handler.go.
//
// TODO(port): the deployment service comes from services_seam.ts until
// internal/services is integrated.

import { marshalUpdate } from "../types/types.marshal.ts";
import { parsePlatform } from "../types/types.ts";
import { errorsIs } from "../types/errors.ts";
import { activeRolloutConflictMessage, renderCliAuthError } from "./errors.ts";
import {
  type Handler,
  httpError,
  jsonResponse,
  logPrintf,
  newUuidString,
  queryValue,
  serviceContext,
} from "./http_seam.ts";
import {
  type DeploymentService,
  errActiveRolloutBlocksPublish,
  errUnauthorized,
} from "./services_seam.ts";

export class RollbackHandler {
  deploymentService: DeploymentService;

  constructor(deploymentService: DeploymentService) {
    this.deploymentService = deploymentService;
  }

  handleRollback: Handler = async (request, scope) => {
    const preset = new Headers(scope.responseHeaders);
    const requestId = newUuidString(scope);
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    let platform: string;
    try {
      platform = parsePlatform(queryValue(request, scope, "platform"));
    } catch {
      logPrintf(
        scope,
        "[RequestID: %s] Invalid platform: %s",
        requestId,
        queryValue(request, scope, "platform"),
      );
      return httpError("Invalid platform", 400, preset);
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
    // No message: the CLI rollback command has no field for one.
    let rollback;
    try {
      rollback = await this.deploymentService.createRollback(
        serviceContext(scope),
        appId,
        platform,
        commitHash,
        runtimeVersion,
        branchName,
        "",
      );
    } catch (err) {
      if (errorsIs(err, errUnauthorized)) {
        return renderCliAuthError(scope, err);
      }
      if (errorsIs(err, errActiveRolloutBlocksPublish)) {
        logPrintf(
          scope,
          "[RequestID: %s] Rollback blocked by active rollout: %v",
          requestId,
          err,
        );
        return httpError(activeRolloutConflictMessage, 409, preset);
      }
      logPrintf(scope, "[RequestID: %s] Error creating rollback: %v", requestId, err);
      return httpError("Error creating rollback", 500, preset);
    }
    logPrintf(
      scope,
      "[RequestID: %s] Rollback created: %s",
      requestId,
      rollback?.updateId ?? "",
    );
    // A nil *Update from the service marshals as null in Go.
    return jsonResponse(
      200,
      (rollback === null ? "null" : marshalUpdate(rollback)) + "\n",
      preset,
    );
  };
}

export function newRollbackHandler(
  deploymentService: DeploymentService,
): RollbackHandler {
  return new RollbackHandler(deploymentService);
}
