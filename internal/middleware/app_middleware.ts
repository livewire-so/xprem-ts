// Port of internal/middleware/app_middleware.go.

import { validateAppId } from "../../config/apps.ts";
import type { AppConfig } from "../../config/apps.ts";
import type { AppRepository } from "../services/app_service.ts";
import { renderError } from "../handlers/errors.ts";
import {
  withScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "./http.ts";

// AppResolverMiddleware extracts APP_ID from the path vars, short-circuits a
// malformed or unregistered id with a 4xx, and hands the loaded app to the
// handler through the context.
export function appResolverMiddleware(
  appRepository: AppRepository,
): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      const appId = scope.vars["APP_ID"] ?? "";
      if (!isValidAppId(appId)) {
        return renderError(scope, 400, "invalid app id");
      }
      let app: AppConfig;
      try {
        app = await appRepository.getAppById(scope.signal, appId);
      } catch {
        return renderError(scope, 404, "app not found");
      }
      return next(request, withScope(scope, { app }));
    };
}

// isValidAppID delegates to config.ValidateAppId so rules cannot drift from
// boot-time validation.
export function isValidAppId(id: string): boolean {
  try {
    validateAppId(id, "appId");
    return true;
  } catch {
    return false;
  }
}
