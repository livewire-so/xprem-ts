// Port of internal/handlers/dashboard/bundle_patches_handler.go.
//
// TODO(port): the bsdiff service and its sentinels come from
// ../services_seam.ts until internal/services is integrated, and
// recomputePatchesResponse has no generated marshaler yet.

import { jsonEncodeInt64 } from "../../gostd/encoding_json.ts";
import { marshalBundlePatch } from "../../types/types.marshal.ts";
import { errorsAs, errorsIs } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { renderError, renderJson, requireDashboardPrincipal } from "../errors.ts";
import {
  type Handler,
  type RequestScope,
  logPrintf,
  marshalSlice,
  serviceContext,
} from "../http_seam.ts";
import {
  type BsDiffService,
  errBundleDiffingUnavailable,
  errUpdateHasNoBundle,
} from "../services_seam.ts";

export class BundlePatchHandler {
  bsdiff: BsDiffService;

  constructor(bsdiff: BsDiffService) {
    this.bsdiff = bsdiff;
  }

  getUpdatePatchesHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let patches;
    try {
      patches = await this.bsdiff.listPatches(
        serviceContext(scope),
        scope.vars["APP_ID"] ?? "",
        scope.vars["BRANCH"] ?? "",
        scope.vars["UPDATE_ID"] ?? "",
      );
    } catch (err) {
      return renderBundlePatchError(
        scope,
        err,
        "An internal error occurred while listing the bundle patches.",
      );
    }
    return renderJson(scope, 200, () => marshalSlice(patches, marshalBundlePatch));
  };

  recomputeUpdatePatchesHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let scheduled: number;
    try {
      scheduled = await this.bsdiff.recomputePatches(
        serviceContext(scope),
        scope.vars["APP_ID"] ?? "",
        scope.vars["BRANCH"] ?? "",
        scope.vars["RUNTIME_VERSION"] ?? "",
        scope.vars["UPDATE_ID"] ?? "",
      );
    } catch (err) {
      return renderBundlePatchError(
        scope,
        err,
        "An internal error occurred while scheduling the bundle patches.",
      );
    }
    return renderJson(
      scope,
      200,
      () => `{"scheduled":${jsonEncodeInt64(BigInt(scheduled), "int")}}`,
    );
  };
}

export function newBundlePatchHandler(
  bsdiff: BsDiffService,
): BundlePatchHandler {
  return new BundlePatchHandler(bsdiff);
}

export class recomputePatchesResponse {
  scheduled = 0;

  constructor(init?: Partial<recomputePatchesResponse>) {
    Object.assign(this, init);
  }
}

export function renderBundlePatchError(
  scope: RequestScope,
  err: unknown,
  fallbackDetail: string,
): Response {
  if (errorsIs(err, errBundleDiffingUnavailable)) {
    return renderError(
      scope,
      400,
      "Bundle diffing is disabled on this server or needs the database control plane.",
    );
  }
  if (errorsIs(err, errUpdateHasNoBundle)) {
    return renderError(
      scope,
      400,
      "A rollback has no bundle, so it has no patches.",
    );
  }
  const valErr = errorsAs(err, ValidationError);
  if (valErr !== null) {
    return renderError(scope, 400, valErr.message);
  }
  logPrintf(scope, "[bsdiff] %s: %v", fallbackDetail, err);
  return renderError(scope, 500, fallbackDetail);
}
