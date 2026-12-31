// Port of internal/providers/expo/history.go.
//
// Go's mime/multipart reader and mime.ParseMediaType are ported as the
// pure subset this file uses (boundary split, part headers, disposition
// name); the asset HTTP client keeps its 5-minute timeout as an
// AbortSignal composed with the caller's signal.
// TODO(port): replace the structural manifest decoders with the D-21
// generated marshal/decode pairs when the generator lands (D-21)

import { isTestMode } from "../../../config/config.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { stringFromUtf8, trimSpace } from "../../gostd/strings.ts";
import { PortError } from "../../types/errors.ts";
import {
  asArray,
  asRecord,
  asString,
  canonicalHeaderName,
  dataAppById,
  makeGraphQLRequest,
  statusText,
  type Auth,
} from "./expo.ts";
import { expoProviderDeps } from "./expo_cache.ts";
import { apiErrorFromGraphQLErrors, decodeGraphQLErrors, APIError } from "./import.ts";

export class HistoryAsset {
  key = "";
  // hash is the base64url SHA-256 the Expo protocol uses.
  hash = "";
  contentType = "";
  fileExtension = "";
  url = "";

  constructor(init?: Partial<HistoryAsset>) {
    Object.assign(this, init);
  }
}

// HistoryManifest is the parsed manifestFragment of one platform update.
export class HistoryManifest {
  launchAsset: HistoryAsset = new HistoryAsset();
  assets: HistoryAsset[] | null = null;
  extra: Record<string, unknown> | null = null;

  constructor(init?: Partial<HistoryManifest>) {
    Object.assign(this, init);
  }

  expoClientConfig(): Record<string, unknown> | null {
    if (this.extra === null) {
      return null;
    }
    const expoClient = this.extra["expoClient"];
    if (
      typeof expoClient !== "object" ||
      expoClient === null ||
      Array.isArray(expoClient)
    ) {
      return null;
    }
    return expoClient as Record<string, unknown>;
  }
}

// expoClientConfig keeps the nil-receiver guard reachable (Go:
// (*HistoryManifest).ExpoClientConfig on a nil manifest returns nil via
// the m.Extra check only when m is non-nil; a nil m panics in Go, so the
// guard here is for the extra==nil case the method actually handles).
export function historyManifestExpoClientConfig(
  manifest: HistoryManifest | null,
): Record<string, unknown> | null {
  if (manifest === null) {
    return null;
  }
  return manifest.expoClientConfig();
}

export class HistoryUpdate {
  id = "";
  group = "";
  branchName = "";
  runtimeVersion = "";
  platform = "";
  message = "";
  gitCommitHash = "";
  createdAt = "";
  isRollBack = false;
  codeSigned = false;
  manifestPermalink = "";

  constructor(init?: Partial<HistoryUpdate>) {
    Object.assign(this, init);
  }
}

export class ServedManifest {
  manifest: HistoryManifest = new HistoryManifest();
  // assetRequestHeaders is keyed by asset key.
  assetRequestHeaders: Record<string, Record<string, string>> | null = null;

  constructor(init?: Partial<ServedManifest>) {
    Object.assign(this, init);
  }
}

function decodeHistoryAsset(value: unknown): HistoryAsset {
  const record = asRecord(value);
  return new HistoryAsset({
    key: asString(record["key"]),
    hash: asString(record["hash"]),
    contentType: asString(record["contentType"]),
    fileExtension: asString(record["fileExtension"]),
    url: asString(record["url"]),
  });
}

function decodeHistoryManifest(bytes: Uint8Array): HistoryManifest {
  const record = asRecord(jsonUnmarshal(bytes));
  const assets = record["assets"];
  const extra = record["extra"];
  return new HistoryManifest({
    launchAsset: decodeHistoryAsset(record["launchAsset"]),
    assets: Array.isArray(assets) ? assets.map(decodeHistoryAsset) : null,
    extra:
      typeof extra === "object" && extra !== null && !Array.isArray(extra)
        ? (extra as Record<string, unknown>)
        : null,
  });
}

// parseMediaType is the mime.ParseMediaType subset used here: lowercased
// media type plus ;-separated parameters (quoted values unquoted).
// Returns null where Go returns an error.
export function parseMediaType(
  value: string,
): { mediaType: string; params: Record<string, string> } | null {
  const parts = value.split(";");
  const mediaType = trimSpace(parts[0]).toLowerCase();
  // Go's mime.ParseMediaType accepts a bare token ("form-data" for
  // Content-Disposition) as well as type/subtype.
  if (mediaType === "" || /[\s()<>@,;:\\"\/\[\]?=]/.test(mediaType.replace("/", ""))) {
    return null;
  }
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      if (trimSpace(part) === "") {
        continue;
      }
      return null;
    }
    const name = trimSpace(part.slice(0, eq)).toLowerCase();
    let paramValue = trimSpace(part.slice(eq + 1));
    if (
      paramValue.length >= 2 &&
      paramValue.startsWith('"') &&
      paramValue.endsWith('"')
    ) {
      paramValue = paramValue.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    params[name] = paramValue;
  }
  return { mediaType, params };
}

interface MultipartPart {
  headers: Record<string, string>;
  body: Uint8Array;
}

// splitMultipart splits a multipart body on its boundary the way Go's
// multipart.Reader does: a delimiter is a whole line "--boundary"
// (optionally "--boundary--" for the closing delimiter, with optional
// transport padding), never a boundary string occurring inside a
// part's content. Part bodies are byte slices of the input, so binary
// content survives. A body with no delimiter line yields no parts
// (Go: NextPart returns io.EOF); an empty boundary is Go's error.
export function splitMultipart(
  body: Uint8Array,
  boundary: string,
): MultipartPart[] {
  if (boundary === "") {
    throw new PortError("multipart: boundary is empty");
  }
  const delimiter = "--" + boundary;
  // Line index: [start, end) byte ranges excluding the line ending,
  // plus the offset just past the ending.
  interface Line {
    start: number;
    end: number;
    next: number;
  }
  const lines: Line[] = [];
  let lineStart = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === 0x0a) {
      let end = i;
      if (end > lineStart && body[end - 1] === 0x0d) {
        end--;
      }
      lines.push({ start: lineStart, end, next: i + 1 });
      lineStart = i + 1;
    }
  }
  if (lineStart < body.length) {
    lines.push({ start: lineStart, end: body.length, next: body.length });
  }
  const lineText = (line: Line): string =>
    stringFromUtf8(body.slice(line.start, line.end));
  // A delimiter line is exactly the delimiter, the delimiter plus
  // "--", either with trailing spaces/tabs (transport padding).
  const delimiterKind = (line: Line): "part" | "close" | null => {
    const text = lineText(line).replace(/[ \t]+$/, "");
    if (text === delimiter) return "part";
    if (text === delimiter + "--") return "close";
    return null;
  };

  const parts: MultipartPart[] = [];
  let i = 0;
  // Skip the preamble up to the first delimiter line.
  while (i < lines.length && delimiterKind(lines[i]) === null) {
    i++;
  }
  while (i < lines.length && delimiterKind(lines[i]) === "part") {
    i++; // consume the delimiter line
    const headers: Record<string, string> = {};
    // Header lines until the blank line.
    while (i < lines.length) {
      const text = lineText(lines[i]);
      i++;
      if (text === "") {
        break;
      }
      const colon = text.indexOf(":");
      if (colon > 0) {
        headers[trimSpace(text.slice(0, colon)).toLowerCase()] = trimSpace(
          text.slice(colon + 1),
        );
      }
    }
    const bodyStart = i < lines.length ? lines[i].start : body.length;
    // Content runs to the line before the next delimiter; the CRLF
    // preceding the delimiter belongs to the delimiter, not the part.
    let bodyEnd = body.length;
    while (i < lines.length && delimiterKind(lines[i]) === null) {
      i++;
    }
    if (i < lines.length) {
      bodyEnd = lines[i].start;
      // Strip the single line ending immediately before the delimiter.
      if (bodyEnd >= 2 && body[bodyEnd - 2] === 0x0d && body[bodyEnd - 1] === 0x0a) {
        bodyEnd -= 2;
      } else if (bodyEnd >= 1 && body[bodyEnd - 1] === 0x0a) {
        bodyEnd -= 1;
      }
    }
    parts.push({ headers, body: body.slice(bodyStart, bodyEnd) });
  }
  return parts;
}

const maxHistoryAssetBytes = 256 << 20;

// The largest updateGroups(limit:) the Expo API accepts.
const maxUpdateGroupsPage = 50;

// assetSignal composes the caller's signal with the asset client's
// 5-minute timeout (Go: http.Client{Timeout: 5 * time.Minute}).
function assetSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(5 * 60 * 1000)]);
}

// readBodyCapped streams a response body up to cap bytes and stops
// there (cancelling the reader), the way Go's io.LimitReader bounds
// the read: an oversized body is never fully materialized first.
// A body-read failure (timeout, connection break) propagates for the
// caller to wrap.
export async function readBodyCapped(
  resp: Response,
  cap: number,
): Promise<Uint8Array> {
  if (resp.body === null) {
    return new Uint8Array(0);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.length === 0) {
        continue;
      }
      if (total + value.length > cap) {
        chunks.push(value.slice(0, cap - total));
        total = cap;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function wrapError(message: string, err: unknown): PortError {
  return new PortError(message, { causes: [err] });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// fetchServedManifest reads a permalink; permalinks are capability URLs,
// no auth travels with the request.
export async function fetchServedManifest(
  signal: AbortSignal,
  permalink: string,
): Promise<ServedManifest> {
  const deps = expoProviderDeps();
  let resp: Response;
  try {
    resp = await deps.fetch(permalink, {
      method: "GET",
      headers: { Accept: "multipart/mixed" },
      signal: assetSignal(signal),
    });
  } catch (err) {
    throw wrapError(
      sprintf("could not fetch the update manifest: %v", errorMessage(err)),
      err,
    );
  }
  if (resp.status !== 200) {
    throw new PortError(
      sprintf(
        "could not fetch the update manifest: the server answered %s",
        statusText(resp),
      ),
    );
  }
  const contentType = resp.headers.get("Content-Type") ?? "";
  const parsed = parseMediaType(contentType);
  if (parsed === null) {
    throw new PortError(
      sprintf(
        "could not fetch the update manifest: unreadable content type: %s",
        `mime: expected slash after first token`,
      ),
    );
  }
  // Go reads through io.LimitReader(body, maxHistoryAssetBytes):
  // stream up to the cap, never materialize past it. A read failure
  // (including the asset client's timeout) wraps like the fetch
  // failure above.
  let body: Uint8Array;
  try {
    body = await readBodyCapped(resp, maxHistoryAssetBytes);
  } catch (err) {
    throw wrapError(
      sprintf("could not fetch the update manifest: %v", errorMessage(err)),
      err,
    );
  }
  const served = new ServedManifest();
  if (!parsed.mediaType.startsWith("multipart/")) {
    try {
      served.manifest = decodeHistoryManifest(body);
    } catch (err) {
      throw wrapError(
        sprintf("malformed update manifest: %v", errorMessage(err)),
        err,
      );
    }
    return served;
  }
  const boundary = parsed.params["boundary"] ?? "";
  let seenManifest = false;
  let parts: MultipartPart[];
  try {
    parts = splitMultipart(body, boundary);
  } catch (err) {
    // Go: NextPart fails (e.g. "multipart: boundary is empty") and the
    // caller wraps it as a malformed multipart response.
    throw wrapError(
      sprintf(
        "malformed multipart manifest response: %v",
        errorMessage(err),
      ),
      err,
    );
  }
  for (const part of parts) {
    const disposition = parseMediaType(part.headers["content-disposition"] ?? "");
    if (disposition === null) {
      continue;
    }
    switch (disposition.params["name"]) {
      case "manifest": {
        try {
          served.manifest = decodeHistoryManifest(part.body);
        } catch (err) {
          throw wrapError(
            sprintf("malformed update manifest: %v", errorMessage(err)),
            err,
          );
        }
        seenManifest = true;
        break;
      }
      case "extensions": {
        try {
          const extensions = asRecord(jsonUnmarshal(part.body));
          served.assetRequestHeaders = decodeAssetRequestHeaders(
            extensions["assetRequestHeaders"],
          );
        } catch (err) {
          throw wrapError(
            sprintf(
              "malformed update manifest extensions: %v",
              errorMessage(err),
            ),
            err,
          );
        }
        break;
      }
    }
  }
  if (!seenManifest) {
    throw new PortError(
      "the update manifest response carries no manifest part",
    );
  }
  return served;
}

// decodeAssetRequestHeaders validates map[string]map[string]string:
// every value must be an object whose values are all strings. Go's
// struct decode rejects anything else; a wrong-typed header value
// must not ride into a later request. Absent/null stays null (Go nil
// map).
export function decodeAssetRequestHeaders(
  value: unknown,
): Record<string, Record<string, string>> | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PortError(
      "json: cannot unmarshal assetRequestHeaders: not an object",
    );
  }
  const out: Record<string, Record<string, string>> = {};
  for (const [key, inner] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
      throw new PortError(
        sprintf(
          "json: cannot unmarshal assetRequestHeaders[%q]: not an object",
          key,
        ),
      );
    }
    const headers: Record<string, string> = {};
    for (const [name, headerValue] of Object.entries(
      inner as Record<string, unknown>,
    )) {
      if (typeof headerValue !== "string") {
        throw new PortError(
          sprintf(
            "json: cannot unmarshal assetRequestHeaders[%q][%q]: not a string",
            key,
            name,
          ),
        );
      }
      headers[name] = headerValue;
    }
    out[key] = headers;
  }
  return out;
}

export async function downloadAsset(
  signal: AbortSignal,
  url: string,
  headers: Record<string, string>,
): Promise<Uint8Array> {
  const deps = expoProviderDeps();
  // Header.Set semantics: case-variant names replace, never duplicate.
  const requestHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    requestHeaders[canonicalHeaderName(name)] = value;
  }
  let resp: Response;
  try {
    resp = await deps.fetch(url, {
      method: "GET",
      headers: requestHeaders,
      signal: assetSignal(signal),
    });
  } catch (err) {
    throw wrapError(
      sprintf("could not download %s: %v", url, errorMessage(err)),
      err,
    );
  }
  if (resp.status !== 200) {
    throw new PortError(
      sprintf(
        "could not download %s: the CDN answered %s",
        url,
        statusText(resp),
      ),
    );
  }
  let data: Uint8Array;
  try {
    // Go reads LimitReader(maxHistoryAssetBytes+1): stream to one byte
    // past the cap so an oversized asset is rejected without ever
    // materializing it whole.
    data = await readBodyCapped(resp, maxHistoryAssetBytes + 1);
  } catch (err) {
    throw wrapError(
      sprintf("could not download %s: %v", url, errorMessage(err)),
      err,
    );
  }
  // Go reads LimitReader(maxHistoryAssetBytes+1) and rejects past the cap.
  if (data.length > maxHistoryAssetBytes) {
    throw new PortError(
      sprintf(
        "could not download %s: asset larger than %d bytes",
        url,
        maxHistoryAssetBytes,
      ),
    );
  }
  return data;
}

// fetchUpdateGroups returns the newest groups first, each holding one
// update per published platform.
export async function fetchUpdateGroups(
  signal: AbortSignal,
  auth: Auth,
  expoAppId: string,
  limit: number,
): Promise<HistoryUpdate[][]> {
  const query = `
		query FetchUpdateGroups($appId: String!, $limit: Int!) {
			app {
				byId(appId: $appId) {
					id
					updateGroups(offset: 0, limit: $limit) {
						id
						group
						message
						createdAt
						platform
						manifestPermalink
						isRollBackToEmbedded
						gitCommitHash
						codeSigningInfo {
							keyid
						}
						runtime {
							id
							version
						}
						branch {
							id
							name
						}
					}
				}
			}
		}
	`;
  if (!Number.isInteger(limit)) {
    // Go's limit is an int; a fractional or non-finite value is a
    // caller bug, never silently truncated into the GraphQL variable.
    throw new APIError({
      statusHint: 400n,
      messageText: "limit must be an integer",
    });
  }
  if (limit < 1) {
    limit = 1;
  }
  if (limit > maxUpdateGroupsPage) {
    limit = maxUpdateGroupsPage;
  }
  const headers: Record<string, string> = {};
  if (isTestMode()) {
    headers["operationName"] = "FetchExpoUpdateGroups";
  }
  let resp: unknown;
  try {
    resp = await makeGraphQLRequest(
      signal,
      query,
      { appId: expoAppId, limit },
      auth,
      headers,
    );
  } catch (err) {
    throw new APIError({
      statusHint: 502n,
      messageText: sprintf(
        "could not reach the Expo API: %v",
        errorMessage(err),
      ),
    });
  }
  const apiErr = apiErrorFromGraphQLErrors(decodeGraphQLErrors(resp));
  if (apiErr !== null) {
    throw apiErr;
  }
  const byId = asRecord(dataAppById(resp));
  if (asString(byId["id"]) === "") {
    throw new APIError({
      statusHint: 404n,
      messageText:
        "this Expo project does not exist or is not accessible with this access token",
    });
  }

  const groups: HistoryUpdate[][] = [];
  for (const group of asArray(byId["updateGroups"])) {
    const updates: HistoryUpdate[] = [];
    for (const wireValue of asArray(group)) {
      const wire = asRecord(wireValue);
      const update = new HistoryUpdate({
        id: asString(wire["id"]),
        group: asString(wire["group"]),
        branchName: asString(asRecord(wire["branch"])["name"]),
        runtimeVersion: asString(asRecord(wire["runtime"])["version"]),
        platform: asString(wire["platform"]),
        createdAt: asString(wire["createdAt"]),
        isRollBack: wire["isRollBackToEmbedded"] === true,
        codeSigned:
          wire["codeSigningInfo"] !== null &&
          wire["codeSigningInfo"] !== undefined,
        manifestPermalink: asString(wire["manifestPermalink"]),
      });
      if (typeof wire["message"] === "string") {
        update.message = wire["message"];
      }
      if (typeof wire["gitCommitHash"] === "string") {
        update.gitCommitHash = wire["gitCommitHash"];
      }
      updates.push(update);
    }
    if (updates.length > 0) {
      groups.push(updates);
    }
  }
  return groups;
}
