// Port of internal/middleware/app_middleware.go.
//
// TODO(port): services.AppRepository is the services shard, not yet landed.
// The interface below is the one method this file calls, with the Go shape
// (context -> scope signal, error -> throw); integration replaces it with
// the mirrored services interface.

import { validateAppId } from "../../config/apps.ts";
import type { AppConfig } from "../../config/apps.ts";
import {
  renderError,
  withScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "./http.ts";

export interface AppRepository {
  getAppById(signal: AbortSignal, id: string): Promise<AppConfig>;
}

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
        return renderError(400, "invalid app id");
      }
      let app: AppConfig;
      try {
        app = await appRepository.getAppById(scope.signal, appId);
      } catch {
        return renderError(404, "app not found");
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
