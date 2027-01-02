// Embedded dashboard assets: the composition root's default
// DashboardAssetsDeps on every runtime (cmd/api/compose.ts).
//
// The dashboard build is embedded at build time, not read from a
// filesystem path: scripts/porting/generate-dashboard-assets.mjs
// turns apps/dashboard/dist into dashboard_assets.generated.ts
// (gitignored, regenerated per build), and the static import below
// makes a missing generation step fail typecheck and boot closed
// instead of silently serving a dashboard-less deployment on the
// runtimes without a filesystem (Workers, Vercel, Supabase Edge).
// Node/Bun serve the identical bytes; there is no dist directory
// to keep in sync with the bundle.
//
// Decoding is lazy per file and cached at module level, so an
// isolate pays the base64 decode once per asset it actually serves
// (the index and the hashed bundle on first dashboard hit), never
// for assets nobody requests, and repeat hits are a Map lookup.
// Cached bytes are shared between requests: the handler copies
// before handing a body to Response and never mutates them.

import { base64UrlDecode } from "../gostd/encoding_base64.ts";
import { DASHBOARD_ASSETS_BASE64URL } from "./dashboard_assets.generated.ts";
import type { DashboardAssetsDeps } from "./routes_dashboard_assets.ts";

// The handler joins dashboardPath with the request's relative path
// and passes the joined string to readFile; this prefix is that
// join root, stripped back off here. It is a map key namespace,
// not a filesystem path.
const EMBEDDED_DASHBOARD_PATH = "embedded-dashboard";

const decodedCache = new Map<string, Uint8Array>();

export function embeddedDashboardAssets(): DashboardAssetsDeps {
  return {
    dashboardPath: EMBEDDED_DASHBOARD_PATH,
    readFile(path: string): Promise<Uint8Array | null> {
      const prefix = EMBEDDED_DASHBOARD_PATH + "/";
      if (!path.startsWith(prefix)) return Promise.resolve(null);
      const relative = path.slice(prefix.length);
      const cached = decodedCache.get(relative);
      if (cached !== undefined) return Promise.resolve(cached);
      const encoded = DASHBOARD_ASSETS_BASE64URL[relative];
      if (encoded === undefined) return Promise.resolve(null);
      const bytes = base64UrlDecode(encoded);
      decodedCache.set(relative, bytes);
      return Promise.resolve(bytes);
    },
  };
}
