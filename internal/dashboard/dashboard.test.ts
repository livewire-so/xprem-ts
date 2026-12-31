import { test } from "node:test";
import assert from "node:assert/strict";
import { computeGetAppCacheKey, computeGetAppsCacheKey, computeGetRuntimeVersionsCacheKey, computeGetBranchesCacheKey, computeGetChannelsCacheKey, computeGetUpdateDetailsCacheKey, computeGetApiKeysCacheKey } from "./dashboard.ts";

test("dashboard cache keys", () => {
  const cases: [string, string][] = [
    [computeGetAppCacheKey("app"), "dashboard:development:app:app:request:getApp"],
    [computeGetAppsCacheKey(), "dashboard:development:request:getApps"],
    [computeGetRuntimeVersionsCacheKey("app", "branch"), "dashboard:development:app:request:getRuntimeVersions:branch"],
    [computeGetBranchesCacheKey("app"), "dashboard:development:app:request:getBranches"],
    [computeGetChannelsCacheKey("app"), "dashboard:development:app:request:getChannels"],
    [computeGetUpdateDetailsCacheKey("app", "branch", "runtime", "update"), "dashboard:development:app:request:getUpdateDetails:branch:runtime:update"],
    [computeGetApiKeysCacheKey("app"), "dashboard:development:app:request:getApiKeys"],
  ];
  for (const [actual, expected] of cases) assert.equal(actual, expected);
});
