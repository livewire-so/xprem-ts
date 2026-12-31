// Port of internal/handlers/dashboard/settings_handler.go.

import type { AppDescriptor } from "../../../config/apps.ts";
import {
  getEnv,
  isBundleDiffingEnabled,
  isDbMode,
  isSourcemapUploadEnabled,
} from "../../../config/config.ts";
import { resolvedType } from "../../cdn/cdn.ts";
import { resolveCdnBaseUrl } from "../../cdn/generic.ts";
import { maskSecret } from "../../helpers/auth.ts";
import { fetchSelfUsername } from "../../providers/expo/expo.ts";
import { version } from "../../version/version.ts";
import { renderError, requireDashboardPrincipal } from "../errors.ts";
import {
  type Handler,
  jsonResponse,
  serviceContext,
} from "../../middleware/http.ts";
import { AppService } from "../../services/app_service.ts";
import type { ServiceContext } from "../../services/request_context.ts";
import { marshalSettingsEnv } from "./settings_handler.marshal.ts";
import type { AppVisibilityFilter } from "./apps_handler.ts";

export class SettingsHandler {
  appService: AppService;
  // ssoEnabled reports whether enterprise SSO is currently active;
  // injected from the wiring so this handler needs no enterprise
  // import. Null-safe for tests that build the handler directly.
  ssoEnabled: ((ctx: ServiceContext) => boolean) | null;
  // visibleApps filters the embedded app list the same way the app
  // listing endpoint does; same injection story, and null fails
  // closed the same way instead of embedding every app.
  visibleApps: AppVisibilityFilter | null;

  constructor(
    appService: AppService,
    ssoEnabled: ((ctx: ServiceContext) => boolean) | null,
    visibleApps: AppVisibilityFilter | null,
  ) {
    this.appService = appService;
    this.ssoEnabled = ssoEnabled;
    this.visibleApps = visibleApps;
  }

  getSettingsHandler: Handler = async (_request, scope) => {
    const denied = requireDashboardPrincipal(scope);
    if (denied !== null) return denied;
    let apps: AppDescriptor[] | null;
    try {
      apps = await this.appService.getApps(serviceContext(scope));
    } catch {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching app settings",
      );
    }
    // A nil slice stays nil (APPS renders null, as Go marshals it);
    // only the reads below must not crash on it.
    let expoAccountUsername = "";
    if (!isDbMode() && apps !== null && apps.length > 0) {
      expoAccountUsername = await fetchSelfUsername(apps[0].id);
    }
    // Filter after the stateless expo lookup above: that one needs any
    // app id and only runs without a control plane, where nothing is
    // ever filtered.
    if (this.visibleApps === null) {
      return renderError(
        scope,
        500,
        "An internal error occurred while fetching app settings",
      );
    }
    {
      let restricted: boolean;
      let visible: ReadonlyMap<string, boolean>;
      try {
        ({ restricted, visible } = await this.visibleApps(
          serviceContext(scope),
          scope.principal,
        ));
      } catch {
        return renderError(
          scope,
          500,
          "An internal error occurred while fetching app settings",
        );
      }
      if (restricted) {
        apps = (apps ?? []).filter((app) => visible.get(app.id) === true);
      }
    }
    const settings = new SettingsEnv({
      baseUrl: getEnv("BASE_URL"),
      serverVersion: version,
      controlPlaneEnabled: isDbMode(),
      bundleDiffing: isBundleDiffingEnabled(),
      uploadSourcemaps: isSourcemapUploadEnabled(),
      cacheMode: getEnv("CACHE_MODE"),
      redisHost: getEnv("REDIS_HOST"),
      redisPort: getEnv("REDIS_PORT"),
      redisSentinelAddrs: getEnv("REDIS_SENTINEL_ADDRS"),
      redisSentinelMasterName: getEnv("REDIS_SENTINEL_MASTER_NAME"),
      storageMode: getEnv("STORAGE_MODE"),
      s3BucketName: getEnv("S3_BUCKET_NAME"),
      cdnBaseUrl: resolveCdnBaseUrl(),
      gcsBucketName: getEnv("GCS_BUCKET_NAME"),
      azureBlobContainerName: getEnv("AZURE_BLOB_CONTAINER_NAME"),
      azureStorageAccountName: getEnv("AZURE_STORAGE_ACCOUNT_NAME"),
      localBucketBasePath: getEnv("LOCAL_BUCKET_BASE_PATH"),
      awsRegion: getEnv("AWS_REGION"),
      awsBaseEndpoint: getEnv("AWS_BASE_ENDPOINT"),
      awsS3ForcePathStyle: getEnv("AWS_S3_FORCE_PATH_STYLE"),
      awsAccessKeyId: maskSecret(getEnv("AWS_ACCESS_KEY_ID")),
      cloudfrontDomain: getEnv("CLOUDFRONT_DOMAIN"),
      cloudfrontKeyPairId: maskSecret(getEnv("CLOUDFRONT_KEY_PAIR_ID")),
      privateCloudfrontKeyB64: maskSecret(getEnv("PRIVATE_CLOUDFRONT_KEY_B64")),
      awssmCloudfrontPrivateKeySecretId: getEnv(
        "AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID",
      ),
      privateCloudfrontKeyPath: getEnv("PRIVATE_CLOUDFRONT_KEY_PATH"),
      prometheusEnabled: getEnv("PROMETHEUS_ENABLED"),
      cdnType: resolvedType(),
      expoAccountUsername,
      ssoEnabled:
        this.ssoEnabled !== null && this.ssoEnabled(serviceContext(scope)),
      apps,
    });
    return jsonResponse(
      200,
      marshalSettingsEnv(settings),
      scope.responseHeaders,
    );
  };
}

export function newSettingsHandler(
  appService: AppService,
  ssoEnabled: ((ctx: ServiceContext) => boolean) | null,
  visibleApps: AppVisibilityFilter | null,
): SettingsHandler {
  return new SettingsHandler(appService, ssoEnabled, visibleApps);
}

export class SettingsEnv {
  baseUrl = "";
  serverVersion = "";
  controlPlaneEnabled = false;
  bundleDiffing = false;
  uploadSourcemaps = false;
  cacheMode = "";
  redisHost = "";
  redisPort = "";
  redisSentinelAddrs = "";
  redisSentinelMasterName = "";
  storageMode = "";
  s3BucketName = "";
  // cdnBaseUrl is the resolved generic CDN base URL, whether it was
  // configured through CDN_BASE_URL or the deprecated S3_CDN_PREFIX.
  cdnBaseUrl = "";
  gcsBucketName = "";
  azureBlobContainerName = "";
  azureStorageAccountName = "";
  localBucketBasePath = "";
  awsRegion = "";
  awsBaseEndpoint = "";
  awsS3ForcePathStyle = "";
  awsAccessKeyId = "";
  cloudfrontDomain = "";
  cloudfrontKeyPairId = "";
  privateCloudfrontKeyB64 = "";
  awssmCloudfrontPrivateKeySecretId = "";
  privateCloudfrontKeyPath = "";
  prometheusEnabled = "";
  // cdnType is the CDN the server actually resolved at boot
  // ("cloudfront", "gcs-direct", "s3-direct", "azure-direct",
  // "generic" or "" when assets are served directly), so the
  // dashboard can display the effective setup instead of making the
  // user re-derive it from raw variables.
  cdnType = "";
  // expoAccountUsername is the Expo account behind the configured
  // access token. Only resolved in stateless mode (single app, single
  // token) and best-effort: empty when the token is missing or
  // invalid.
  expoAccountUsername = "";
  // ssoEnabled reports whether enterprise SSO is active right now
  // (configured, enabled and licensed), so the dashboard can adapt the
  // account-management UI. Not an env var: the config lives in the
  // database.
  ssoEnabled = false;
  // apps lists the configured apps, the single flat-env app in
  // stateless mode, or every app in the database in control-plane
  // mode. Each entry carries just the id and optional display name;
  // tokens and keys are never surfaced here because this endpoint is
  // read by the dashboard UI.
  apps: AppDescriptor[] | null = null;

  constructor(init?: Partial<SettingsEnv>) {
    Object.assign(this, init);
  }
}
