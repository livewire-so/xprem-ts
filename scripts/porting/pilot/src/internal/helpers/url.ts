import { parseGoUrl } from "../../stubs/go_stdlib.ts";

export function isValidUrl(str: string): boolean {
  let parsedUrl;
  try {
    parsedUrl = parseGoUrl(str);
  } catch {
    return false;
  }
  // Ensure the URL has a scheme (http, https, etc.) and a host
  return parsedUrl.scheme !== "" && parsedUrl.host !== "";
}
