// Port of internal/router/routes_infra.go.

import { getEnv } from "../../config/config.ts";
import { prometheusHandler } from "../metrics/metrics.ts";
import { healthCheck, type MuxRouter } from "./router.ts";

// registerInfraRoutes registers the operational surface for the orchestrator
// and the metrics scraper. No authentication. /metrics is only registered
// when PROMETHEUS_ENABLED is set.
export function registerInfraRoutes(r: MuxRouter): void {
  if (getEnv("PROMETHEUS_ENABLED") === "true") {
    const handler = prometheusHandler();
    r.handleFunc("/metrics", async (request) => handler(request))
      .methods("GET");
  }

  r.handleFunc("/hc", healthCheck()).methods("GET");
  r.handleFunc("/ready", healthCheck()).methods("GET");
}
