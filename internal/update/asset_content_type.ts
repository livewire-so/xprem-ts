// Port of internal/update/asset_content_type.go.
//
// Go's mime.TypeByExtension consults a builtin table plus the host's
// MIME database; the package init pins .ttf/.otf because fonts are
// absent from the builtin table and the result otherwise depends on
// the host. The port has no host database on any runtime, so the
// table below is Go's builtin table plus the init-pinned fonts and
// the asset-common types a Linux host database supplies (woff/woff2,
// heic/heif, aac, mov, md, yaml/yml, toml, and the media/document/
// model types pinned from a Debian /etc/mime.types snapshot via
// Go's mime.TypeByExtension: m4v, 3gp, jxl, cur, mkv, avi, wmv,
// mpg/mpeg, mid/midi, tga, psd, glb/gltf, stl, epub, odt/ods/odp,
// atom/rss, vcf, kml/kmz, markdown). Any other extension a host
// database might have named falls through to octet-stream
// deterministically; that is a recorded divergence from a Go
// deployment on a host with a fuller MIME database. Host-accident
// mappings are deliberately not pinned (.ts as
// text/vnd.trolltech.linguist, .py/.sh script types, .log): an
// Expo asset with such an extension is announced octet-stream here
// where a Go host with mime.types would name the accident. Types
// the snapshot host did not name (.eot, .weba, .ipa, .usdz, .fbx)
// likewise stay octet-stream, matching that host.

import { toLower, trimPrefix } from "../gostd/strings.ts";

const builtinTypesLower = new Map<string, string>([
  [".ai", "application/postscript"],
  [".apk", "application/vnd.android.package-archive"],
  [".apng", "image/apng"],
  [".avif", "image/avif"],
  [".bin", "application/octet-stream"],
  [".bmp", "image/bmp"],
  [".com", "application/octet-stream"],
  [".css", "text/css; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".ehtml", "text/html; charset=utf-8"],
  [".eml", "message/rfc822"],
  [".eps", "application/postscript"],
  [".exe", "application/octet-stream"],
  [".flac", "audio/flac"],
  [".gif", "image/gif"],
  [".gz", "application/gzip"],
  [".htm", "text/html; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/vnd.microsoft.icon"],
  [".ics", "text/calendar; charset=utf-8"],
  [".jfif", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".m4a", "audio/mp4"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".oga", "audio/ogg"],
  [".ogg", "audio/ogg"],
  [".ogv", "video/ogg"],
  [".opus", "audio/ogg"],
  [".pdf", "application/pdf"],
  [".pjp", "image/jpeg"],
  [".pjpeg", "image/jpeg"],
  [".png", "image/png"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".ps", "application/postscript"],
  [".rdf", "application/rdf+xml"],
  [".rtf", "application/rtf"],
  [".shtml", "text/html; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".text", "text/plain; charset=utf-8"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
  [".txt", "text/plain; charset=utf-8"],
  [".vtt", "text/vtt; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".wav", "audio/wav"],
  [".webm", "audio/webm"],
  [".webp", "image/webp"],
  [".xbl", "text/xml; charset=utf-8"],
  [".xbm", "image/x-xbitmap"],
  [".xht", "application/xhtml+xml"],
  [".xhtml", "application/xhtml+xml"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".xml", "text/xml; charset=utf-8"],
  [".xsl", "text/xml; charset=utf-8"],
  [".zip", "application/zip"],
  // The Go package init: fonts are common Expo assets but absent from
  // Go's builtin MIME table; without this the result depends on the
  // host's MIME database.
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  // Asset-common host-database types (see the header note).
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".heic", "image/heif"],
  [".heif", "image/heif"],
  [".aac", "audio/aac"],
  [".mov", "video/quicktime"],
  [".md", "text/markdown; charset=utf-8"],
  [".yaml", "application/yaml"],
  [".yml", "application/yaml"],
  [".toml", "application/toml"],
  // Debian mime.types snapshot (see the header note).
  [".m4v", "video/mp4"],
  [".3gp", "video/3gpp"],
  [".3gpp", "video/3gpp"],
  [".jxl", "image/jxl"],
  [".cur", "image/x-win-bitmap"],
  [".mkv", "video/x-matroska"],
  [".avi", "video/vnd.avi"],
  [".wmv", "video/x-ms-wmv"],
  [".mpg", "video/mpeg"],
  [".mpeg", "video/mpeg"],
  [".mid", "audio/midi"],
  [".midi", "audio/midi"],
  [".tga", "image/x-tga"],
  [".psd", "image/vnd.adobe.photoshop"],
  [".glb", "model/gltf-binary"],
  [".gltf", "model/gltf+json"],
  [".stl", "model/stl"],
  [".epub", "application/epub+zip"],
  [".odt", "application/vnd.oasis.opendocument.text"],
  [".ods", "application/vnd.oasis.opendocument.spreadsheet"],
  [".odp", "application/vnd.oasis.opendocument.presentation"],
  [".atom", "application/atom+xml"],
  [".rss", "application/rss+xml"],
  [".vcf", "text/vcard; charset=utf-8"],
  [".kml", "application/vnd.google-earth.kml+xml"],
  [".kmz", "application/vnd.google-earth.kmz"],
  [".markdown", "text/markdown; charset=utf-8"],
]);

// AssetContentType is the media type an update's asset is announced with in the
// manifest AND served with by the asset route. Shared on purpose: the two used to
// compute it apart and had drifted into exactly each other's answers.
export function assetContentType(ext: string, isLaunchAsset: boolean): string {
  if (isLaunchAsset) {
    return "application/javascript";
  }
  // TypeByExtension wants the leading dot, and answers "" for anything it does
  // not know — which would otherwise put an empty Content-Type on the wire.
  // Lookup is case-sensitive first, then case-insensitive; every key
  // here is lowercase, so the lowercased lookup decides.
  const dotted = "." + trimPrefix(ext, ".");
  const resolved = builtinTypesLower.get(dotted) ?? builtinTypesLower.get(toLower(dotted));
  if (resolved !== undefined && resolved !== "") {
    return resolved;
  }
  return "application/octet-stream";
}
