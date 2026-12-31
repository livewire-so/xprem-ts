import { getEnv } from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import { version } from "../version/version.ts";

export function isDashboardEnabled(): boolean {
  return getEnv("USE_DASHBOARD") === "true";
}

// Dashboard cache keys must include the appId so entries from one app aren't
// served to another within the TTL (multi-tenant cache bleeding).
export function computeGetAppCacheKey(appId: string): string {
  return sprintf("dashboard:%s:app:%s:request:getApp", version, appId);
}
export function computeGetAppsCacheKey(): string {
  return sprintf("dashboard:%s:request:getApps", version);
}
export function computeGetRuntimeVersionsCacheKey(appId: string, branch: string): string {
  return sprintf("dashboard:%s:%s:request:getRuntimeVersions:%s", version, appId, branch);
}
export function computeGetBranchesCacheKey(appId: string): string {
  return sprintf("dashboard:%s:%s:request:getBranches", version, appId);
}
export function computeGetChannelsCacheKey(appId: string): string {
  return sprintf("dashboard:%s:%s:request:getChannels", version, appId);
}
export function computeGetUpdateDetailsCacheKey(appId: string, branch: string, runtimeVersion: string, updateId: string): string {
  return sprintf("dashboard:%s:%s:request:getUpdateDetails:%s:%s:%s", version, appId, branch, runtimeVersion, updateId);
}
export function computeGetApiKeysCacheKey(appId: string): string {
  return sprintf("dashboard:%s:%s:request:getApiKeys", version, appId);
}
