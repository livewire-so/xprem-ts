// Port of internal/handlers/dashboard/apps_handler.go.
//
// TODO(port): the app service and signing-key sentinel come from
// ../services_seam.ts until internal/services is integrated. The
// signing-key free functions (addSigningKey, retireSigningKey,
// signingKeyIds) are injected deps; without them the operations fail
// closed instead of pretending a key was added or retired.

import {
  AppDescriptor,
  KeysConfig,
  type AppConfig,
} from "../../../config/apps.ts";
import {
  appDescriptorJsonFields,
  keysConfigJsonFields,
  marshalAppConfig,
  marshalAppDescriptor,
} from "../../../config/apps.marshal.ts";
import { errKeyPairMismatch } from "../../crypto/crypto.ts";
import {
  computeGetAppCacheKey,
  computeGetAppsCacheKey,
} from "../../dashboard/dashboard.ts";
import { errJsonEOF, jsonDecode, jsonEncodeStringMap, jsonQuote } from "../../gostd/encoding_json.ts";
import { byteLength, utf8Bytes } from "../../gostd/strings.ts";
import { errUnknownSigningKey } from "../../keyStore/signing_keys.ts";
import {
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errNotSupportedInStatelessMode,
  errSigningKeysChanged,
} from "../../repository/errors.ts";
import { errorsAs, errorsIs } from "../../types/errors.ts";
import {
  ValidationError,
  isValidationError,
} from "../../validation/validation.ts";
import { renderError, renderJson, requireDashboardPrincipal } from "../errors.ts";
import {
  type DashboardPrincipal,
  type Handler,
  type RequestScope,
  type ServiceContext,
  cacheDelete,
  cacheGet,
  cacheSet,
  decodeJsonBody,
  jsonResponse,
  logPrintf,
  marshalSlice,
  maxApiBodyBytes,
  noContentResponse,
  serviceContext,
} from "../http_seam.ts";
import {
  type AppService,
  errNoOtherWorkingSigningKey,
} from "../services_seam.ts";
import { createAppResponse } from "./responses.ts";
import { marshalcreateAppResponse } from "./responses.marshal.ts";

// AppVisibilityFilter narrows the dashboard app list to what the
// requesting account may see. Injected from the wiring so this
// handler needs no enterprise import; null-safe for tests that build
// the handler directly. restricted=false means nothing is filtered
// (admin, community fallback); otherwise only the ids in visible are.
export type AppVisibilityFilter = (
  ctx: ServiceContext,
  principal: DashboardPrincipal | null,
) => Promise<{ restricted: boolean; visible: ReadonlyMap<string, boolean> }>;

export interface AppHandlerDeps {
  addSigningKey?: (
    service: AppService,
    ctx: ServiceContext,
    app: AppConfig,
    publicSecret: string,
    privateSecret: string,
  ) => Promise<string>;
  retireSigningKey?: (
    service: AppService,
    ctx: ServiceContext,
    app: AppConfig,
    keyId: string,
  ) => Promise<void>;
  signingKeyIds?: (app: AppConfig) => string[];
}

export class AppHandler {
  appService: AppService;
  // visibleApps filters the responses of the app listing; the cache
  // keeps the unfiltered list (keyed per app set, not per user), so
  // filtering always happens after the cache read. Null fails closed
  // (the listing 500s): the wiring always provides the filter, and
  // serving the unfiltered list on a wiring mistake would leak every
  // app to a restricted account. Go treats a nil filter as
  // unrestricted; deliberate hardening divergence.
  visibleApps: AppVisibilityFilter | null;
  deps: AppHandlerDeps;

  constructor(
    appService: AppService,
    visibleApps: AppVisibilityFilter | null,
    deps: AppHandlerDeps = {},
  ) {
    this.appService = appService;
    this.visibleApps = visibleApps;
    this.deps = deps;
  }

  // filterVisibleApps applies the visibility filter for this request.
  // A thrown error means the filter itself failed and the caller must
  // 500 rather than fall back to the unfiltered list.
  async filterVisibleApps(
    scope: RequestScope,
    apps: AppDescriptor[] | null,
  ): Promise<AppDescriptor[] | null> {
    if (this.visibleApps === null) {
      throw new Error("visibleApps seam is not wired");
    }
    const { restricted, visible } = await this.visibleApps(
      serviceContext(scope),
      scope.principal,
    );
    if (!restricted) {
      return apps;
    }
    const filtered: AppDescriptor[] = [];
    for (const app of apps ?? []) {
      if (visible.get(app.id) === true) {
        filtered.push(app);
      }
    }
    return filtered;
  }

  createAppHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let requestBody: { name: string; keysConfig: KeysConfig };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { name: "", keysConfig: new KeysConfig() },
          "struct",
          "struct",
          [
            { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
            {
              name: "keysConfig",
              decode: (d, t) => {
                t.keysConfig = d.readStruct(t.keysConfig, "KeysConfig", "config.KeysConfig", keysConfigJsonFields);
              },
            },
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
    if (requestBody.name === "") {
      return renderError(scope, 400, "Display name is empty");
    }
    let appId: string;
    try {
      appId = await this.appService.createApp(
        serviceContext(scope),
        requestBody.name,
        requestBody.keysConfig,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      const alreadyExistsErr = errorsAs(err, ErrResourceAlreadyExists);
      if (alreadyExistsErr !== null) {
        return renderError(scope, 409, alreadyExistsErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while creating the app.",
      );
    }

    const response = jsonResponse(
      201,
      marshalcreateAppResponse(new createAppResponse({ appId })),
      scope.responseHeaders,
    );
    await cacheDelete(scope, computeGetAppsCacheKey());
    return response;
  };

  getAppHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }
    const cacheKey = computeGetAppCacheKey(app.id);
    const cacheValue = await cacheGet(scope, cacheKey);
    if (cacheValue !== "") {
      return jsonResponse(200, cacheValue, scope.responseHeaders);
    }

    const presented = await this.appService.presentApp(
      serviceContext(scope),
      app,
    );
    const marshaled = marshalAppConfig(presented);
    const response = jsonResponse(200, marshaled, scope.responseHeaders);
    await cacheSet(scope, cacheKey, marshaled, 3600);
    return response;
  };

  deleteAppHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }
    try {
      await this.appService.deleteApp(serviceContext(scope), app);
    } catch (err) {
      const notFoundErr = errorsAs(err, ErrResourceNotFound);
      if (notFoundErr !== null) {
        return renderError(scope, 404, notFoundErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while deleting the app.",
      );
    }
    const response = noContentResponse(scope.responseHeaders);
    await cacheDelete(scope, computeGetAppCacheKey(app.id));
    await cacheDelete(scope, computeGetAppsCacheKey());
    return response;
  };

  getAppsHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const cacheKey = computeGetAppsCacheKey();
    // The cache holds the unfiltered list: entries are shared across
    // accounts, so per-user visibility is applied after the read,
    // never baked into the key or the cached value.
    let apps: AppDescriptor[] | null = null;
    const cachedValue = await cacheGet(scope, cacheKey);
    let cacheHit = false;
    if (cachedValue !== "") {
      try {
        apps = jsonDecode(utf8Bytes(cachedValue), (d) =>
          d.readSlice(null, "[]config.AppDescriptor", () => new AppDescriptor(), (d, cur) =>
            d.readStruct(cur, "AppDescriptor", "config.AppDescriptor", appDescriptorJsonFields)),
        );
        cacheHit = true;
      } catch {
        cacheHit = false;
      }
    }
    if (!cacheHit) {
      try {
        apps = await this.appService.getApps(serviceContext(scope));
      } catch {
        return renderError(
          scope,
          500,
          "An internal error occurred while fetching apps.",
        );
      }
      await cacheSet(
        scope,
        cacheKey,
        marshalSlice(apps, marshalAppDescriptor),
        3600,
      );
    }

    let visibleAppsList: AppDescriptor[] | null;
    try {
      visibleAppsList = await this.filterVisibleApps(scope, apps);
    } catch {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching apps.",
      );
    }
    return jsonResponse(
      200,
      marshalSlice(visibleAppsList, marshalAppDescriptor),
      scope.responseHeaders,
    );
  };

  updateAppNameHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }

    let requestBody: { name: string };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ name: "" }, "struct", "struct", [
          { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
        ]),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (requestBody.name === "") {
      return renderError(scope, 400, "Display name cannot be empty");
    }
    try {
      await this.appService.updateAppName(
        serviceContext(scope),
        app,
        requestBody.name,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while updating the app.",
      );
    }

    await cacheDelete(scope, computeGetAppsCacheKey());
    await cacheDelete(scope, computeGetAppCacheKey(app.id));
    return noContentResponse(scope.responseHeaders);
  };

  updateAppGitUrlHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }

    let requestBody: { gitUrl: string | null };
    try {
      requestBody = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct({ gitUrl: null as string | null }, "struct", "struct", [
          {
            name: "gitUrl",
            decode: (d, t) => {
              t.gitUrl = d.readPointer(t.gitUrl, () => "", (d, cur) =>
                d.readString(cur));
            },
          },
        ]),
      );
    } catch (err) {
      return renderError(
        scope,
        400,
        "Invalid request body: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (requestBody.gitUrl === null) {
      return renderError(scope, 400, "gitUrl is required");
    }
    try {
      await this.appService.updateAppGitUrl(
        serviceContext(scope),
        app,
        requestBody.gitUrl,
      );
    } catch (err) {
      const valErr = errorsAs(err, ValidationError);
      if (valErr !== null) {
        return renderError(scope, 400, valErr.message);
      }
      return renderError(
        scope,
        500,
        "An internal error occurred while updating the repository URL.",
      );
    }

    await cacheDelete(scope, computeGetAppCacheKey(app.id));
    return noContentResponse(scope.responseHeaders);
  };

  downloadAppCertificateHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }

    // /certificate has no KEY_ID: it serves the main certificate.
    let pemCertificateString: string;
    try {
      pemCertificateString = await this.appService.certificateFor(
        serviceContext(scope),
        app,
        scope.vars["KEY_ID"] ?? "",
      );
    } catch (err) {
      // A "latest" secret version can move after the app was created.
      if (errorsIs(err, errKeyPairMismatch)) {
        return renderError(
          scope,
          409,
          "The app's public key does not match its private key, so the certificate could not verify its updates. Check the secrets the app reads its keys from.",
        );
      }
      return renderSigningKeyError(scope, err);
    }

    const headers = new Headers(scope.responseHeaders);
    headers.set("Content-Type", "application/x-pem-file");
    headers.set(
      "Content-Disposition",
      'attachment; filename="certificate.pem"',
    );
    headers.set("Content-Length", String(byteLength(pemCertificateString)));
    headers.set("Cache-Control", "private, no-cache, no-store");
    return new Response(pemCertificateString, { status: 200, headers });
  };

  listSigningKeysHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }
    if (this.deps.signingKeyIds === undefined) {
      logPrintf(scope, "Signing key operation failed: %v", "signingKeyIds seam is not wired");
      return renderError(scope, 500, "Could not access the app signing keys.");
    }
    const signingKeyIds = this.deps.signingKeyIds;
    return renderJson(scope, 200, () =>
      marshalSlice(signingKeyIds(app), jsonQuote),
    );
  };

  addSigningKeyHandler: Handler = async (request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }
    let secrets = { publicSecret: "", privateSecret: "" };
    try {
      secrets = await decodeJsonBody(request, maxApiBodyBytes, (d) =>
        d.readStruct(
          { publicSecret: "", privateSecret: "" },
          "struct",
          "struct",
          [
            { name: "publicSecret", decode: (d, t) => { t.publicSecret = d.readString(t.publicSecret); } },
            { name: "privateSecret", decode: (d, t) => { t.privateSecret = d.readString(t.privateSecret); } },
          ],
        ),
      );
    } catch (err) {
      // A database app sends no body: its key is generated.
      if (!errorsIs(err, errJsonEOF)) {
        return renderError(scope, 400, "Invalid request body");
      }
    }
    let keyId: string;
    try {
      if (this.deps.addSigningKey === undefined) {
        throw new Error("addSigningKey seam is not wired");
      }
      keyId = await this.deps.addSigningKey(
        this.appService,
        serviceContext(scope),
        app,
        secrets.publicSecret,
        secrets.privateSecret,
      );
    } catch (err) {
      return renderSigningKeyError(scope, err);
    }
    await cacheDelete(scope, computeGetAppCacheKey(app.id));
    return renderJson(scope, 201, () => jsonEncodeStringMap([["keyId", keyId]]));
  };

  retireSigningKeyHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    const app = scope.app;
    if (app === null) {
      return renderError(scope, 500, "app not resolved for this route");
    }
    try {
      if (this.deps.retireSigningKey === undefined) {
        throw new Error("retireSigningKey seam is not wired");
      }
      await this.deps.retireSigningKey(
        this.appService,
        serviceContext(scope),
        app,
        scope.vars["KEY_ID"] ?? "",
      );
    } catch (err) {
      return renderSigningKeyError(scope, err);
    }
    await cacheDelete(scope, computeGetAppCacheKey(app.id));
    return noContentResponse(scope.responseHeaders);
  };
}

export function newAppHandler(
  appService: AppService,
  visibleApps: AppVisibilityFilter | null,
  deps: AppHandlerDeps = {},
): AppHandler {
  return new AppHandler(appService, visibleApps, deps);
}

export function renderSigningKeyError(
  scope: RequestScope,
  err: unknown,
): Response {
  const message = err instanceof Error ? err.message : String(err);
  if (isValidationError(err)) {
    return renderError(scope, 400, message);
  }
  if (errorsIs(err, errUnknownSigningKey)) {
    return renderError(scope, 404, message);
  }
  if (
    errorsIs(err, errSigningKeysChanged) ||
    errorsIs(err, errNoOtherWorkingSigningKey)
  ) {
    return renderError(scope, 409, message);
  }
  if (errorsIs(err, errNotSupportedInStatelessMode)) {
    return renderError(
      scope,
      400,
      "Signing keys can only be added or retired with the database control plane.",
    );
  }
  logPrintf(scope, "Signing key operation failed: %v", err);
  return renderError(scope, 500, "Could not access the app signing keys.");
}
