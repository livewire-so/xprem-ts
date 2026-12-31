// Port of internal/mcptools/get_server_config.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { getEnv, isDbMode } from "../../config/config.ts";
import { resolvedType } from "../cdn/cdn.ts";
import { resolveCdnBaseUrl } from "../cdn/generic.ts";
import { maskSecret } from "../helpers/auth.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { version } from "../version/version.ts";
import { marshalGetServerConfigOutput } from "./get_server_config.marshal.ts";
import { principalFromRequest } from "./principal.ts";
import { noInputToolHandler, type Deps } from "./register.ts";

// GetServerConfigOutput mirrors what /api/settings shows every member, same
// masking included. Two dashboard fields are deliberately absent: APPS
// (get_apps already answers it) and EXPO_ACCOUNT_USERNAME (stateless only,
// and MCP requires the control plane).
export class GetServerConfigOutput {
  baseUrl = "";
  serverVersion = "";
  controlPlaneEnabled = false;
  cacheMode = "";
  redisHost = "";
  redisPort = "";
  redisSentinelAddrs = "";
  redisSentinelMasterName = "";
  storageMode = "";
  s3BucketName = "";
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
  // CdnType is the CDN the server actually resolved at boot, not the raw
  // variable.
  cdnType = "";
  cdnBaseUrl = "";
  ssoEnabled = false;

  constructor(init?: Partial<GetServerConfigOutput>) {
    Object.assign(this, init);
  }
}

export function getServerConfigHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
) => Promise<GetServerConfigOutput> {
  return async (ctx, req) => {
    const principal = principalFromRequest(req);
    if (principal === null) {
      throw new PortError("no authenticated account on this session");
    }
    return new GetServerConfigOutput({
      baseUrl: getEnv("BASE_URL"),
      serverVersion: version,
      controlPlaneEnabled: isDbMode(),
      cacheMode: getEnv("CACHE_MODE"),
      redisHost: getEnv("REDIS_HOST"),
      redisPort: getEnv("REDIS_PORT"),
      redisSentinelAddrs: getEnv("REDIS_SENTINEL_ADDRS"),
      redisSentinelMasterName: getEnv("REDIS_SENTINEL_MASTER_NAME"),
      storageMode: getEnv("STORAGE_MODE"),
      s3BucketName: getEnv("S3_BUCKET_NAME"),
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
      privateCloudfrontKeyB64: maskSecret(
        getEnv("PRIVATE_CLOUDFRONT_KEY_B64"),
      ),
      awssmCloudfrontPrivateKeySecretId: getEnv(
        "AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID",
      ),
      privateCloudfrontKeyPath: getEnv("PRIVATE_CLOUDFRONT_KEY_PATH"),
      prometheusEnabled: getEnv("PROMETHEUS_ENABLED"),
      cdnType: resolvedType(),
      cdnBaseUrl: resolveCdnBaseUrl(),
      // An unwired SSO decision reads as disabled, never enabled.
      ssoEnabled:
        typeof deps.ssoEnabled === "function" ? deps.ssoEnabled(ctx) : false,
    });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getServerConfigTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"Server configuration"},
  description:
    "This deployment's configuration, as the dashboard settings page shows it: base URL, server version, control plane, cache/redis, storage and buckets, CDN (resolved type and base URL), Prometheus, SSO. Key-like values are masked. Use get_apps for the app list.",
  inputSchema: {"type":"object","additionalProperties":false},
  name: "get_server_config",
  outputSchema: {"type":"object","properties":{"baseUrl":{"type":"string"},"serverVersion":{"type":"string"},"controlPlaneEnabled":{"type":"boolean"},"cacheMode":{"type":"string"},"redisHost":{"type":"string"},"redisPort":{"type":"string"},"redisSentinelAddrs":{"type":"string"},"redisSentinelMasterName":{"type":"string"},"storageMode":{"type":"string"},"s3BucketName":{"type":"string"},"gcsBucketName":{"type":"string"},"azureBlobContainerName":{"type":"string"},"azureStorageAccountName":{"type":"string"},"localBucketBasePath":{"type":"string"},"awsRegion":{"type":"string"},"awsBaseEndpoint":{"type":"string"},"awsS3ForcePathStyle":{"type":"string"},"awsAccessKeyId":{"type":"string"},"cloudfrontDomain":{"type":"string"},"cloudfrontKeyPairId":{"type":"string"},"privateCloudfrontKeyB64":{"type":"string"},"awssmCloudfrontPrivateKeySecretId":{"type":"string"},"privateCloudfrontKeyPath":{"type":"string"},"prometheusEnabled":{"type":"string"},"cdnType":{"type":"string"},"cdnBaseUrl":{"type":"string"},"ssoEnabled":{"type":"boolean"}},"required":["baseUrl","serverVersion","controlPlaneEnabled","storageMode","ssoEnabled"],"additionalProperties":false},
  title: "",
};

export function registerGetServerConfig(server: McpServer, deps: Deps): void {
  server.addTool(
    getServerConfigTool,
    noInputToolHandler(
      getServerConfigTool.inputSchema ?? {},
      getServerConfigTool.outputSchema ?? {},
      marshalGetServerConfigOutput,
      getServerConfigHandler(deps),
    ),
  );
}
