// Port of internal/handlers/assets_handler.go.
//
// TODO(port): the protocol service comes from services_seam.ts until
// internal/services is integrated. Go declares HandleAssets on
// ExpoProtocolHandler in this file; the port keeps it a free function
// over the handler (the services shard's split-method pattern), so
// integration binds it with bindHandleAssets where the router expects
// expoProtocolHandler.handleAssets.

import { isPreventCdnRedirectionHeaderEnabled } from "../../config/config.ts";
import { serveCompressedAsset } from "../compression/compression.ts";
import { parsePlatform } from "../types/types.ts";
import { errorsAs } from "../types/errors.ts";
import {
  type Handler,
  type RequestScope,
  headerValue,
  httpError,
  httpErrorBytes,
  logPrintf,
  newUuidString,
  queryValue,
  redirectResponse,
  serviceContext,
} from "./http_seam.ts";
import {
  type ExpoProtocolHandler,
  resolveAppId,
} from "./manifest_handler.ts";
import {
  AssetResolutionParams,
  ExpoAssetError,
  ExpoProtocolError,
} from "./services_seam.ts";
import { setUploadedContentHeaders } from "./uploaded_content.ts";

export function bindHandleAssets(handler: ExpoProtocolHandler): Handler {
  return (request, scope) => handleAssets(handler, request, scope);
}

export async function handleAssets(
  handler: ExpoProtocolHandler,
  request: Request,
  scope: RequestScope,
): Promise<Response> {
  const preset = new Headers(scope.responseHeaders);
  setUploadedContentHeaders(preset);
  const requestId = newUuidString(scope);

  const appId = resolveAppId(request);
  if (appId === "") {
    logPrintf(scope, "[RequestID: %s] No app id provided", requestId);
    return httpError("No app id provided", 400, preset);
  }

  const channelName = headerValue(request, "expo-channel-name");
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

  const params = new AssetResolutionParams({
    requestId,
    appId,
    channelName,
    assetName: queryValue(request, scope, "asset"),
    runtimeVersion: queryValue(request, scope, "runtimeVersion"),
    platform,
    clientId: headerValue(request, "EAS-Client-ID"),
    branch: queryValue(request, scope, "branch"),
    updateId: queryValue(request, scope, "updateId"),
    requestedUpdateId: headerValue(request, "Expo-Requested-Update-ID"),
    hash: queryValue(request, scope, "h"),
    extension: queryValue(request, scope, "ext"),
    expoCurrentUpdateId: headerValue(request, "Expo-Current-Update-ID"),
    aim: headerValue(request, "A-IM"),
    preventCdnRedirection:
      isPreventCdnRedirectionHeaderEnabled() &&
      headerValue(request, "prevent-cdn-redirection") === "true",
  });

  let result;
  try {
    result = await handler.protocolService.resolveAsset(
      serviceContext(scope),
      params,
    );
  } catch (err) {
    const assetErr = errorsAs(err, ExpoAssetError);
    if (assetErr !== null) {
      return httpError(assetErr.messageText, assetErr.statusCode, preset);
    }
    const protoErr = errorsAs(err, ExpoProtocolError);
    if (protoErr !== null) {
      return httpError(protoErr.messageText, protoErr.statusCode, preset);
    }
    return httpError("Internal Server Error", 500, preset);
  }

  if (result.redirectToUrl !== "") {
    return redirectResponse(request, result.redirectToUrl, 302, preset);
  }

  if (result.headers !== null) {
    for (const [key, value] of result.headers) {
      preset.set(key, value);
    }
  }

  const body = result.body ?? new Uint8Array(0);
  if (result.statusCode !== 200) {
    // Go http.Error(w, string(result.Body), ...): the bytes pass
    // through untranscoded, newline appended.
    return httpErrorBytes(body, result.statusCode, preset);
  }

  if (result.uncompressed) {
    preset.set("Content-Type", result.contentType);
    return new Response(new Uint8Array(body), { status: 200, headers: preset });
  }
  return serveCompressedAsset(
    request,
    body,
    result.contentType,
    params.requestId,
    {
      headers: preset,
      encoders: scope.encoders,
      logPrintf: (message) => logPrintf(scope, "%s", message),
    },
  );
}
