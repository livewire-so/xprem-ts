// Port of internal/handlers/dashboard/updates_handler.go.
//
// TODO(port): the update/deployment services and their errors come
// from ../services_seam.ts until internal/services is integrated, and
// publishResponse has no generated marshaler yet.

import {
  computeGetUpdateDetailsCacheKey,
} from "../../dashboard/dashboard.ts";
import { jsonQuote } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { atoi, parseBool, strconvParseInt } from "../../gostd/strconv.ts";
import { trimSpace } from "../../gostd/strings.ts";
import { parseRFC3339Nano } from "../../gostd/time.ts";
import { errNotSupportedInStatelessMode } from "../../repository/errors.ts";
import {
  marshalPublishGroupsPage,
  marshalUpdate,
  marshalUpdateDetails,
  marshalUpdateFeedPage,
  marshalUpdatesPage,
} from "../../types/types.marshal.ts";
import {
  type Platform,
  Update,
  type UpdateFeedItem,
  UpdateFeedPage,
  UpdateFeedQuery,
  parsePlatform,
  platformAndroid,
  platformIos,
} from "../../types/types.ts";
import {
  decodeUpdateFeedCursor,
  encodeUpdateFeedCursor,
} from "../../types/update_feed_cursor.ts";
import { PortError, errorsAs, errorsIs } from "../../types/errors.ts";
import { parseUuid } from "../../update/failed_ids.ts";
import {
  ValidationError,
  displayName as validateDisplayName,
  name as validateName,
  numericId as validateNumericId,
} from "../../validation/validation.ts";
import { renderError, renderJson, requireDashboardPrincipal, requireDashboardOrCliPrincipal, typedErrorStatusMessage } from "../errors.ts";
import {
  type Handler,
  type RequestScope,
  cacheGet,
  cacheSet,
  decodeJsonBody,
  jsonResponse,
  logPrintf,
  marshalSlice,
  queryValue,
  serviceContext,
} from "../http_seam.ts";
import {
  type DeploymentService,
  RepublishError,
  type UpdateService,
  errActiveRolloutBlocksPublish,
  errPublishGroupNotFound,
  errRolloutSuperseded,
} from "../services_seam.ts";

export const defaultUpdatesPageLimit = 20;
export const maxUpdatesPageLimit = 100;
export const defaultUpdateFeedLimit = 50;
export const maxUpdateFeedLimit = 100;
// maxPublishBodyBytes caps the two publish bodies below. They hold a
// platform, an id and a short message, so anything larger is a
// mistake or an attempt to make the server buffer a request body.
export const maxPublishBodyBytes = 4 << 10;

// parseUpdateFeedDate reads an RFC3339 timestamp or a YYYY-MM-DD date
// (UTC midnight; endOfDay stretches it to the day's last nanosecond).
// Returns unix nanoseconds, or null for the empty input.
export function parseUpdateFeedDate(
  raw: string,
  endOfDay: boolean,
): bigint | null {
  if (raw === "") {
    return null;
  }
  try {
    return parseRFC3339Nano(raw);
  } catch {
    // Fall through to the date-only form, as Go does.
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (match === null) {
    throw new PortError(
      sprintf('parsing time %q as "2006-01-02": cannot parse', raw),
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new PortError(
      sprintf('parsing time %q: day out of range', raw),
    );
  }
  let nanos = daysFromCivil(year, month, day) * 86_400_000_000_000n;
  if (endOfDay) {
    nanos += 24n * 3_600_000_000_000n - 1n;
  }
  return nanos;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
        ? 29
        : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

// daysFromCivil is Howard Hinnant's civil-date to epoch-days
// conversion, exact for the full YYYY range.
function daysFromCivil(year: number, month: number, day: number): bigint {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return BigInt(era * 146097 + doe - 719468);
}

export class UpdateHandler {
  updateService: UpdateService;
  deploymentService: DeploymentService;

  constructor(
    updateService: UpdateService,
    deploymentService: DeploymentService,
  ) {
    this.updateService = updateService;
    this.deploymentService = deploymentService;
  }

  getUpdateDetailsHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    const updateId = scope.vars["UPDATE_ID"] ?? "";
    if (branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    if (runtimeVersion === "") {
      return renderError(scope, 400, "Runtime version is empty");
    }
    if (updateId === "") {
      return renderError(scope, 400, "Update ID is empty");
    }
    const cacheKey = computeGetUpdateDetailsCacheKey(
      appId,
      branchName,
      runtimeVersion,
      updateId,
    );
    const cacheValue = await cacheGet(scope, cacheKey);
    if (cacheValue !== "") {
      return jsonResponse(200, cacheValue, scope.responseHeaders);
    }
    let update;
    try {
      update = await this.updateService.getUpdateDetails(
        serviceContext(scope),
        appId,
        branchName,
        runtimeVersion,
        updateId,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        400,
        "An internal error occurred while fetching update details.",
      );
    }
    const marshaled = marshalUpdateDetails(update);
    const response = jsonResponse(200, marshaled, scope.responseHeaders);
    await cacheSet(scope, cacheKey, marshaled, 604800); // 7 days
    return response;
  };

  getUpdatesHandler: Handler = async (request, scope) => {
    const denied = requireDashboardOrCliPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    if (branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    if (runtimeVersion === "") {
      return renderError(scope, 400, "Runtime version is empty");
    }
    let cursor: bigint | null = null;
    const rawCursor = queryValue(request, scope, "cursor");
    if (rawCursor !== "") {
      let parsedCursor: bigint;
      try {
        parsedCursor = strconvParseInt(rawCursor, 10, 64);
      } catch {
        return renderError(scope, 400, "Cursor must be a positive update ID");
      }
      if (parsedCursor <= 0n) {
        return renderError(scope, 400, "Cursor must be a positive update ID");
      }
      cursor = parsedCursor;
    }
    let limit = defaultUpdatesPageLimit;
    const rawLimit = queryValue(request, scope, "limit");
    if (rawLimit !== "") {
      let parsedLimit: bigint;
      try {
        parsedLimit = atoi(rawLimit);
      } catch {
        return renderError(scope, 400, "Limit must be between 1 and 100");
      }
      if (parsedLimit < 1n || parsedLimit > BigInt(maxUpdatesPageLimit)) {
        return renderError(scope, 400, "Limit must be between 1 and 100");
      }
      limit = Number(parsedLimit);
    }
    let updates;
    try {
      updates =
        await this.updateService.getUpdatesByRunTimeVersionAndBranchName(
          serviceContext(scope),
          appId,
          runtimeVersion,
          branchName,
          cursor,
          limit,
        );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching updates.",
      );
    }
    return jsonResponse(
      200,
      marshalUpdatesPage(updates),
      scope.responseHeaders,
    );
  };

  // createRollbackHandler sends a branch and runtime version back to
  // the bundle embedded in the binary. It is the dashboard half of the
  // CLI's rollback command, with one difference: the platform is
  // optional here and empty means both, because the dashboard has no
  // per-platform invocation to repeat.
  createRollbackHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    const invalid = validateBranchAndRuntime(scope, branchName, runtimeVersion);
    if (invalid !== null) {
      return invalid;
    }

    let body: { platform: string; message: string };
    try {
      body = await decodeJsonBody(request, maxPublishBodyBytes, (d) =>
        d.readStruct({ platform: "", message: "" }, "struct", "struct", [
          // Empty means both platforms.
          { name: "platform", decode: (d, t) => { t.platform = d.readString(t.platform); } },
          { name: "message", decode: (d, t) => { t.message = d.readString(t.message); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    // Same fan-out as running the CLI's rollback command once per
    // platform, which is what an operator without a working copy
    // would otherwise do.
    let targets: Platform[] = [platformIos, platformAndroid];
    if (body.platform !== "") {
      let platform: Platform;
      try {
        platform = parsePlatform(body.platform);
      } catch {
        return renderError(
          scope,
          400,
          'platform must be "ios", "android", or empty for every platform',
        );
      }
      targets = [platform];
    }
    // Required, unlike the CLI's: a rollback from the dashboard is the
    // one publish nobody can trace back to a commit, so the row has
    // to say why.
    const message = trimSpace(body.message);
    try {
      validateDisplayName("message", message);
    } catch (err) {
      return renderError(
        scope,
        400,
        err instanceof Error ? err.message : String(err),
      );
    }

    // One row per platform, and no transaction spans them: the first
    // failure stops the run, the same partial-completion contract as
    // a per-platform CLI loop. A failure with rows already created
    // reports the state it left behind rather than the reason it
    // stopped, because that state is what the caller has to act on
    // and it is not what any of the mapped statuses says.
    const created: Update[] = [];
    for (const platform of targets) {
      let rollback: Update;
      try {
        rollback = await this.deploymentService.createRollback(
          serviceContext(scope),
          appId,
          platform,
          "",
          runtimeVersion,
          branchName,
          message,
        );
      } catch (err) {
        if (created.length > 0) {
          logPrintf(
            scope,
            "Partial rollback on %s/%s: %s done, %s failed: %v",
            branchName,
            runtimeVersion,
            platformList(targets.slice(0, created.length)),
            platform,
            err,
          );
          return renderError(
            scope,
            409,
            sprintf(
              "The rollback was created for %s but failed for %s. Retry it for %s alone.",
              platformList(targets.slice(0, created.length)),
              platform,
              platform,
            ),
          );
        }
        return renderPublishError(
          scope,
          err,
          "An internal error occurred while creating the rollback.",
        );
      }
      created.push(rollback);
    }
    return renderJson(scope, 201, () =>
      marshalPublishResponse(new publishResponse({ updates: created })),
    );
  };

  // republishUpdateHandler puts a past update back at the head of its
  // branch, in one of two modes: {"updateId": "..."} republishes that
  // single update, and {"publishGroup": "<uuid>"} republishes every
  // per-platform member of one publish group at once. The group mode
  // needs the control plane (stateless mode does not group rows); the
  // single mode works on both.
  //
  // The new rows are clones of the source, so neither the platform
  // nor the commit hash is taken from the request.
  republishUpdateHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    const invalid = validateBranchAndRuntime(scope, branchName, runtimeVersion);
    if (invalid !== null) {
      return invalid;
    }

    let body: { updateId: string; publishGroup: string };
    try {
      body = await decodeJsonBody(request, maxPublishBodyBytes, (d) =>
        d.readStruct({ updateId: "", publishGroup: "" }, "struct", "struct", [
          { name: "updateId", decode: (d, t) => { t.updateId = d.readString(t.updateId); } },
          { name: "publishGroup", decode: (d, t) => { t.publishGroup = d.readString(t.publishGroup); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "invalid request body");
    }
    if ((body.updateId === "") === (body.publishGroup === "")) {
      return renderError(
        scope,
        400,
        "Provide either an updateId or a publishGroup, not both",
      );
    }

    if (body.publishGroup !== "") {
      if (parseUuid(body.publishGroup) === null) {
        return renderError(scope, 400, "publishGroup must be a UUID");
      }
      let result;
      try {
        result = await this.deploymentService.republishPublishGroup(
          serviceContext(scope),
          appId,
          branchName,
          runtimeVersion,
          body.publishGroup,
        );
      } catch (err) {
        return renderPublishError(
          scope,
          err,
          "An internal error occurred while republishing the publish group.",
        );
      }
      return renderJson(scope, 201, () =>
        marshalPublishResponse(
          new publishResponse({
            updates: result.updates,
            publishGroup: result.publishGroup,
          }),
        ),
      );
    }

    try {
      validateNumericId("updateId", body.updateId);
    } catch (err) {
      return renderError(
        scope,
        400,
        err instanceof Error ? err.message : String(err),
      );
    }
    let newUpdate: Update;
    try {
      newUpdate = await this.deploymentService.republishUpdateById(
        serviceContext(scope),
        appId,
        branchName,
        runtimeVersion,
        body.updateId,
      );
    } catch (err) {
      return renderPublishError(
        scope,
        err,
        "An internal error occurred while republishing the update.",
      );
    }
    return renderJson(scope, 201, () =>
      marshalPublishResponse(new publishResponse({ updates: [newUpdate] })),
    );
  };

  getPublishGroupsHandler: Handler = async (request, scope) => {
    const denied = requireDashboardOrCliPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    const runtimeVersion = scope.vars["RUNTIME_VERSION"] ?? "";
    if (branchName === "") {
      return renderError(scope, 400, "Branch name is empty");
    }
    if (runtimeVersion === "") {
      return renderError(scope, 400, "Runtime version is empty");
    }

    let cursor: bigint | null = null;
    const rawCursor = queryValue(request, scope, "cursor");
    if (rawCursor !== "") {
      let parsedCursor: bigint;
      try {
        parsedCursor = strconvParseInt(rawCursor, 10, 64);
      } catch {
        return renderError(
          scope,
          400,
          "Cursor must be a positive publish group position",
        );
      }
      if (parsedCursor <= 0n) {
        return renderError(
          scope,
          400,
          "Cursor must be a positive publish group position",
        );
      }
      cursor = parsedCursor;
    }
    let limit = defaultUpdatesPageLimit;
    const rawLimit = queryValue(request, scope, "limit");
    if (rawLimit !== "") {
      let parsedLimit: bigint;
      try {
        parsedLimit = atoi(rawLimit);
      } catch {
        return renderError(scope, 400, "Limit must be between 1 and 100");
      }
      if (parsedLimit < 1n || parsedLimit > BigInt(maxUpdatesPageLimit)) {
        return renderError(scope, 400, "Limit must be between 1 and 100");
      }
      limit = Number(parsedLimit);
    }

    let page;
    try {
      page = await this.updateService.getPublishGroupsPage(
        serviceContext(scope),
        appId,
        runtimeVersion,
        branchName,
        cursor,
        limit,
      );
    } catch (err) {
      if (errorsIs(err, errNotSupportedInStatelessMode)) {
        return renderError(
          scope,
          404,
          "Publish groups are not supported in stateless mode",
        );
      }
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching publish groups.",
      );
    }
    return jsonResponse(
      200,
      marshalPublishGroupsPage(page) + "\n",
      scope.responseHeaders,
    );
  };

  getUpdateFeedHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    let latestOnly = false;
    const rawLatestOnly = queryValue(request, scope, "latestOnly");
    if (rawLatestOnly !== "") {
      try {
        latestOnly = parseBool(rawLatestOnly);
      } catch {
        return renderError(scope, 400, "latestOnly must be a boolean");
      }
    }
    let limit = defaultUpdateFeedLimit;
    const rawLimit = queryValue(request, scope, "limit");
    if (rawLimit !== "") {
      let parsed: bigint;
      try {
        parsed = atoi(rawLimit);
      } catch {
        return renderError(scope, 400, "limit must be between 1 and 100");
      }
      if (parsed < 1n || parsed > BigInt(maxUpdateFeedLimit)) {
        return renderError(scope, 400, "limit must be between 1 and 100");
      }
      limit = Number(parsed);
    }
    let from: bigint | null;
    try {
      from = parseUpdateFeedDate(queryValue(request, scope, "from"), false);
    } catch {
      return renderError(
        scope,
        400,
        "from must be an RFC3339 timestamp or YYYY-MM-DD date",
      );
    }
    let to: bigint | null;
    try {
      to = parseUpdateFeedDate(queryValue(request, scope, "to"), true);
    } catch {
      return renderError(
        scope,
        400,
        "to must be an RFC3339 timestamp or YYYY-MM-DD date",
      );
    }
    let cursor;
    try {
      cursor = decodeUpdateFeedCursor(queryValue(request, scope, "cursor"));
    } catch {
      return renderError(scope, 400, "cursor is invalid");
    }
    let platform: Platform = "";
    const rawPlatform = queryValue(request, scope, "platform");
    if (rawPlatform !== "") {
      try {
        platform = parsePlatform(rawPlatform);
      } catch {
        return renderError(scope, 400, 'platform must be "ios" or "android"');
      }
    }
    const query = new UpdateFeedQuery({
      branch: queryValue(request, scope, "branch"),
      runtimeVersion: queryValue(request, scope, "runtimeVersion"),
      platform,
      latestOnly,
      updateUUID: queryValue(request, scope, "uuid"),
      publishGroup: queryValue(request, scope, "groupId"),
      commitHash: queryValue(request, scope, "commitHash"),
      from,
      to,
      limit: BigInt(limit + 1),
    });
    if (cursor !== null) {
      query.cursorCreatedAt = cursor.createdAt;
      query.cursorBranchId = cursor.branchId;
      query.cursorUpdateId = cursor.updateId;
    }
    let updates: UpdateFeedItem[] | null;
    try {
      updates = await this.updateService.getUpdateFeed(
        serviceContext(scope),
        appId,
        query,
      );
    } catch {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching the update feed.",
      );
    }
    if (updates === null) {
      updates = [];
    }
    const page = new UpdateFeedPage({ items: updates });
    if (updates.length > limit) {
      page.items = updates.slice(0, limit);
      try {
        page.nextCursor = encodeUpdateFeedCursor(page.items[page.items.length - 1]);
      } catch (err) {
        // The page is valid; only paging past it is not. Serving it
        // without a cursor beats failing the whole request.
        logPrintf(
          scope,
          "could not encode the update feed cursor for app %s: %v",
          appId,
          err,
        );
        page.nextCursor = "";
      }
    }
    return jsonResponse(
      200,
      marshalUpdateFeedPage(page) + "\n",
      scope.responseHeaders,
    );
  };
}

export function newUpdateHandler(
  updateService: UpdateService,
  deploymentService: DeploymentService,
): UpdateHandler {
  return new UpdateHandler(updateService, deploymentService);
}

// publishResponse is the shared body of both write routes: the rows
// that were created, in the order they were created (one per platform
// acted on). publishGroup is set only by a group republish, which
// mints one for the rows it creates.
export class publishResponse {
  updates: Update[] | null = null;
  publishGroup = "";

  constructor(init?: Partial<publishResponse>) {
    Object.assign(this, init);
  }
}

function marshalPublishResponse(response: publishResponse): string {
  let body = `{"updates":${marshalSlice(response.updates, marshalUpdate)}`;
  if (response.publishGroup !== "") {
    body += `,"publishGroup":${jsonQuote(response.publishGroup)}`;
  }
  return body + "}";
}

// renderPublishError maps the deployment service errors onto the RFC
// 7807 responses the dashboard expects. Shared by the rollback and
// republish routes: both go through the same publish path and can
// fail the same ways.
export function renderPublishError(
  scope: RequestScope,
  err: unknown,
  fallbackDetail: string,
): Response {
  const message = err instanceof Error ? err.message : String(err);
  if (errorsIs(err, errActiveRolloutBlocksPublish)) {
    return renderError(
      scope,
      409,
      "A progressive rollout is active on this branch and runtime version. Finish or revert it first.",
    );
  }
  if (errorsIs(err, errRolloutSuperseded)) {
    return renderError(scope, 409, message);
  }
  if (errorsIs(err, errPublishGroupNotFound)) {
    return renderError(scope, 404, message);
  }
  if (errorsIs(err, errNotSupportedInStatelessMode)) {
    return renderError(
      scope,
      400,
      "Publish groups require the database control plane. Republish the update by id instead.",
    );
  }
  const republishErr = errorsAs(err, RepublishError);
  if (republishErr !== null) {
    const { status, message } = typedErrorStatusMessage(
      republishErr.status,
      republishErr.messageText,
      fallbackDetail,
    );
    return renderError(scope, status, message);
  }
  const valErr = errorsAs(err, ValidationError);
  if (valErr !== null) {
    return renderError(scope, 400, valErr.message);
  }
  return renderError(scope, 500, fallbackDetail);
}

// validateBranchAndRuntime rejects the two path segments before they
// reach the repositories. Both end up as bucket path segments in
// stateless mode, so this is the same gate the read routes get
// through UpdateService. Returns the error response, or null.
export function validateBranchAndRuntime(
  scope: RequestScope,
  branchName: string,
  runtimeVersion: string,
): Response | null {
  try {
    validateName("branchName", branchName);
  } catch (err) {
    return renderError(
      scope,
      400,
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    validateName("runtimeVersion", runtimeVersion);
  } catch (err) {
    return renderError(
      scope,
      400,
      err instanceof Error ? err.message : String(err),
    );
  }
  return null;
}

export function platformList(platforms: Platform[]): string {
  return platforms.join(", ");
}
