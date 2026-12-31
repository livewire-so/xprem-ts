// Port of internal/handlers/dashboard/expo_import_handler.go.
//
// TODO(port): the expoimport service, its plan/result/status types,
// and its sentinels come from ../services_seam.ts until
// internal/expoimport is integrated; the history free functions are
// injected deps. Plan/Result/HistoryJobStatus/AccountApps JSON is
// assembled from gostd primitives in Go field order until generated
// marshalers land in their home packages.

import { KeysConfig } from "../../../config/apps.ts";
import { keysConfigJsonFields } from "../../../config/apps.marshal.ts";
import { computeGetAppsCacheKey } from "../../dashboard/dashboard.ts";
import {
  jsonEncodeBool,
  jsonEncodeInt64,
  jsonQuote,
} from "../../gostd/encoding_json.ts";
import { getExpoAuth } from "../../helpers/auth.ts";
import { APIError, type AccountApps } from "../../providers/expo/import.ts";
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
} from "../http_seam.ts";
import {
  type ExpoImportService,
  type HistoryJobStatus,
  type Plan,
  type PlanItem,
  type Result,
  errHistoryImportAlreadyRunning,
  errHistoryJobNotFound,
} from "../services_seam.ts";

export interface ExpoImportHandlerDeps {
  getHistoryJobStatus?: (
    service: ExpoImportService,
    ctx: AbortSignal,
    jobId: string,
  ) => Promise<{ status: HistoryJobStatus | null; found: boolean }>;
  getAppHistoryJob?: (
    service: ExpoImportService,
    ctx: AbortSignal,
    appId: string,
  ) => Promise<{
    jobId: string;
    status: HistoryJobStatus | null;
    found: boolean;
  }>;
  cancelHistoryJob?: (
    service: ExpoImportService,
    ctx: AbortSignal,
    jobId: string,
  ) => Promise<void>;
}

export class ExpoImportHandler {
  importService: ExpoImportService;
  deps: ExpoImportHandlerDeps;

  constructor(
    importService: ExpoImportService,
    deps: ExpoImportHandlerDeps = {},
  ) {
    this.importService = importService;
    this.deps = deps;
  }

  listExpoAppsHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let accounts: AccountApps[] | null;
    try {
      accounts = await this.importService.listImportableApps(
        scope.signal,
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
        scope.signal,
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
        scope.signal,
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
    if (this.deps.getHistoryJobStatus === undefined) {
      // Fail closed: an unwired history seam is a wiring mistake,
      // not an unknown job; answering 404 would hide it.
      return renderError(scope, 500, "Import history is not available.");
    }
    const { status, found } = await this.deps.getHistoryJobStatus(
      this.importService,
      scope.signal,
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
    if (this.deps.getAppHistoryJob === undefined) {
      return renderError(scope, 500, "Import history is not available.");
    }
    let jobId: string | null = null;
    let status: HistoryJobStatus | null = null;
    {
      const found = await this.deps.getAppHistoryJob(
        this.importService,
        scope.signal,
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
      if (this.deps.cancelHistoryJob === undefined) {
        return renderError(scope, 500, "Import history is not available.");
      }
      await this.deps.cancelHistoryJob(
        this.importService,
        scope.signal,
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

function marshalAccountApps(account: AccountApps): string {
  const apps = marshalSlice(account.apps, (app) =>
    `{"id":${jsonQuote(app.id)},"name":${jsonQuote(app.name)},` +
    `"fullName":${jsonQuote(app.fullName)}}`,
  );
  return (
    `{"accountId":${jsonQuote(account.accountId)},` +
    `"accountName":${jsonQuote(account.accountName)},"apps":${apps}}`
  );
}

function marshalPlanItem(item: PlanItem): string {
  let body = `{"name":${jsonQuote(item.name)}`;
  if (item.mappedBranch !== "") {
    body += `,"mappedBranch":${jsonQuote(item.mappedBranch)}`;
  }
  if (item.skipReason !== "") {
    body += `,"skipReason":${jsonQuote(item.skipReason)}`;
  }
  if (item.warning !== "") {
    body += `,"warning":${jsonQuote(item.warning)}`;
  }
  return body + "}";
}

function marshalPlan(plan: Plan): string {
  let body =
    `{"appId":${jsonQuote(plan.appId)},"name":${jsonQuote(plan.name)},` +
    `"expoName":${jsonQuote(plan.expoName)}`;
  if (plan.conflict !== "") {
    body += `,"conflict":${jsonQuote(plan.conflict)}`;
  }
  body +=
    `,"branches":${marshalSlice(plan.branches, marshalPlanItem)},` +
    `"channels":${marshalSlice(plan.channels, marshalPlanItem)}}`;
  return body;
}

function marshalStringSliceOmitempty(
  name: string,
  list: string[] | null,
): string {
  if (list === null || list.length === 0) return "";
  return `,"${name}":${marshalSlice(list, jsonQuote)}`;
}

function marshalResult(result: Result): string {
  let body =
    `{"appId":${jsonQuote(result.appId)},"name":${jsonQuote(result.name)},` +
    `"branchCount":${jsonEncodeInt64(BigInt(result.branchCount), "int")},` +
    `"channelCount":${jsonEncodeInt64(BigInt(result.channelCount), "int")}`;
  body += marshalStringSliceOmitempty("skipped", result.skipped);
  body += marshalStringSliceOmitempty("warnings", result.warnings);
  if (result.historyJobId !== "") {
    body += `,"historyJobId":${jsonQuote(result.historyJobId)}`;
  }
  return body + "}";
}

function marshalHistoryJobStatus(status: HistoryJobStatus): string {
  let body =
    `{"state":${jsonQuote(status.state)},` +
    `"total":${jsonEncodeInt64(BigInt(status.total), "int")},` +
    `"processed":${jsonEncodeInt64(BigInt(status.processed), "int")},` +
    `"imported":${jsonEncodeInt64(BigInt(status.imported), "int")}`;
  body += marshalStringSliceOmitempty("skipped", status.skipped);
  if (status.error !== "") {
    body += `,"error":${jsonQuote(status.error)}`;
  }
  body += `,"cancelRequested":${jsonEncodeBool(status.cancelRequested)}}`;
  return body;
}
