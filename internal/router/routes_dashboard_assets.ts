// Port of internal/router/routes_dashboard_assets.go.
//
// TODO(port): os.Executable / os.Getwd / os.ReadFile / http.ServeFile are
// platform surface (PORTING.md section 15). The composition root injects
// the dashboard dist path and a file reader through DashboardAssetsDeps;
// getDashboardPath below keeps Go's path derivation as a pure function of
// the injected executable/working-directory values. ServeFile's range and
// conditional-request handling is not reproduced: the reader seam returns
// whole files, so a Range request gets the full body (recorded divergence
// for the platform layer to close).

import { baseUrl, getEnv, publicHref } from "../../config/config.ts";
import { isDashboardEnabled } from "../dashboard/dashboard.ts";
import { filepathDir, filepathJoin } from "../gostd/path_filepath.ts";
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
  readFile(path: string): Promise<Uint8Array | null>;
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
          headers: { "Content-Type": "application/javascript" },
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
          const filePath = filepathJoin(
            dashboardPath,
            scope.path.slice("/dashboard/".length),
          );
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
            headers: { "Content-Type": contentTypeForExtension(ext) },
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
  return new Response(replaced, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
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

