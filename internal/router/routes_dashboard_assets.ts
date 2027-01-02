// Port of internal/router/routes_dashboard_assets.go.
//
// os.Executable / os.Getwd / os.ReadFile / http.ServeFile are
// platform surface (PORTING.md section 15). The dashboard build is
// embedded at build time (dashboard_assets_embedded.ts) and the
// composition root supplies it through DashboardAssetsDeps on every
// runtime; the seam stays so tests and embedders can substitute
// another asset source. getDashboardPath below keeps Go's path
// derivation as a pure function of the injected
// executable/working-directory values for embedders serving from a
// dist directory. ServeFile's range and conditional-request handling
// is not reproduced: the reader seam returns whole files, so a Range
// request gets the full body (recorded divergence for the platform
// layer to close).

import { baseUrl, getEnv, publicHref } from "../../config/config.ts";
import { isDashboardEnabled } from "../dashboard/dashboard.ts";
import {
  filepathDir,
  filepathIsLocal,
  filepathJoin,
} from "../gostd/path_filepath.ts";
import {
  httpError,
  httpNotFound,
  type RequestScope,
} from "../middleware/http.ts";
import type { MuxRouter } from "./router.ts";
import type { AppContainer } from "./wire.ts";

export interface DashboardAssetsDeps {
  // dashutils.IsDashboardEnabled() when undefined.
  enabled?: boolean;
  dashboardPath: string;
  // readFile seam contract: a filesystem reader MUST resolve the
  // real path (symlinks included) and refuse anything whose real
  // path escapes dashboardPath, returning null. This handler checks
  // the lexical path only; a symlink inside dist pointing outside it
  // is invisible here, so a reader that opens the lexical path
  // directly reopens the traversal the lexical check closed. The
  // embedded reader has no filesystem to escape and answers from
  // its build-time map only. Null means "not served" for any reason
  // (missing, escaped, unreadable) and answers 404, never a
  // distinguishable error.
  readFile(path: string): Promise<Uint8Array | null>;
}

// Cache policy: Vite content-hashes built asset filenames
// (assets/index-<hash>.js), so a hashed name's bytes never change
// and browsers/CDNs may keep them for a year without revalidation.
// Everything else -- the SPA index, the dynamic env.js, unhashed
// files like the favicon -- is no-cache: stored but revalidated
// before reuse, so a redeploy's new index (and the hashed names it
// references) is picked up immediately. There is no ETag/Last-
// Modified on these responses, so revalidation refetches; that is
// the deliberate cost of never serving a stale index.
export const HASHED_ASSET_CACHE_CONTROL =
  "public, max-age=31536000, immutable";
export const DASHBOARD_NO_CACHE = "no-cache";

// Vite/Rollup content hash: "-<8 base64url chars>" before the
// extension (index-BdJ-kf0O.js, inter-latin-...-B-_oQOMI.woff2).
const HASHED_ASSET_NAME = /-[A-Za-z0-9_-]{8}\.[^.]+$/;

export function isHashedAssetPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return HASHED_ASSET_NAME.test(name);
}

export function getDashboardPath(
  executablePath: string,
  workingDir: string,
): string {
  const exeDir = filepathDir(executablePath);
  if (
    executablePath.includes("/var/folders/") ||
    executablePath.includes("Temp")
  ) {
    return filepathJoin(workingDir, "apps", "dashboard", "dist");
  }
  return filepathJoin(exeDir, "apps", "dashboard", "dist");
}

// registerDashboardAssets serves the dashboard's static build. Anything that
// is not a known static extension falls back to index.html so client-side
// routing works on a hard refresh. No authentication: the compiled front-end
// is public by nature and holds no session of its own.
export function registerDashboardAssets(
  r: MuxRouter,
  container: AppContainer,
): void {
  const deps = container.dashboardAssets;
  const dashboardPath = deps.dashboardPath;

  if (!(deps.enabled ?? isDashboardEnabled())) {
    return;
  }
  if (getEnv("DASHBOARD_ROOT_REDIRECT") === "true") {
    // 302 and not 301: a permanent redirect on "/" would be cached by browsers
    // even after the dashboard is disabled or the root gains a real purpose.
    r.path("/")
      .methods("GET")
      .handlerFunc(async (request: Request): Promise<Response> =>
        goRedirect(request, publicHref("/dashboard/"), 302),
      );
  }
  r.pathPrefix("/dashboard").handler(
    async (request: Request, scope: RequestScope): Promise<Response> => {
      // The prefix matcher is a string prefix, so /dashboardfoo
      // reaches here; it is not the dashboard. Go serves the SPA (or
      // a sliced filename) for it -- refusing is a deliberate
      // hardening divergence, and it also keeps a future /dashboard*
      // route from being shadowed by asset serving.
      if (
        scope.path !== "/dashboard" &&
        !scope.path.startsWith("/dashboard/")
      ) {
        return httpNotFound();
      }
      // Static assets are read-only. Go's handler answers any
      // method; refusing writes is a deliberate hardening divergence
      // (a POST here previously returned index.html with 200).
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405 });
      }
      if (scope.path === "/dashboard/env.js") {
        let base = baseUrl();
        if (base === "") {
          base = "http://localhost:3000";
        }
        // Go json.Marshal of a map: keys sorted.
        const env = JSON.stringify({
          DASHBOARD_BASENAME: publicHref("/dashboard"),
          VITE_OTA_API_URL: base,
        });
        return new Response(`window.env = ${env};`, {
          status: 200,
          headers: {
            "Content-Type": "application/javascript",
            "Cache-Control": DASHBOARD_NO_CACHE,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (scope.path === "/dashboard") {
        let target = publicHref("/dashboard/");
        if (scope.rawQuery !== "") {
          target += "?" + scope.rawQuery;
        }
        return goRedirect(request, target, 301);
      }
      const staticExtensions = [
        ".css",
        ".js",
        ".svg",
        ".png",
        ".json",
        ".ico",
        ".woff2",
      ];
      for (const ext of staticExtensions) {
        if (scope.path.length > ext.length && scope.path.endsWith(ext)) {
          const relative = scope.path.slice("/dashboard/".length);
          // Backslash is a separator on Windows and a filename
          // character elsewhere; a segment carrying one is never a
          // built asset name, so refuse rather than let the reader
          // seam's platform decide whether "..\\" traverses. NUL
          // likewise never names a file.
          if (
            relative.includes("\\") ||
            relative.includes("\0") ||
            !filepathIsLocal(relative)
          ) {
            return httpError("Forbidden", 403);
          }
          const filePath = filepathJoin(dashboardPath, relative);
          // Go checks strings.HasPrefix(filePath, dashboardPath); the
          // port additionally requires a separator boundary so a sibling
          // directory sharing the prefix cannot be served (stricter,
          // recorded divergence).
          if (
            filePath !== dashboardPath &&
            !filePath.startsWith(dashboardPath + "/")
          ) {
            return httpError("Forbidden", 403);
          }
          const body = await deps.readFile(filePath);
          if (body === null) return httpNotFound();
          return new Response(new Uint8Array(body).buffer, {
            status: 200,
            headers: {
              "Content-Type": contentTypeForExtension(ext),
              "Cache-Control": isHashedAssetPath(relative)
                ? HASHED_ASSET_CACHE_CONTROL
                : DASHBOARD_NO_CACHE,
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
      }
      return serveIndexWithBaseHref(
        deps,
        filepathJoin(dashboardPath, "index.html"),
      );
    },
  );
}

// serveIndexWithBaseHref serves the SPA entry point with a <base href> naming
// the dashboard's public mount. The build references its assets with relative
// paths, so this tag is what keeps them resolving on deep-route refreshes.
export async function serveIndexWithBaseHref(
  deps: DashboardAssetsDeps,
  indexPath: string,
): Promise<Response> {
  const body = await deps.readFile(indexPath);
  if (body === null) {
    return httpNotFound();
  }
  // EscapeString: the href lands inside an HTML attribute and BASE_URL is
  // operator input.
  const href = htmlEscapeString(publicHref("/dashboard") + "/");
  const text = new TextDecoder("utf-8", { fatal: false }).decode(body);
  const replaced = text.replace("<head>", `<head><base href="${href}">`);
  // The SPA holds session tokens in localStorage and hosts the OAuth
  // consent screen, so the index must never be framed (clickjacking
  // an approval) and must not leak its URL (which can carry OAuth
  // request parameters) through Referer. frame-ancestors is the only
  // CSP directive set here: a fuller policy needs the deployment's
  // API origin and is an operator/proxy decision, recorded in
  // docs/porting/stage10-review-residuals.md.
  return new Response(replaced, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": DASHBOARD_NO_CACHE,
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

// html.EscapeString.
export function htmlEscapeString(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&#34;")
    .replaceAll("'", "&#39;");
}

// http.Redirect: Location plus, for GET, the small HTML body Go writes.
export function goRedirect(
  request: Request,
  target: string,
  status: number,
): Response {
  const headers: Record<string, string> = { Location: target };
  let body: string | null = null;
  if (request.method === "GET") {
    headers["Content-Type"] = "text/html; charset=utf-8";
    const text =
      status === 301 ? "Moved Permanently" : status === 302 ? "Found" : "";
    body = `<a href="${htmlEscapeString(target)}">${text}</a>.\n`;
  }
  return new Response(body ?? undefined, { status, headers });
}

// mime.TypeByExtension for the static set Go serves (http.ServeFile).
function contentTypeForExtension(ext: string): string {
  switch (ext) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".json":
      return "application/json";
    case ".ico":
      return "image/vnd.microsoft.icon";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}

