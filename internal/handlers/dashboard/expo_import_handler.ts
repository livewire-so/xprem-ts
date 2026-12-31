// Port of internal/handlers/dashboard/expo_import_handler.go.
//
// Plan/Result/HistoryJobStatus JSON comes from the expoimport home
// package's marshalers; AccountApps uses the generated pair
// (internal/providers/expo/import.marshal.ts).

import { KeysConfig } from "../../../config/apps.ts";
import { keysConfigJsonFields } from "../../../config/apps.marshal.ts";
import { computeGetAppsCacheKey } from "../../dashboard/dashboard.ts";
import { jsonQuote } from "../../gostd/encoding_json.ts";
import { getExpoAuth } from "../../helpers/auth.ts";
import { APIError, type AccountApps } from "../../providers/expo/import.ts";
import { marshalAccountApps } from "../../providers/expo/import.marshal.ts";
import {
  ErrResourceAlreadyExists,
  errNotSupportedInStatelessMode,
} from "../../repository/errors.ts";
import { errorsAs, errorsIs } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { renderError, requireDashboardPrincipal, typedErrorStatusMessage } from "../errors.ts";
import {
  type Handler,
  type RequestScope,
  cacheDelete,
  decodeJsonBody,
  jsonResponse,
  marshalSlice,
  maxApiBodyBytes,
  noContentResponse,
  queryValue,
  serviceContext,
} from "../../middleware/http.ts";
import {
  type HistoryJobStatus,
  cancelHistoryJob,
  errHistoryImportAlreadyRunning,
  errHistoryJobNotFound,
  getAppHistoryJob,
  getHistoryJobStatus,
  marshalHistoryJobStatus,
} from "../../expoimport/history.ts";
import type { ServiceContext } from "../../services/request_context.ts";
import {
  type Service as ExpoImportService,
  type Plan,
  type Result,
  marshalPlan,
  marshalResult,
} from "../../expoimport/service.ts";

export interface ExpoImportHandlerDeps {
  getHistoryJobStatus?: (
    service: ExpoImportService,
    ctx: ServiceContext,
    jobId: string,
  ) => Promise<{ status: HistoryJobStatus | null; found: boolean }>;
  getAppHistoryJob?: (
    service: ExpoImportService,
    ctx: ServiceContext,
    appId: string,
  ) => Promise<{
    jobId: string;
    status: HistoryJobStatus | null;
    found: boolean;
  }>;
  cancelHistoryJob?: (
    service: ExpoImportService,
    ctx: ServiceContext,
    jobId: string,
  ) => Promise<void>;
}

export class ExpoImportHandler {
  importService: ExpoImportService;
  deps: Required<ExpoImportHandlerDeps>;

  constructor(
    importService: ExpoImportService,
    deps: ExpoImportHandlerDeps = {},
  ) {
    this.importService = importService;
    // The history operations are expoimport free functions in Go;
    // deps exist so tests can substitute them, never to leave the
    // job endpoints unwired.
    this.deps = { getHistoryJobStatus, getAppHistoryJob, cancelHistoryJob, ...deps };
  }

  listExpoAppsHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let accounts: AccountApps[] | null;
    try {
      accounts = await this.importService.listImportableApps(
        serviceContext(scope),
        getExpoAuth(request),
      );
    } catch (err) {
      return renderExpoImportError(scope, err);
    }
    return jsonResponse(
      200,
      marshalSlice(accounts, marshalAccountApps),
      scope.responseHeaders,
    );
  };

  previewExpoImportHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let plan: Plan | null;
    try {
      plan = await this.importService.previewImport(
        serviceContext(scope),
        getExpoAuth(request),
        queryValue(request, scope, "expoAppId"),
      );
    } catch (err) {
      return renderExpoImportError(scope, err);
    }
    return jsonResponse(
      200,
      plan === null ? "null" : marshalPlan(plan),
      scope.responseHeaders,
    );
  };

  importExpoAppHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let requestBody: {
      expoAppId: string;
      keysConfig: KeysConfig;
      historyLimit: bigint;
    };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { expoAppId: "", keysConfig: new KeysConfig(), historyLimit: 0n },
          "struct",
          "struct",
          [
            { name: "expoAppId", decode: (d, t) => { t.expoAppId = d.readString(t.expoAppId); } },
            {
              name: "keysConfig",
              decode: (d, t) => {
                t.keysConfig = d.readStruct(t.keysConfig, "KeysConfig", "config.KeysConfig", keysConfigJsonFields);
              },
            },
            // Newest EAS update groups to also copy in a background
            // job; 0 for none.
            { name: "historyLimit", decode: (d, t) => { t.historyLimit = d.readInt64(t.historyLimit, "int"); } },
          ],
        ),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    let result: Result | null;
    try {
      result = await this.importService.importApp(
        serviceContext(scope),
        getExpoAuth(request),
        requestBody.expoAppId,
        requestBody.keysConfig,
        Number(requestBody.historyLimit),
      );
    } catch (err) {
      return renderExpoImportError(scope, err);
    }
    const response = jsonResponse(
      201,
      result === null ? "null" : marshalResult(result),
      scope.responseHeaders,
    );
    await cacheDelete(scope, computeGetAppsCacheKey());
    return response;
  };

  getExpoImportJobHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const jobId = scope.vars["JOB_ID"] ?? "";
    const { status, found } = await this.deps.getHistoryJobStatus(
      this.importService,
      serviceContext(scope),
      jobId,
    );
    if (!found || status === null) {
      return renderError(scope, 404, "Unknown or expired import job.");
    }
    return jsonResponse(
      200,
      marshalHistoryJobStatus(status),
      scope.responseHeaders,
    );
  };

  // A null jobId means none; 200 rather than 404 keeps the routine
  // dashboard poll out of the browser's error console.
  getExpoImportAppJobHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    let jobId: string | null = null;
    let status: HistoryJobStatus | null = null;
    {
      const found = await this.deps.getAppHistoryJob(
        this.importService,
        serviceContext(scope),
        appId,
      );
      if (found.found) {
        jobId = found.jobId;
        status = found.status;
      }
    }
    const body =
      `{"jobId":${jobId === null ? "null" : jsonQuote(jobId)},` +
      `"status":${status === null ? "null" : marshalHistoryJobStatus(status)}}`;
    return jsonResponse(200, body, scope.responseHeaders);
  };

  cancelExpoImportJobHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const jobId = scope.vars["JOB_ID"] ?? "";
    try {
      await this.deps.cancelHistoryJob(
        this.importService,
        serviceContext(scope),
        jobId,
      );
    } catch (err) {
      if (errorsIs(err, errHistoryJobNotFound)) {
        return renderError(scope, 404, "Unknown or expired import job.");
      }
      return renderError(scope, 500, "Could not cancel the import job.");
    }
    return noContentResponse(scope.responseHeaders);
  };
}

export function newExpoImportHandler(
  importService: ExpoImportService,
  deps: ExpoImportHandlerDeps = {},
): ExpoImportHandler {
  return new ExpoImportHandler(importService, deps);
}

// Caller mistakes are 4xx, Expo being unreachable is 502.
export function renderExpoImportError(
  scope: RequestScope,
  err: unknown,
): Response {
  const valErr = errorsAs(err, ValidationError);
  if (valErr !== null) {
    return renderError(scope, 400, valErr.message);
  }
  const expoErr = errorsAs(err, APIError);
  if (expoErr !== null) {
    const { status, message } = typedErrorStatusMessage(
      Number(expoErr.statusHint),
      expoErr.messageText,
      "An internal error occurred while importing the app.",
    );
    return renderError(scope, status, message);
  }
  const alreadyExistsErr = errorsAs(err, ErrResourceAlreadyExists);
  if (alreadyExistsErr !== null) {
    return renderError(scope, 409, alreadyExistsErr.message);
  }
  if (errorsIs(err, errNotSupportedInStatelessMode)) {
    return renderError(
      scope,
      400,
      "Importing apps requires the control plane (set DB_URL).",
    );
  }
  if (errorsIs(err, errHistoryImportAlreadyRunning)) {
    return renderError(
      scope,
      409,
      err instanceof Error ? err.message : String(err),
    );
  }
  return renderError(
    scope,
    500,
    "An internal error occurred while importing the app.",
  );
}
