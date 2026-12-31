// Port of internal/router/routes_client.go.

import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

// registerClientRoutes registers the expo-updates protocol: a device polls
// /manifest to learn which update it should run, then fetches what that
// manifest points at from /assets. No authentication; the app id is the only
// claim a device makes.
//
// /branch_lists is not part of the expo-updates protocol: it is what a device
// on a branch-surfing channel reads to know which branches it may ask for.
export function registerClientRoutes(
  r: MuxRouter,
  container: AppContainer,
): void {
  r.handleFunc("/manifest", container.expoProtocolHandler.handleManifest)
    .methods("GET");
  r.handleFunc("/assets", container.expoProtocolHandler.handleAssets)
    .methods("GET");
  r.handleFunc("/branch_lists", container.branchListHandler.handleBranchList)
    .methods("GET");
}
