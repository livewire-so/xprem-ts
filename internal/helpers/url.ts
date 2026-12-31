import { parseUrl } from "../gostd/net_url.ts";

export function isValidUrl(str: string): boolean {
  let parsedUrl;
  try {
    parsedUrl = parseUrl(str);
  } catch {
    return false;
  }
  // Ensure the URL has a scheme (http, https, etc.) and a host
  return parsedUrl.scheme !== "" && parsedUrl.host !== "";
}
