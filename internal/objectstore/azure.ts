// Port of internal/objectstore/azure.go. SAS signing is a pure
// HMAC-SHA256 implementation (no Azure SDK): the service-SAS
// string-to-sign and query shape reproduce azblob's
// BlobSignatureValues.SignWithSharedKey at the pinned service
// version. The data plane sits behind the AzureClient seam; the
// copy-poll loop and its semantics live here.

import { getEnv } from "../../config/config.ts";
import { base64StdDecode, base64StdEncode } from "../gostd/encoding_base64.ts";
import { errorf } from "../gostd/fmt.ts";
import { pathEscape, queryEscape } from "../gostd/net_url.ts";
import { trimPrefix, trimSuffix, utf8Bytes } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { PortError, errorsAs } from "../types/errors.ts";
import { deleteKeysWithLimit } from "./gcs.ts";
import { hmacSha256 } from "./s3.ts";
import {
  UploadRequest,
  contextError,
  objectStoreClock,
  objectStoreDeps,
  requirePrefix,
  type BucketFile,
  type Store,
} from "./store.ts";

// AzureResponseError carries the bloberror code the seam observed
// (e.g. "BlobNotFound"); hasCode is bloberror.HasCode.
export class AzureResponseError extends PortError {
  readonly errorCode: string;

  constructor(message: string, errorCode: string) {
    super(message);
    this.errorCode = errorCode;
  }
}

function hasCode(err: unknown, code: string): boolean {
  const found = errorsAs(err, AzureResponseError);
  return found !== null && found.errorCode === code;
}

const blobNotFound = "BlobNotFound";

// CopyStatus values (blob.CopyStatusType).
export const copyStatusSuccess = "success";
export const copyStatusPending = "pending";

export interface AzureListPage {
  // Blob names (flat) or blob-prefix names (hierarchy); null names
  // are skipped as Go skips nil Name pointers.
  names: (string | null)[];
  nextMarker: string | null;
}

// AzureClient is the azblob container-client surface azure.go uses,
// scoped to one container per call. It must honor the AbortSignal
// and throw AzureResponseError with the service error code.
export interface AzureClient {
  getProperties(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<{ copyStatus: string | null }>;
  downloadStream(
    ctx: AbortSignal,
    container: string,
    key: string,
  ): Promise<{
    body: ReadableStream<Uint8Array>;
    lastModifiedNs: bigint | null;
  }>;
  uploadStream(
    ctx: AbortSignal,
    container: string,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void>;
  deleteBlob(ctx: AbortSignal, container: string, key: string): Promise<void>;
  startCopyFromUrl(
    ctx: AbortSignal,
    container: string,
    key: string,
    sourceUrl: string,
  ): Promise<{ copyStatus: string | null }>;
  listBlobsFlat(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
  ): Promise<AzureListPage>;
  listBlobsHierarchy(
    ctx: AbortSignal,
    container: string,
    prefix: string,
    marker: string | null,
  ): Promise<AzureListPage>;
}

// BlobPermissions is sas.BlobPermissions; the string form orders
// the flags r a c w d x y l t m e o p i.
export interface BlobPermissions {
  read?: boolean;
  add?: boolean;
  create?: boolean;
  write?: boolean;
  delete?: boolean;
  deletePreviousVersion?: boolean;
  permanentDelete?: boolean;
  list?: boolean;
  tag?: boolean;
  move?: boolean;
  execute?: boolean;
  ownership?: boolean;
  permissions?: boolean;
  setImmutabilityPolicy?: boolean;
}

function blobPermissionsString(p: BlobPermissions): string {
  let out = "";
  if (p.read) out += "r";
  if (p.add) out += "a";
  if (p.create) out += "c";
  if (p.write) out += "w";
  if (p.delete) out += "d";
  if (p.deletePreviousVersion) out += "x";
  if (p.permanentDelete) out += "y";
  if (p.list) out += "l";
  if (p.tag) out += "t";
  if (p.move) out += "m";
  if (p.execute) out += "e";
  if (p.ownership) out += "o";
  if (p.permissions) out += "p";
  if (p.setImmutabilityPolicy) out += "i";
  return out;
}

// resolveServiceUrl is providers/azure ResolveServiceURL:
// AZURE_BLOB_ENDPOINT when set (Azurite, private endpoints),
// otherwise the standard public endpoint from the account name.
export function resolveServiceUrl(): string {
  const endpoint = getEnv("AZURE_BLOB_ENDPOINT");
  if (endpoint !== "") {
    return trimSuffix(endpoint, "/");
  }
  const accountName = getEnv("AZURE_STORAGE_ACCOUNT_NAME");
  if (accountName === "") {
    return "";
  }
  return `https://${accountName}.blob.core.windows.net`;
}

function sharedKeyCredential(): { accountName: string; accountKey: Uint8Array } {
  const accountName = getEnv("AZURE_STORAGE_ACCOUNT_NAME");
  const accountKey = getEnv("AZURE_STORAGE_ACCOUNT_KEY");
  if (accountName === "" || accountKey === "") {
    throw new PortError(
      "AZURE_STORAGE_ACCOUNT_NAME or AZURE_STORAGE_ACCOUNT_KEY not set",
    );
  }
  return { accountName, accountKey: base64StdDecode(accountKey) };
}

// The azblob service version the pinned SDK signs with (sv).
const sasVersion = "2026-06-06";

function formatSasTime(wallNs: bigint): string {
  // Seconds-precision UTC, the SDK's default SAS time format.
  const seconds = wallNs / 1_000_000_000n;
  const date = new Date(Number(seconds * 1000n));
  const pad = (v: number): string => String(v).padStart(2, "0");
  return (
    `${String(date.getUTCFullYear()).padStart(4, "0")}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`
  );
}

// signBlobSas is providers/azure SignBlobSAS: a full SAS URL for a
// single blob. Signing is pure HMAC with the account key, no
// network call involved. The start time sits in the past to
// tolerate clock skew between this server and Azure. Errors are
// raw; callers wrap with their Go message.
export function signBlobSas(
  containerName: string,
  blobPath: string,
  permissions: BlobPermissions,
  expiryNs: bigint,
): string {
  const cred = sharedKeyCredential();
  const serviceUrl = resolveServiceUrl();
  if (serviceUrl === "") {
    throw new PortError("unable to resolve the Azure blob service URL");
  }
  let protocol = "https";
  if (serviceUrl.startsWith("http://")) {
    // Azurite and other local emulators serve plain HTTP.
    protocol = "https,http";
  }
  const nowNs = objectStoreClock().nowWallNs();
  const startTime = formatSasTime(nowNs - 5n * 60n * 1_000_000_000n);
  const expiryTime = formatSasTime(nowNs + expiryNs);
  const permissionsString = blobPermissionsString(permissions);
  // Service SAS string-to-sign: permissions, start, expiry,
  // canonicalized resource, identifier, IP, protocol, version,
  // resource, snapshot, encryption scope, then the five response
  // header overrides — all empty here beyond the named fields.
  const stringToSign = [
    permissionsString,
    startTime,
    expiryTime,
    `/blob/${cred.accountName}/${containerName}/${blobPath.replaceAll("\\", "/")}`,
    "",
    "",
    protocol,
    sasVersion,
    "b",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ].join("\n");
  const signature = base64StdEncode(
    hmacSha256(cred.accountKey, utf8Bytes(stringToSign)),
  );
  // url.Values.Encode: sorted by name, QueryEscape.
  const query: [string, string][] = [
    ["se", expiryTime],
    ["sig", signature],
    ["sp", permissionsString],
    ["spr", protocol],
    ["sr", "b"],
    ["st", startTime],
    ["sv", sasVersion],
  ];
  const encodedQuery = query
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([name, value]) => `${queryEscape(name)}=${queryEscape(value)}`)
    .join("&");
  return `${serviceUrl}/${containerName}/${escapeBlobPath(blobPath)}?${encodedQuery}`;
}

// escapeBlobPath escapes each path segment while keeping the "/"
// separators, matching how the SDK clients build blob URLs.
function escapeBlobPath(blobPath: string): string {
  return blobPath.split("/").map(pathEscape).join("/");
}

function defaultSleep(ms: number, ctx: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ctx.aborted) {
      reject(contextError(ctx));
      return;
    }
    const timer = setTimeout(() => {
      ctx.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(contextError(ctx));
    };
    ctx.addEventListener("abort", onAbort, { once: true });
  });
}

// Go's azureStore; exported only because store.ts is a separate
// module (recorded rename).
export class AzureStore implements Store {
  container: string;

  constructor(partial?: Partial<AzureStore>) {
    this.container = partial?.container ?? "";
  }

  private client(): AzureClient {
    if (this.container === "") {
      throw new PortError("azure store: container name not set");
    }
    const client = objectStoreDeps().azureClient;
    if (client === undefined) {
      throw new PortError(
        "azure store: data-plane client seam not configured (providers/azure client not wired)",
      );
    }
    return client;
  }

  async exists(ctx: AbortSignal, key: string): Promise<boolean> {
    const containerClient = this.client();
    let properties: { copyStatus: string | null };
    try {
      properties = await containerClient.getProperties(
        ctx,
        this.container,
        key,
      );
    } catch (err) {
      if (hasCode(err, blobNotFound)) {
        return false;
      }
      throw errorf("GetProperties error: %w", err);
    }
    // Azure creates the destination of a copy, empty, when the copy
    // starts: a blob whose copy has not succeeded does not exist
    // yet for readers.
    if (
      properties.copyStatus !== null &&
      properties.copyStatus !== copyStatusSuccess
    ) {
      return false;
    }
    return true;
  }

  async get(ctx: AbortSignal, key: string): Promise<BucketFile | null> {
    const containerClient = this.client();
    let resp: Awaited<ReturnType<AzureClient["downloadStream"]>>;
    try {
      resp = await containerClient.downloadStream(ctx, this.container, key);
    } catch (err) {
      if (hasCode(err, blobNotFound)) {
        return null;
      }
      throw errorf("DownloadStream error: %w", err);
    }
    return {
      reader: resp.body,
      createdAt: resp.lastModifiedNs ?? zeroTime,
    };
  }

  async put(
    ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const containerClient = this.client();
    try {
      await containerClient.uploadStream(ctx, this.container, key, body);
    } catch (err) {
      throw errorf("error uploading blob: %w", err);
    }
  }

  async delete(ctx: AbortSignal, key: string): Promise<void> {
    const containerClient = this.client();
    try {
      await containerClient.deleteBlob(ctx, this.container, key);
    } catch (err) {
      if (!hasCode(err, blobNotFound)) {
        throw errorf("delete %s: %w", key, err);
      }
    }
  }

  async deletePrefix(ctx: AbortSignal, prefix: string): Promise<void> {
    requirePrefix(prefix);
    const keys = (await this.list(ctx, prefix)) ?? [];
    await deleteKeysWithLimit(ctx, keys, (derived, key) =>
      this.delete(derived, key),
    );
  }

  // copy authorizes the source through a short-lived read SAS, then
  // polls the copy: same-account copies usually finish
  // synchronously, but the API is asynchronous by contract.
  async copy(ctx: AbortSignal, from: string, to: string): Promise<void> {
    const containerClient = this.client();
    let sourceUrl: string;
    try {
      sourceUrl = signBlobSas(
        this.container,
        from,
        { read: true },
        10n * 60n * 1_000_000_000n,
      );
    } catch (err) {
      throw errorf("sign source %s: %w", from, err);
    }
    let resp: { copyStatus: string | null };
    try {
      resp = await containerClient.startCopyFromUrl(
        ctx,
        this.container,
        to,
        sourceUrl,
      );
    } catch (err) {
      throw errorf("copy %s -> %s: %w", from, to, err);
    }
    let status: string = copyStatusPending;
    if (resp.copyStatus !== null) {
      status = resp.copyStatus;
    }
    const sleep = objectStoreDeps().sleep ?? defaultSleep;
    while (status === copyStatusPending) {
      // Go selects on ctx.Done vs a 200ms timer; the sleep seam
      // rejects with the context error on abort.
      await sleep(200, ctx);
      const props = await containerClient.getProperties(
        ctx,
        this.container,
        to,
      );
      if (props.copyStatus !== null) {
        status = props.copyStatus;
      }
    }
    if (status !== copyStatusSuccess) {
      throw errorf(
        "copy %s -> %s finished with status %s",
        from,
        to,
        status,
      );
    }
  }

  async list(ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    const containerClient = this.client();
    let keys: string[] | null = null;
    let marker: string | null = null;
    for (;;) {
      let page: AzureListPage;
      try {
        page = await containerClient.listBlobsFlat(
          ctx,
          this.container,
          prefix,
          marker,
        );
      } catch (err) {
        throw errorf("list blobs: %w", err);
      }
      for (const name of page.names) {
        if (name !== null) {
          keys = [...(keys ?? []), name];
        }
      }
      marker = page.nextMarker;
      if (marker === null) {
        return keys;
      }
    }
  }

  async listPrefixes(
    ctx: AbortSignal,
    prefix: string,
  ): Promise<string[] | null> {
    const containerClient = this.client();
    let names: string[] | null = null;
    let marker: string | null = null;
    for (;;) {
      let page: AzureListPage;
      try {
        page = await containerClient.listBlobsHierarchy(
          ctx,
          this.container,
          prefix,
          marker,
        );
      } catch (err) {
        throw errorf("list prefixes: %w", err);
      }
      for (const name of page.names) {
        if (name !== null) {
          names = [
            ...(names ?? []),
            trimSuffix(trimPrefix(name, prefix), "/"),
          ];
        }
      }
      marker = page.nextMarker;
      if (marker === null) {
        return names;
      }
    }
  }

  // presignPut carries the header Azure requires on the PUT, so the
  // uploader stays provider-agnostic.
  async presignPut(_ctx: AbortSignal, key: string): Promise<UploadRequest> {
    if (this.container === "") {
      throw new PortError("azure store: container name not set");
    }
    let url: string;
    try {
      url = signBlobSas(
        this.container,
        key,
        { create: true, write: true },
        15n * 60n * 1_000_000_000n,
      );
    } catch (err) {
      throw errorf("error generating SAS URL: %w", err);
    }
    return new UploadRequest({
      url,
      method: "PUT",
      headers: new Map([["x-ms-blob-type", "BlockBlob"]]),
    });
  }
}
