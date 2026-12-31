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
// multipart.Reader does for well-formed bodies: parts are separated by
// CRLF--boundary, the final delimiter carries a trailing --. A body with
// no boundary at all yields no parts (Go: NextPart returns io.EOF).
export function splitMultipart(
  body: Uint8Array,
  boundary: string,
): MultipartPart[] {
  const text = stringFromUtf8(body);
  const delimiter = "--" + boundary;
  const segments = text.split(delimiter);
  const parts: MultipartPart[] = [];
  // segments[0] is the preamble; a segment starting with "--" is the
  // closing delimiter and ends the body.
  for (const segment of segments.slice(1)) {
    if (segment.startsWith("--")) {
      break;
    }
    let rest = segment;
    if (rest.startsWith("\r\n")) {
      rest = rest.slice(2);
    } else if (rest.startsWith("\n")) {
      rest = rest.slice(1);
    }
    const headerEnd = rest.indexOf("\r\n\r\n");
    const headerEndLf = rest.indexOf("\n\n");
    let headerText: string;
    let partBody: string;
    if (headerEnd >= 0 && (headerEndLf < 0 || headerEnd <= headerEndLf)) {
      headerText = rest.slice(0, headerEnd);
      partBody = rest.slice(headerEnd + 4);
    } else if (headerEndLf >= 0) {
      headerText = rest.slice(0, headerEndLf);
      partBody = rest.slice(headerEndLf + 2);
    } else {
      continue;
    }
    if (partBody.endsWith("\r\n")) {
      partBody = partBody.slice(0, -2);
    } else if (partBody.endsWith("\n")) {
      partBody = partBody.slice(0, -1);
    }
    const headers: Record<string, string> = {};
    for (const line of headerText.split(/\r\n|\n/)) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers[trimSpace(line.slice(0, colon)).toLowerCase()] = trimSpace(
          line.slice(colon + 1),
        );
      }
    }
    parts.push({ headers, body: new TextEncoder().encode(partBody) });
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
  const fullBody = new Uint8Array(await resp.arrayBuffer());
  // Go reads through io.LimitReader(body, maxHistoryAssetBytes).
  const body = fullBody.slice(0, maxHistoryAssetBytes);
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
  for (const part of splitMultipart(body, boundary)) {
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
          const headers = extensions["assetRequestHeaders"];
          served.assetRequestHeaders =
            typeof headers === "object" && headers !== null
              ? (headers as Record<string, Record<string, string>>)
              : null;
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

export async function downloadAsset(
  signal: AbortSignal,
  url: string,
  headers: Record<string, string>,
): Promise<Uint8Array> {
  const deps = expoProviderDeps();
  let resp: Response;
  try {
    resp = await deps.fetch(url, {
      method: "GET",
      headers,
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
    data = new Uint8Array(await resp.arrayBuffer());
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
      statusHint: 502,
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
      statusHint: 404,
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
