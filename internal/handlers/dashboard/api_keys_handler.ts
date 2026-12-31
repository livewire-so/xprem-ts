// Port of internal/handlers/dashboard/api_keys_handler.go.
//
// TODO(port): the CLI auth service comes from ../services_seam.ts
// until internal/services is integrated.

import { computeGetApiKeysCacheKey } from "../../dashboard/dashboard.ts";
import { ErrResourceNotFound } from "../../repository/errors.ts";
import { marshalApiKeyMetadata } from "../../types/types.marshal.ts";
import { errorsAs } from "../../types/errors.ts";
import { ValidationError } from "../../validation/validation.ts";
import { renderError, requireDashboardPrincipal } from "../errors.ts";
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
import type { CliAuthService } from "../services_seam.ts";
import { createApiKeyResponse } from "./responses.ts";
import { marshalcreateApiKeyResponse } from "./responses.marshal.ts";

export class ApiKeyHandler {
  cliAuthService: CliAuthService;

  constructor(cliAuthService: CliAuthService) {
    this.cliAuthService = cliAuthService;
  }

  createApiKeyHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    let req: { name: string };
    try {
      req = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ name: "" }, "struct", "struct", [
          { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
        ]),
      );
    } catch {
      return renderError(scope, 400, "Invalid request body");
    }
    if (req.name === "") {
      return renderError(scope, 400, "API key name is empty");
    }
    let apiKey: string;
    try {
      apiKey = await this.cliAuthService.generateApiKey(
        serviceContext(scope),
        appId,
        req.name,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while generating the API key.",
      );
    }
    const response = jsonResponse(
      201,
      marshalcreateApiKeyResponse(new createApiKeyResponse({ apiKey })),
      scope.responseHeaders,
    );
    await cacheDelete(scope, computeGetApiKeysCacheKey(appId));
    return response;
  };

  getApiKeysHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const cacheKey = computeGetApiKeysCacheKey(appId);
    const cacheValue = await cacheGet(scope, cacheKey);
    if (cacheValue !== "") {
      return jsonResponse(200, cacheValue, scope.responseHeaders);
    }
    let apiKeysMetadata;
    try {
      apiKeysMetadata = await this.cliAuthService.getApiKeysMetadata(
        serviceContext(scope),
        appId,
      );
    } catch {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching API keys metadata.",
      );
    }
    const marshaled = marshalSlice(apiKeysMetadata, marshalApiKeyMetadata);
    const response = jsonResponse(200, marshaled, scope.responseHeaders);
    await cacheSet(scope, cacheKey, marshaled, 60);
    return response;
  };

  revokeApiKeyHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const appId = scope.vars["APP_ID"] ?? "";
    const apiKeyId = scope.vars["API_KEY_ID"] ?? "";
    if (apiKeyId === "") {
      return renderError(scope, 400, "API key ID is empty");
    }
    try {
      await this.cliAuthService.revokeApiKey(
        serviceContext(scope),
        appId,
        apiKeyId,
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
        "An internal error occurred while revoking the API key.",
      );
    }
    const response = noContentResponse(scope.responseHeaders);
    await cacheDelete(scope, computeGetApiKeysCacheKey(appId));
    return response;
  };
}

export function newApiKeyHandler(
  cliAuthService: CliAuthService,
): ApiKeyHandler {
  return new ApiKeyHandler(cliAuthService);
}
