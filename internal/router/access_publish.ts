// Port of internal/router/access_publish.go.

import {
  localUploadTokenHeader,
  resolveUploadTokenBranch,
} from "../bucket/upload.ts";
import { getAuth } from "../helpers/auth.ts";
import type { CliAuthService } from "../services/cli_auth_service.ts";
import type { CliCredential } from "../services/request_context.ts";
import { newBodyLimitMiddleware } from "../middleware/body_limit_middleware.ts";
import { renderCliAuthError } from "../handlers/errors.ts";
import {
  serviceContextOf,
  withScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "../middleware/http.ts";
import { PortError } from "../types/errors.ts";
import {
  actionPublish,
  isValidAction,
  type Action,
  type CliAccessPolicy,
} from "./access_app.ts";
import { authorizeCliRequest } from "./access_cli.ts";
import { branchVar, branchVarName, maxPublishBody, type MuxRouter } from "./router.ts";

// publishGroup registers the CLI write routes.
export class PublishGroup {
  router: MuxRouter;
  cliAuth: CliAuthService;
  apiKeyAccess: CliAccessPolicy;

  constructor(init: {
    router: MuxRouter;
    cliAuth: CliAuthService;
    apiKeyAccess: CliAccessPolicy;
  }) {
    this.router = init.router;
    this.cliAuth = init.cliAuth;
    this.apiKeyAccess = init.apiKeyAccess;
  }

  route(
    method: string,
    path: string,
    handler: Handler,
    action: Action,
  ): void {
    if (!isValidAction(action)) {
      throw new PortError(
        "router: " + method + " " + path +
          " was registered with an unknown action " + action,
      );
    }
    if (!path.includes(branchVar)) {
      throw new PortError(
        "router: " + method + " " + path +
          " is a publish route but names no " + branchVar,
      );
    }
    const limited = newBodyLimitMiddleware(maxPublishBody)(handler);
    this.router
      .handle(path, this.guard(action, routeBranch)(limited))
      .methods(method);
  }

  // uploadTokenRoute is route() for the one publish route whose branch comes
  // from its signed upload token rather than its path. It refuses a path that
  // carries a branch variable, since that would be judged through route()
  // instead. Note Go does not body-limit this route (the file itself is the
  // body); preserved.
  uploadTokenRoute(method: string, path: string, handler: Handler): void {
    if (path.includes(branchVar)) {
      throw new PortError(
        "router: " + method + " " + path + " names a " + branchVar +
          ", so it must be registered with route(), which judges that branch rather than a token claim",
      );
    }
    this.router
      .handle(path, this.guard(actionPublish, uploadTokenBranch)(handler))
      .methods(method);
  }

  guard(action: Action, resolveBranch: BranchResolver): MiddlewareFunc {
    return (next: Handler): Handler =>
      async (request: Request, scope: RequestScope): Promise<Response> => {
        let credential: CliCredential;
        try {
          credential = await this.cliAuth.authenticateCliCredential(
            serviceContextOf(scope),
            scope.vars["APP_ID"] ?? "",
            getAuth(request),
          );
        } catch (err) {
          return renderCliAuthError(scope, err);
        }
        const branchName = await resolveBranch(request, scope);
        const refusal = await authorizeCliRequest(
          this.apiKeyAccess,
          request,
          scope,
          credential,
          action,
          branchName,
        );
        if (refusal !== null) return refusal;
        return next(request, withScope(scope, { cliAuth: credential }));
      };
  }
}

// branchResolver answers which branch a request acts on. Async because the
// upload-token validation touches WebCrypto (D-22).
export type BranchResolver = (
  request: Request,
  scope: RequestScope,
) => Promise<string>;

export async function routeBranch(
  _request: Request,
  scope: RequestScope,
): Promise<string> {
  return scope.vars[branchVarName] ?? "";
}

// uploadTokenBranch reads the branch out of the upload token, through the
// same validation the handler runs. Anything unreadable, expired,
// foreign-signed or claimless yields "".
export async function uploadTokenBranch(
  request: Request,
): Promise<string> {
  try {
    return await resolveUploadTokenBranch(
      request.headers.get(localUploadTokenHeader) ?? "",
    );
  } catch {
    return "";
  }
}
