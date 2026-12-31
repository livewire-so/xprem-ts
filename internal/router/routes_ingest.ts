// Port of internal/router/routes_ingest.go.
//
// Clean-room ee boundary: ee/observe's CachedAppResolverMiddleware and
// IngestLimitMiddleware were not read; only their MIT call-site shapes are
// reproduced as the ObserveMiddlewareSeams the composition root injects.
// The wire.ts default refuses ingestion (501) rather than accepting
// telemetry it cannot judge (PORTING.md section 12).

import {
  observeIngestLimitPerApp,
  observeIngestLimitPerIp,
} from "../../config/config.ts";
import type { AppRepository } from "../middleware/app_middleware.ts";
import { newReadDeadlineMiddleware } from "../middleware/read_deadline_middleware.ts";
import type { MiddlewareFunc } from "../middleware/http.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

export interface ObserveMiddlewareSeams {
  cachedAppResolverMiddleware(appRepo: AppRepository): MiddlewareFunc;
  ingestLimitMiddleware(perIp: bigint, perApp: bigint): MiddlewareFunc;
}

// ingestReadDeadline bounds how long a batch may take to arrive.
export const ingestReadDeadlineNs = 30n * 1_000_000_000n;

// registerIngestRoutes registers expo-observe ingestion (ee/observe), called
// by the SDK running inside every installed app. No authentication: an app id
// is the only claim a device makes; the PROJECT_ID path segment is ignored.
export function registerIngestRoutes(
  r: MuxRouter,
  container: AppContainer,
): void {
  const observeSubrouter = r.pathPrefix("/observe/{APP_ID}").subrouter();
  observeSubrouter.use(
    container.observeMiddleware.cachedAppResolverMiddleware(container.appRepo),
  );
  observeSubrouter.use(
    container.observeMiddleware.ingestLimitMiddleware(
      observeIngestLimitPerIp(),
      observeIngestLimitPerApp(),
    ),
  );
  observeSubrouter.use(newReadDeadlineMiddleware(ingestReadDeadlineNs));
  observeSubrouter
    .handleFunc("/{PROJECT_ID}/v1/logs", container.observeIngestHandler.handleLogs)
    .methods("POST");
  observeSubrouter
    .handleFunc(
      "/{PROJECT_ID}/v1/metrics",
      container.observeIngestHandler.handleMetrics,
    )
    .methods("POST");
}
