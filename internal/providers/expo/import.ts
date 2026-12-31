// Port of internal/providers/expo/import.go.
//
// Cache payloads marshal/decode through the D-21 generated pairs in
// import.marshal.ts; anonymous GraphQL envelopes decode through the
// strict helpers in expo.ts. APIError.statusHint is bigint per the
// D-21 type table (Go int).

import { isTestMode } from "../../../config/config.ts";
import { getJson, setJson } from "../../cache/json.ts";
import { jsonDecode } from "../../gostd/encoding_json.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { utf8Bytes } from "../../gostd/strings.ts";
import {
  accountAppsJsonFields,
  decodeProjectStructure,
  marshalAccountApps,
  marshalProjectStructure,
} from "./import.marshal.ts";
import { PortError } from "../../types/errors.ts";
import {
  asArray,
  asRecord,
  asString,
  dataAppById,
  decodeRawBranchMapping,
  makeGraphQLRequest,
  type Auth,
} from "./expo.ts";
import {
  accountAppsCacheKey,
  accountAppsCacheTTLSeconds,
  credentialFingerprint,
  expoProviderDeps,
  projectStructureCacheKey,
  projectStructureCacheTTLSeconds,
} from "./expo_cache.ts";

// APIError is a failed Expo API call; statusHint is the HTTP status the
// dashboard should answer with. Go's Message field collides with
// Error.message, so the raw field is messageText (PORTING.md section 1
// collision rule c) and message carries the same text.
export class APIError extends PortError {
  statusHint = 0n;
  messageText = "";

  constructor(init?: Partial<APIError>) {
    super(init?.messageText ?? "");
    Object.assign(this, init);
    this.message = this.messageText;
  }
}

export type GraphQLErrors = { message: string }[];

export function decodeGraphQLErrors(resp: unknown): GraphQLErrors {
  const errors = asRecord(resp)["errors"];
  if (errors === undefined || errors === null) {
    return [];
  }
  // Go decodes errors into []struct{ Message string }: a non-array
  // errors field or a non-string message fails the whole decode, which
  // the callers wrap as a 502 "could not reach the Expo API". It must
  // never degrade to an empty message or an empty error list.
  if (!Array.isArray(errors)) {
    throw new APIError({
      statusHint: 502n,
      messageText:
        "could not reach the Expo API: json: cannot unmarshal into GraphQL errors: errors is not an array",
    });
  }
  return errors.map((entry) => {
    const message = asRecord(entry)["message"];
    if (typeof message !== "string") {
      throw new APIError({
        statusHint: 502n,
        messageText:
          "could not reach the Expo API: json: cannot unmarshal into GraphQL errors: message is not a string",
      });
    }
    return { message };
  });
}

export function apiErrorFromGraphQLErrors(
  errs: GraphQLErrors,
): APIError | null {
  if (errs.length === 0) {
    return null;
  }
  return new APIError({
    statusHint: 400n,
    messageText: "the Expo API answered: " + errs[0].message,
  });
}

export class ImportableApp {
  id = "";
  name = "";
  fullName = "";

  constructor(init?: Partial<ImportableApp>) {
    Object.assign(this, init);
  }
}

export class AccountApps {
  accountId = "";
  accountName = "";
  apps: ImportableApp[] | null = null;

  constructor(init?: Partial<AccountApps>) {
    Object.assign(this, init);
  }
}

export class ImportChannel {
  name = "";
  // branchName is null when the channel is unmapped.
  branchName: string | null = null;
  // unresolvedBranchId is a plain mapping whose branch was not in the
  // project's branch list; the channel is still imported, unmapped.
  unresolvedBranchId = "";

  constructor(init?: Partial<ImportChannel>) {
    Object.assign(this, init);
  }
}

export class ProjectStructure {
  name = "";
  branches: string[] | null = null;
  channels: ImportChannel[] | null = null;

  constructor(init?: Partial<ProjectStructure>) {
    Object.assign(this, init);
  }
}

// The Expo API's own maximum for the apps field.
const accountAppsPageSize = 50;

const accountAppsMaxPages = 20;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function decodeImportableApp(value: unknown): ImportableApp {
  const record = asRecord(value);
  return new ImportableApp({
    id: asString(record["id"]),
    name: asString(record["name"]),
    fullName: asString(record["fullName"]),
  });
}

// Cache payloads go through the D-21 generated pairs. getJson hands
// the decoder the parsed value, so it is re-encoded to bytes for the
// generated decoder; these payloads carry only strings/arrays/null,
// which round-trip exactly, and wrong types survive to be rejected.
function decodeAccountAppsList(value: unknown): AccountApps[] {
  return jsonDecode(utf8Bytes(JSON.stringify(value)), (d) =>
    d.readSlice(
      null,
      "[]expo.AccountApps",
      () => new AccountApps(),
      (d, cur) =>
        d.readStruct(cur, "AccountApps", "expo.AccountApps", accountAppsJsonFields),
    ),
  ) ?? [];
}

function marshalAccountAppsList(accounts: AccountApps[]): string {
  return "[" + accounts.map(marshalAccountApps).join(",") + "]";
}

// fetchAccountApps lists the apps of every account the token can act for.
// Cached per credential: large accounts page through the Expo API.
export async function fetchAccountApps(
  signal: AbortSignal,
  auth: Auth,
): Promise<AccountApps[]> {
  const deps = expoProviderDeps();
  const fingerprint = credentialFingerprint(auth);
  if (fingerprint !== "" && deps.cache !== null) {
    const [accounts, ok] = await getJson(
      deps.cache,
      accountAppsCacheKey(fingerprint),
      decodeAccountAppsList,
    );
    if (ok && accounts !== null) {
      return accounts;
    }
  }
  const accounts = await fetchAccountAppsUncached(signal, auth);
  if (fingerprint !== "" && deps.cache !== null) {
    await setJson(
      deps.cache,
      accountAppsCacheKey(fingerprint),
      accounts,
      accountAppsCacheTTLSeconds,
      marshalAccountAppsList,
    );
  }
  return accounts;
}

async function fetchAccountAppsUncached(
  signal: AbortSignal,
  auth: Auth,
): Promise<AccountApps[]> {
  const query = `
		query FetchAccountApps($offset: Int!, $limit: Int!) {
			me {
				id
				accounts {
					id
					name
					apps(offset: $offset, limit: $limit) {
						id
						name
						fullName
					}
				}
			}
		}
	`;
  const headers: Record<string, string> = {};
  if (isTestMode()) {
    headers["operationName"] = "FetchExpoAccountApps";
  }

  const accountsById = new Map<string, AccountApps>();
  const ordered: AccountApps[] = [];
  for (let page = 0; page < accountAppsMaxPages; page++) {
    let resp: unknown;
    try {
      resp = await makeGraphQLRequest(
        signal,
        query,
        { offset: page * accountAppsPageSize, limit: accountAppsPageSize },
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
    const me = asRecord(asRecord(asRecord(resp)["data"])["me"]);
    if (asString(me["id"]) === "") {
      throw new APIError({
        statusHint: 400n,
        messageText: "the Expo API did not recognize this access token",
      });
    }
    let anyPageFull = false;
    for (const accountValue of asArray(me["accounts"])) {
      const account = asRecord(accountValue);
      const accountId = asString(account["id"]);
      let entry = accountsById.get(accountId);
      if (entry === undefined) {
        // Apps starts non-nil so an app-less account serializes as [].
        entry = new AccountApps({
          accountId,
          accountName: asString(account["name"]),
          apps: [],
        });
        accountsById.set(accountId, entry);
        ordered.push(entry);
      }
      const apps = asArray(account["apps"]).map(decodeImportableApp);
      entry.apps = [...(entry.apps ?? []), ...apps];
      if (apps.length === accountAppsPageSize) {
        anyPageFull = true;
      }
    }
    if (!anyPageFull) {
      break;
    }
  }
  return ordered;
}

function decodeCachedProjectStructure(value: unknown): ProjectStructure {
  return decodeProjectStructure(utf8Bytes(JSON.stringify(value)));
}

// Cached per (credential, project): PreviewImport and ImportApp both read
// it, so a preview followed by its import fetches once and plans off one
// snapshot.
export async function fetchProjectStructure(
  signal: AbortSignal,
  auth: Auth,
  expoAppId: string,
): Promise<ProjectStructure> {
  const deps = expoProviderDeps();
  const fingerprint = credentialFingerprint(auth);
  if (fingerprint !== "" && deps.cache !== null) {
    const [structure, ok] = await getJson(
      deps.cache,
      projectStructureCacheKey(expoAppId, fingerprint),
      decodeCachedProjectStructure,
    );
    if (ok && structure !== null) {
      return structure;
    }
  }
  const structure = await fetchProjectStructureUncached(signal, auth, expoAppId);
  if (fingerprint !== "" && deps.cache !== null) {
    await setJson(
      deps.cache,
      projectStructureCacheKey(expoAppId, fingerprint),
      structure,
      projectStructureCacheTTLSeconds,
      marshalProjectStructure,
    );
  }
  return structure;
}

async function fetchProjectStructureUncached(
  signal: AbortSignal,
  auth: Auth,
  expoAppId: string,
): Promise<ProjectStructure> {
  const query = `
		query FetchProjectStructure($appId: String!) {
			app {
				byId(appId: $appId) {
					id
					name
					updateBranches(offset: 0, limit: 10000) {
						id
						name
					}
					updateChannels(offset: 0, limit: 10000) {
						id
						name
						branchMapping
					}
				}
			}
		}
	`;
  const headers: Record<string, string> = {};
  if (isTestMode()) {
    headers["operationName"] = "FetchExpoProjectStructure";
  }
  let resp: unknown;
  try {
    resp = await makeGraphQLRequest(
      signal,
      query,
      { appId: expoAppId },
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
  const branchNameById = new Map<string, string>();
  const structure = new ProjectStructure({ name: asString(byId["name"]) });
  for (const branchValue of asArray(byId["updateBranches"])) {
    const branch = asRecord(branchValue);
    branchNameById.set(asString(branch["id"]), asString(branch["name"]));
    structure.branches = [...(structure.branches ?? []), asString(branch["name"])];
  }
  for (const channelValue of asArray(byId["updateChannels"])) {
    const channel = asRecord(channelValue);
    const imported = new ImportChannel({ name: asString(channel["name"]) });
    let mapping;
    try {
      mapping = decodeRawBranchMapping(asString(channel["branchMapping"]));
    } catch {
      mapping = null;
    }
    if (mapping !== null) {
      for (const entry of mapping.data ?? []) {
        // The logic is the JSON string "true" for a plain mapping and an
        // object for rollouts; only plain mappings are importable.
        let logic: unknown;
        try {
          logic = JSON.parse(entry.branchMappingLogic);
        } catch {
          continue;
        }
        if (logic === "true") {
          const branchName = branchNameById.get(entry.branchId);
          if (branchName !== undefined) {
            imported.branchName = branchName;
          } else {
            imported.unresolvedBranchId = entry.branchId;
          }
          break;
        }
      }
    }
    structure.channels = [...(structure.channels ?? []), imported];
  }
  return structure;
}
