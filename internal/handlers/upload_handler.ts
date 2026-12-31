// Port of internal/handlers/upload_handler.go.
//
// TODO(port): the deployment service and its params come from
// services_seam.ts until internal/services is integrated, and the
// request/response structs have no generated marshalers yet (the
// generator cannot load the services package), so their JSON is
// decoded/encoded through gostd primitives in Go field order. The
// bucket FileUploadRequest marshaler is generated
// (internal/bucket/bucket.marshal.ts).

import { isDbMode } from "../../config/config.ts";
import { marshalFileUploadRequest } from "../bucket/bucket.marshal.ts";
import { validateUploadFile } from "../bucket/keys.ts";
import {
  localUploadTokenHeader,
  validateUploadToken,
} from "../bucket/upload.ts";
import {
  type JsonField,
  jsonEncodeInt64,
  jsonQuote,
} from "../gostd/encoding_json.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { ErrResourceNotFound } from "../repository/errors.ts";
import { parsePlatform } from "../types/types.ts";
import { PortError, errorsAs, errorsIs } from "../types/errors.ts";
import { parseUuid } from "../update/failed_ids.ts";
import {
  isValidationError,
  rolloutPercentage as validateRolloutPercentage,
} from "../validation/validation.ts";
import { activeRolloutConflictMessage, renderCliAuthError } from "./errors.ts";
import {
  type Handler,
  type RequestScope,
  decodeJsonBody,
  firstMultipartFile,
  headerValue,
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
  FileUploadItem,
  ProcessUpdateParams,
  RequestLocalFileUploadParams,
  RequestUploadUrlParams,
  SourcemapUploadItem,
  errActiveRolloutBlocksPublish,
  errInvalidStorageMode,
  errInvalidToken,
  errInvalidUpdate,
  errLaunchAssetRequired,
  errNoChangesDetected,
  errRolloutSuperseded,
  errTokenAppMismatch,
  errUnauthorized,
  errUploadFailed,
  errUploadHashMismatch,
  fileRoleAsset,
  fileRoleConfig,
  fileRoleLaunch,
} from "./services_seam.ts";

// maxCliPublishBodyBytes is the router's publish body limit
// (maxPublishBody, 16 MiB) for the JSON publish routes. It does not
// apply to the local file upload: that route carries no body-limit
// middleware in Go, and ParseMultipartForm spills file content past
// 32 MiB to disk with no total cap, so capping it here would refuse
// bundles Go accepts. Named distinctly from the dashboard publish
// bodies' maxPublishBodyBytes (4 KiB) to end the collision.
export const maxCliPublishBodyBytes = 16 << 20;

export class UploadHandler {
  deploymentService: DeploymentService;

  constructor(deploymentService: DeploymentService) {
    this.deploymentService = deploymentService;
  }

  markUpdateAsUploadedHandler: Handler = async (request, scope) => {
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
    const updateId = queryValue(request, scope, "updateId");
    if (updateId === "") {
      logPrintf(scope, "[RequestID: %s] No update id provided", requestId);
      return httpError("No update id provided", 400, preset);
    }
    const params = new ProcessUpdateParams({
      requestId,
      appId,
      branchName,
      platform,
      runtimeVersion,
      updateId,
    });
    let updateUUID: string;
    try {
      updateUUID = await this.deploymentService.processUploadedUpdate(
        serviceContext(scope),
        params,
      );
    } catch (err) {
      if (errorsIs(err, errUnauthorized)) {
        return renderCliAuthError(scope, err);
      }
      if (errorsIs(err, errInvalidUpdate)) {
        return httpError(
          err instanceof Error ? err.message : String(err),
          400,
          preset,
        );
      }
      if (errorsIs(err, errActiveRolloutBlocksPublish)) {
        logPrintf(scope, "[RequestID: %s] Mark-as-uploaded blocked by active rollout: %v", requestId, err);
        return httpError(activeRolloutConflictMessage, 409, preset);
      }
      if (errorsIs(err, errRolloutSuperseded)) {
        logPrintf(scope, "[RequestID: %s] Rollout activation superseded by newer update: %v", requestId, err);
        return httpError(errRolloutSuperseded.message, 409, preset);
      }
      if (errorsAs(err, ErrResourceNotFound) !== null) {
        logPrintf(scope, "[RequestID: %s] Mark-as-uploaded on a missing update: %v", requestId, err);
        return httpError(
          "This update no longer exists: its branch may have been deleted during the publish. Nothing was published, publish again.",
          404,
          preset,
        );
      }
      if (isValidationError(err)) {
        return httpError(
          err instanceof Error ? err.message : String(err),
          400,
          preset,
        );
      }
      // Any unexpected runtime/database systems error falls back to
      // standard 500s.
      return httpError("Internal server error", 500, preset);
    }
    const body =
      updateUUID === ""
        ? "{}\n"
        : `{"updateUUID":${jsonQuote(updateUUID)}}\n`;
    return jsonResponse(200, body, preset);
  };

  requestUploadLocalFileHandler: Handler = async (request, scope) => {
    const preset = new Headers(scope.responseHeaders);
    const requestId = newUuidString(scope);
    const appId = scope.vars["APP_ID"] ?? "";

    const token = headerValue(request, localUploadTokenHeader);
    if (token === "") {
      logPrintf(scope, "[RequestID: %s] No token provided", requestId);
      return httpError("No token provided", 400, preset);
    }

    // The token is judged before a single body byte is read: an
    // invalid grant never reaches the multipart parser or storage.
    let key: string;
    let tokenAppId: string;
    try {
      [key, tokenAppId] = await validateUploadToken(token);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] Error validating upload token: %v", requestId, err);
      return httpError("Error validating upload token", 400, preset);
    }
    // No branch check here: the router already judged the branch this
    // token claims, and validateUploadToken pins the key inside it.
    // The app is re-judged here anyway: the token's app must be the
    // route's app, checked before a body byte is read, so a token
    // minted for one app can never write into another even if the
    // router guard or the service check regresses.
    if (tokenAppId !== appId) {
      logPrintf(
        scope,
        "[RequestID: %s] Upload token app does not match route app",
        requestId,
      );
      return httpError("Upload token does not match this app", 403, preset);
    }

    let file: ReadableStream<Uint8Array>;
    try {
      file = await firstMultipartFile(request);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] Error retrieving file from form: %v", requestId, err);
      return httpError("Error retrieving file from form", 400, preset);
    }

    const params = new RequestLocalFileUploadParams({
      requestId,
      appId,
      token,
      body: file,
      key,
      tokenAppId,
    });

    try {
      await this.deploymentService.requestUploadLocalFile(
        serviceContext(scope),
        params,
      );
    } catch (err) {
      if (errorsIs(err, errUnauthorized)) {
        return renderCliAuthError(scope, err);
      }
      if (errorsIs(err, errInvalidStorageMode)) {
        return httpError("Invalid storage mode", 500, preset);
      }
      if (errorsIs(err, errInvalidToken)) {
        return httpError("Error validating upload token", 400, preset);
      }
      if (errorsIs(err, errTokenAppMismatch)) {
        return httpError("Upload token does not match this app", 403, preset);
      }
      if (errorsIs(err, errUploadHashMismatch)) {
        return httpError("Uploaded file does not match its hash", 400, preset);
      }
      if (errorsIs(err, errUploadFailed)) {
        return httpError("Error handling upload file", 500, preset);
      }
      return httpError("Internal server error", 500, preset);
    }

    return new Response(null, { status: 200, headers: preset });
  };

  requestUploadUrlHandler: Handler = async (request, scope) => {
    const preset = new Headers(scope.responseHeaders);
    const requestId = newUuidString(scope);
    const appId = scope.vars["APP_ID"] ?? "";
    const branchName = scope.vars["BRANCH"] ?? "";
    if (branchName === "") {
      logPrintf(scope, "[RequestID: %s] No branch provided", requestId);
      return httpError("No branch provided", 400, preset);
    }

    let platform = "";
    const rawPlatform = queryValue(request, scope, "platform");
    if (rawPlatform !== "") {
      try {
        platform = parsePlatform(rawPlatform);
      } catch {
        logPrintf(scope, "[RequestID: %s] Invalid platform: %s", requestId, rawPlatform);
        return httpError("Invalid platform", 400, preset);
      }
    }
    const commitHash = queryValue(request, scope, "commitHash");
    const runtimeVersion = queryValue(request, scope, "runtimeVersion");
    if (runtimeVersion === "") {
      logPrintf(scope, "[RequestID: %s] No runtime version provided", requestId);
      return httpError("No runtime version provided", 400, preset);
    }

    let rolloutPercentage: number | null = null;
    const rawRolloutPercentage = queryValue(request, scope, "rolloutPercentage");
    if (rawRolloutPercentage !== "") {
      let parsedRolloutPercentage: number;
      try {
        parsedRolloutPercentage = validateRolloutPercentage(
          "rolloutPercentage",
          rawRolloutPercentage,
        );
      } catch (err) {
        logPrintf(scope, "[RequestID: %s] Invalid rolloutPercentage: %s", requestId, rawRolloutPercentage);
        return httpError(
          "Invalid " + (err instanceof Error ? err.message : String(err)),
          400,
          preset,
        );
      }
      // 100 means every device, i.e. a plain publish: treated as
      // absent.
      if (parsedRolloutPercentage < 100) {
        if (!isDbMode()) {
          logPrintf(scope, "[RequestID: %s] rolloutPercentage rejected in stateless mode", requestId);
          return httpError(
            "Progressive rollouts require the database control plane",
            400,
            preset,
          );
        }
        if (platform === "") {
          logPrintf(scope, "[RequestID: %s] rolloutPercentage requires a platform", requestId);
          return httpError(
            "A platform is required when publishing with a rollout percentage",
            400,
            preset,
          );
        }
        rolloutPercentage = parsedRolloutPercentage;
      }
    }

    let publishGroup: string | null;
    try {
      publishGroup = parsePublishGroup(request, scope);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] %v", requestId, err);
      return httpError(
        err instanceof Error ? err.message : String(err),
        400,
        preset,
      );
    }

    let bodyReq: RequestUploadUrlsRequest;
    try {
      bodyReq = await decodeJsonBody(request, maxCliPublishBodyBytes, (d) =>
        d.readStruct(
          new RequestUploadUrlsRequest(),
          "RequestUploadURLsRequest",
          "handlers.RequestUploadURLsRequest",
          requestUploadUrlsRequestJsonFields,
        ),
      );
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] Error decoding JSON body: %v", requestId, err);
      return httpError("Invalid JSON body", 400, preset);
    }

    if (bodyReq.files === null || bodyReq.files.length === 0) {
      logPrintf(scope, "[RequestID: %s] No file names provided", requestId);
      return httpError("No file names provided", 400, preset);
    }
    try {
      validateUploadFiles(bodyReq.files);
    } catch (err) {
      logPrintf(scope, "[RequestID: %s] Invalid upload file list: %v", requestId, err);
      return httpError(
        err instanceof Error ? err.message : String(err),
        400,
        preset,
      );
    }
    if (bodyReq.sourcemap !== null) {
      try {
        validateUploadFile(bodyReq.sourcemap.path, bodyReq.sourcemap.hash);
      } catch (err) {
        logPrintf(scope, "[RequestID: %s] Invalid sourcemap: %v", requestId, err);
        return httpError(
          sprintf("%s: %v", bodyReq.sourcemap.path, err),
          400,
          preset,
        );
      }
    }

    const params = new RequestUploadUrlParams({
      requestId,
      appId,
      branchName,
      platform,
      commitHash,
      runtimeVersion,
      files: bodyReq.files,
      sourcemap: bodyReq.sourcemap,
      message: bodyReq.message,
      rolloutPercentage,
      publishGroupId: publishGroup,
    });

    let result;
    try {
      result = await this.deploymentService.requestUploadUrls(
        serviceContext(scope),
        params,
      );
    } catch (err) {
      if (errorsIs(err, errUnauthorized)) {
        return renderCliAuthError(scope, err);
      }
      if (errorsIs(err, errActiveRolloutBlocksPublish)) {
        logPrintf(scope, "[RequestID: %s] Publish blocked by active rollout: %v", requestId, err);
        return httpError(activeRolloutConflictMessage, 409, preset);
      }
      if (errorsIs(err, errLaunchAssetRequired)) {
        logPrintf(scope, "[RequestID: %s] Publish refused: %v", requestId, err);
        return httpError(
          err instanceof Error ? err.message : String(err),
          400,
          preset,
        );
      }
      if (errorsIs(err, errNoChangesDetected)) {
        return jsonResponse(
          406,
          `{"error":${jsonQuote("You have already uploaded this update, no changes detected")}}\n`,
          preset,
        );
      }
      if (isValidationError(err)) {
        return httpError(
          err instanceof Error ? err.message : String(err),
          400,
          preset,
        );
      }
      return httpError(
        "Internal server error processing payload URLs",
        500,
        preset,
      );
    }

    // requestUploadUrlsResponse echoes rolloutPercentage and
    // publishGroup only when the server honoured them: the CLI reads
    // their absence as a server too old to know the parameter (or
    // stateless mode for the group) and warns instead of publishing
    // to every device or pretending the rows are grouped.
    let body =
      `{"updateId":${jsonEncodeInt64(result.updateId, "int64")},` +
      `"uploadRequests":${marshalSlice(result.uploadRequests, marshalFileUploadRequest)}`;
    if (rolloutPercentage !== null) {
      body += `,"rolloutPercentage":${jsonEncodeInt64(BigInt(rolloutPercentage), "int")}`;
    }
    if (publishGroup !== null) {
      body += `,"publishGroup":${jsonQuote(publishGroup)}`;
    }
    body += "}\n";
    return jsonResponse(200, body, preset, {
      "expo-update-id": result.updateId.toString(),
    });
  };
}

export function newUploadHandler(
  deploymentService: DeploymentService,
): UploadHandler {
  return new UploadHandler(deploymentService);
}

export class RequestUploadUrlsRequest {
  files: FileUploadItem[] | null = null;
  // sourcemap is the launch asset's source map; absent when the export
  // has none or the CLI predates source map uploads.
  sourcemap: SourcemapUploadItem | null = null;
  message = "";

  constructor(init?: Partial<RequestUploadUrlsRequest>) {
    Object.assign(this, init);
  }
}

const fileUploadItemJsonFields: readonly JsonField<FileUploadItem>[] = [
  { name: "path", decode: (d, t) => { t.path = d.readString(t.path); } },
  { name: "hash", decode: (d, t) => { t.hash = d.readString(t.hash); } },
  { name: "key", decode: (d, t) => { t.key = d.readString(t.key); } },
  { name: "ext", decode: (d, t) => { t.ext = d.readString(t.ext); } },
  { name: "role", decode: (d, t) => { t.role = d.readString(t.role, "services.FileRole"); } },
];

const sourcemapUploadItemJsonFields: readonly JsonField<SourcemapUploadItem>[] = [
  { name: "path", decode: (d, t) => { t.path = d.readString(t.path); } },
  { name: "hash", decode: (d, t) => { t.hash = d.readString(t.hash); } },
];

const requestUploadUrlsRequestJsonFields: readonly JsonField<RequestUploadUrlsRequest>[] = [
  {
    name: "files",
    decode: (d, t) => {
      t.files = d.readSlice(t.files, "[]services.FileUploadItem", () => new FileUploadItem(), (d, cur) =>
        d.readStruct(cur, "FileUploadItem", "services.FileUploadItem", fileUploadItemJsonFields));
    },
  },
  {
    name: "sourcemap",
    decode: (d, t) => {
      t.sourcemap = d.readPointer(t.sourcemap, () => new SourcemapUploadItem(), (d, cur) =>
        d.readStruct(cur, "SourcemapUploadItem", "services.SourcemapUploadItem", sourcemapUploadItemJsonFields));
    },
  },
  { name: "message", decode: (d, t) => { t.message = d.readString(t.message); } },
];

// manifestKeyPattern is the md5 hex expo-updates uses as its
// on-device cache key. Only its shape can be checked here: the bytes
// go straight to the bucket, so nothing server-side ever sees what
// the digest was taken over.
export const manifestKeyPattern = /^[0-9a-f]{32}$/;

// validateUploadFiles checks every file names a role and carries the
// manifest data its role requires. How many of each a publish needs
// is the service's rule, not the wire's.
export function validateUploadFiles(files: FileUploadItem[]): void {
  for (const file of files) {
    try {
      validateUploadFile(file.path, file.hash);
    } catch (err) {
      throw new PortError(
        sprintf("%s: %v", file.path, err),
        { causes: [err] },
      );
    }
    switch (file.role) {
      case fileRoleLaunch:
      case fileRoleAsset:
        if (!manifestKeyPattern.test(file.key)) {
          throw errorf("%s: invalid key: must be md5 hex", file.path);
        }
        break;
      case fileRoleConfig:
        break;
      default:
        throw errorf("%s: unknown role %q", file.path, file.role);
    }
  }
}

// parsePublishGroup reads the optional CLI-minted id grouping the
// per-platform rows of one eoas publish run. In stateless mode the
// parameter is ignored entirely: the feature does not exist there,
// and the missing acknowledgment (echo or header) is how the CLI
// knows. In control-plane mode a malformed value is rejected so a
// buggy CLI cannot silently create ungrouped rows.
export function parsePublishGroup(
  request: Request,
  scope: RequestScope,
): string | null {
  const raw = queryValue(request, scope, "publishGroup");
  if (raw === "" || !isDbMode()) {
    return null;
  }
  const parsed = parseUuid(raw);
  if (parsed === null) {
    throw errorf("invalid publishGroup: must be a UUID");
  }
  return parsed;
}

// parsePublishGroupTarget reads the publish group TARGETED by a
// group-wide republish. Unlike the stamp above, a target cannot be
// ignored in stateless mode: it selects what the operation acts on,
// so without the control plane it is rejected outright rather than
// silently degraded.
export function parsePublishGroupTarget(
  request: Request,
  scope: RequestScope,
): string | null {
  const raw = queryValue(request, scope, "publishGroup");
  if (raw === "") {
    return null;
  }
  if (!isDbMode()) {
    throw errorf("publish groups require the database control plane");
  }
  const parsed = parseUuid(raw);
  if (parsed === null) {
    throw errorf("invalid publishGroup: must be a UUID");
  }
  return parsed;
}

export class markUpdateAsUploadedResponse {
  updateUUID = "";

  constructor(init?: Partial<markUpdateAsUploadedResponse>) {
    Object.assign(this, init);
  }
}
