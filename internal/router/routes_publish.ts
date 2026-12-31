// Port of internal/router/routes_publish.go.

import { appResolverMiddleware } from "../middleware/app_middleware.ts";
import {
  actionPublish,
  actionRollback,
} from "./access_app.ts";
import { PublishGroup } from "./access_publish.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

// registerPublishRoutes registers the publish flow called by the eoas CLI:
// request the upload URLs, push the files, seal the update, then rollback or
// republish. Each route declares which action it performs on its {BRANCH},
// which is what an API key's access rules are judged against.
export function registerPublishRoutes(
  r: MuxRouter,
  container: AppContainer,
): void {
  const appSubrouter = r.pathPrefix("/{APP_ID}").subrouter();
  appSubrouter.use(appResolverMiddleware(container.appRepo));

  const publish = new PublishGroup({
    router: appSubrouter,
    cliAuth: container.cliAuthService,
    apiKeyAccess: container.apiKeyAccessService,
  });

  publish.route(
    "POST",
    "/requestUploadUrl/{BRANCH}",
    container.uploadHandler.requestUploadUrlHandler,
    actionPublish,
  );
  publish.route(
    "POST",
    "/markUpdateAsUploaded/{BRANCH}",
    container.uploadHandler.markUpdateAsUploadedHandler,
    actionPublish,
  );
  publish.route(
    "POST",
    "/rollback/{BRANCH}",
    container.rollbackHandler.handleRollback,
    actionRollback,
  );
  publish.route(
    "POST",
    "/republish/{BRANCH}",
    container.republishHandler.handleRepublish,
    actionRollback,
  );

  // The local-bucket file upload names no branch in its path; the branch is
  // a claim of the signed token minted by the upload-url request above.
  publish.uploadTokenRoute(
    "PUT",
    "/uploadLocalFile",
    container.uploadHandler.requestUploadLocalFileHandler,
  );
}
