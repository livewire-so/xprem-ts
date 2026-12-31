// Port of internal/services/prewarm.go. Go's goroutine + recover
// becomes a returned promise whose rejection is logged, never
// propagated: callers fire and forget.

import type { Platform } from "../types/types.ts";
import { backgroundContext, logPrintf } from "./request_context.ts";
import type { UpdateService } from "./update_service.ts";

// preWarmManifestCache populates the manifest cache layers for the
// given appId/branch/runtimeVersion/platform combination. It is
// intended to be called in the background after markUpdateAsChecked
// so the first client request hits warm caches instead of rebuilding
// everything from scratch.
export async function preWarmManifestCache(
  updateService: UpdateService,
  appId: string,
  branch: string,
  runtimeVersion: string,
  platform: Platform,
): Promise<void> {
  try {
    const ctx = backgroundContext();
    let latestUpdate;
    try {
      latestUpdate = await updateService.getLatestUpdate(
        ctx,
        appId,
        branch,
        runtimeVersion,
        platform,
      );
    } catch (err) {
      logPrintf(
        "[PreWarm] error getting latest update for app=%s branch=%s rv=%s platform=%s: %v",
        appId,
        branch,
        runtimeVersion,
        platform,
        err,
      );
      return;
    }
    if (latestUpdate === null) {
      return;
    }
    try {
      await updateService.cachedManifestResponse(ctx, latestUpdate, platform);
    } catch (err) {
      logPrintf(
        "[PreWarm] error composing manifest for update=%s platform=%s: %v",
        latestUpdate.updateId,
        platform,
        err,
      );
      return;
    }
    logPrintf(
      "[PreWarm] successfully pre-warmed cache for branch=%s rv=%s platform=%s",
      branch,
      runtimeVersion,
      platform,
    );
  } catch (err) {
    logPrintf(
      "[PreWarm] panic recovered for app=%s branch=%s rv=%s platform=%s: %v",
      appId,
      branch,
      runtimeVersion,
      platform,
      err,
    );
  }
}

// preWarmControlManifest composes the manifest of the control update
// behind an active per-update rollout. The manifest cache is per
// updateId, so warming only the rollout update would leave the first
// out-of-bucket client to recompose the control's. No-op when the
// latest update carries no active rollout or no control.
export async function preWarmControlManifest(
  updateService: UpdateService,
  appId: string,
  branch: string,
  runtimeVersion: string,
  platform: Platform,
): Promise<void> {
  try {
    const ctx = backgroundContext();
    let envelope;
    try {
      envelope = await updateService.getLatestUpdateEnvelope(
        ctx,
        appId,
        branch,
        runtimeVersion,
        platform,
      );
    } catch (err) {
      logPrintf(
        "[PreWarm] error getting latest update envelope for app=%s branch=%s rv=%s platform=%s: %v",
        appId,
        branch,
        runtimeVersion,
        platform,
        err,
      );
      return;
    }
    if (envelope === null || envelope.rolloutPercentage === null || envelope.control === null) {
      return;
    }
    try {
      await updateService.cachedManifestResponse(ctx, envelope.control, platform);
    } catch (err) {
      logPrintf(
        "[PreWarm] error composing manifest for control update=%s platform=%s: %v",
        envelope.control.updateId,
        platform,
        err,
      );
      return;
    }
    logPrintf(
      "[PreWarm] successfully pre-warmed control manifest for branch=%s rv=%s platform=%s",
      branch,
      runtimeVersion,
      platform,
    );
  } catch (err) {
    logPrintf(
      "[PreWarm] panic recovered for control app=%s branch=%s rv=%s platform=%s: %v",
      appId,
      branch,
      runtimeVersion,
      platform,
      err,
    );
  }
}
