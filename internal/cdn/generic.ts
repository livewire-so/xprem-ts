// Port of internal/cdn/generic.go.

import { configLogger, getEnv } from "../../config/config.ts";
import { parseUrl, pathUnescape, urlString, type Url } from "../gostd/net_url.ts";
import { pathJoin } from "../gostd/path.ts";
import { trimSuffix, utf8Bytes } from "../gostd/strings.ts";
import { bucketKeys, type CDN } from "./cdn.ts";

let s3CdnPrefixDeprecationLogged = false;

export function resetGenericCdnForTest(): void {
  s3CdnPrefixDeprecationLogged = false;
}

// resolveCdnBaseUrl returns the base URL of the CDN fronting the
// storage bucket. It reads CDN_BASE_URL first and falls back to the
// legacy S3_CDN_PREFIX env var, which predates non-S3 storage
// backends.
export function resolveCdnBaseUrl(): string {
  let baseUrl = getEnv("CDN_BASE_URL");
  if (baseUrl === "") {
    // TODO: remove S3_CDN_PREFIX backward-compat once users migrated
    // to CDN_BASE_URL
    baseUrl = getEnv("S3_CDN_PREFIX");
    if (baseUrl !== "" && !s3CdnPrefixDeprecationLogged) {
      s3CdnPrefixDeprecationLogged = true;
      configLogger().printf(
        "%s",
        "WARNING: S3_CDN_PREFIX is deprecated and will be removed in a future release; use CDN_BASE_URL instead",
      );
    }
  }
  return baseUrl;
}

// escapePathMode is Go's encodePath: unreserved plus the sub-delims
// and path punctuation stay literal.
function escapePathMode(path: string): string {
  let out = "";
  for (const b of utf8Bytes(path)) {
    const ch = String.fromCharCode(b);
    const literal =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      "-_.~!$&'()*+,;=:@/".includes(ch);
    out += literal
      ? ch
      : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function escapedPath(url: Url): string {
  return url.rawPath !== "" ? url.rawPath : escapePathMode(url.path);
}

// joinPath is net/url.JoinPath: the elements join the base's escaped
// path with path.Join cleaning (dot segments resolve, duplicate
// slashes collapse), a trailing slash on the last element survives,
// and query/fragment/userinfo carry over. Elements are treated as
// escaped segments: "%2F" stays an escaped slash while a literal
// space is encoded on output. Recorded placement: gostd net_url does
// not carry JoinPath (D-20 surface is gostd-owner territory) and cdn
// is its only caller, so the implementation lives here permanently
// rather than growing the gostd surface for one call site; golden
// cases in cdn.test.ts were produced by the Go original.
export function joinPath(base: string, ...elem: string[]): string {
  const url = parseUrl(base);
  if (elem.length > 0) {
    const basePath = escapedPath(url);
    let joined =
      url.host !== ""
        ? pathJoin("/", basePath, ...elem)
        : pathJoin(basePath, ...elem);
    if (joined === "/" && basePath === "" && !elem[elem.length - 1].endsWith("/")) {
      // Joining only dot segments onto a bare host yields the bare
      // host, not the root path.
      joined = "";
    }
    if (
      elem[elem.length - 1].endsWith("/") &&
      joined !== "" &&
      !joined.endsWith("/")
    ) {
      joined += "/";
    }
    // setPath: decode for Path, keep the joined form as RawPath
    // only when it is a valid escaped spelling of it.
    url.path = pathUnescape(joined);
    url.rawPath = /^[A-Za-z0-9\-_.~!$&'()*+,;=:@/%]*$/.test(joined)
      ? joined
      : "";
  }
  return urlString(url);
}

export class GenericCDN implements CDN {
  // A generic CDN serves the bucket's objects from a base URL, so it
  // needs a storage backend whose objects are reachable over HTTP
  // behind that URL. Cloud backends qualify; local storage has no
  // object URLs a CDN could use as origin.
  isCdnAvailable(): boolean {
    if (resolveCdnBaseUrl() === "") {
      return false;
    }
    switch (getEnv("STORAGE_MODE")) {
      case "s3":
        return getEnv("S3_BUCKET_NAME") !== "";
      case "gcs":
        return getEnv("GCS_BUCKET_NAME") !== "";
      case "azure":
        return getEnv("AZURE_BLOB_CONTAINER_NAME") !== "";
      default:
        return false;
    }
  }

  async computeRedirectionUrlForAsset(
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    asset: string,
  ): Promise<string> {
    const baseUrl = resolveCdnBaseUrl();
    const keyPrefix = trimSuffix(bucketKeys().resolveKeyPrefix(), "/");
    let elems = [appId, branch, runtimeVersion, updateId, asset];
    if (keyPrefix !== "") {
      elems = [keyPrefix, ...elems];
    }
    return joinPath(baseUrl, ...elems);
  }

  async computeRedirectionUrlForBlob(
    appId: string,
    hash: string,
  ): Promise<string> {
    return this.objectUrl(bucketKeys().blobObjectKey(appId, hash));
  }

  async computeRedirectionUrlForPatch(
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<string> {
    return this.objectUrl(
      bucketKeys().bsDiffObjectKey(
        appId,
        branch,
        targetUpdateUUID,
        sourceUpdateUUID,
      ),
    );
  }

  private objectUrl(key: string): string {
    const baseUrl = resolveCdnBaseUrl();
    const keyPrefix = trimSuffix(bucketKeys().resolveKeyPrefix(), "/");
    let elems = [key];
    if (keyPrefix !== "") {
      elems = [keyPrefix, ...elems];
    }
    return joinPath(baseUrl, ...elems);
  }
}
