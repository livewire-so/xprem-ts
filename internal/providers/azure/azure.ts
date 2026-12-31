// Port of internal/providers/azure/azure.go.
//
// SAS signing is pure HMAC-SHA256 with the account key and is implemented
// here (string-to-sign verified against the Azure SDK's output). The blob
// data-plane client is the SDK surface objectstore consumes; no Azure SDK
// dependency is added, so the client sits behind the AzureBlobClient seam
// the composition root injects.
// TODO(port): runtime Azure blob data-plane client behind the
// AzureBlobClient seam (shared-key signing of blob REST calls), or a
// recorded dependency decision for an Azure SDK (stage-5 integration).
// Until the seam is injected, getClient fails closed instead of
// handing out a placeholder client that only fails at first use.

import { getEnv } from "../../../config/config.ts";
import { base64StdDecode, base64StdEncode } from "../../gostd/encoding_base64.ts";
import { Sha256 } from "../../gostd/crypto_sha256.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { pathEscape, queryEscape } from "../../gostd/net_url.ts";
import { trimSuffix, utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano } from "../../gostd/time.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { PortError } from "../../types/errors.ts";

// BlobPermissions mirrors sas.BlobPermissions; String() order is the SDK's
// canonical r,a,c,w,d,x,l,t,m,e,o,p,i sequence (verified against the SDK).
export class BlobPermissions {
  read = false;
  add = false;
  create = false;
  write = false;
  delete = false;
  deletePreviousVersion = false;
  list = false;
  tag = false;
  move = false;
  execute = false;
  ownership = false;
  permissions = false;
  setImmutabilityPolicy = false;

  constructor(init?: Partial<BlobPermissions>) {
    Object.assign(this, init);
  }

  toString(): string {
    let out = "";
    if (this.read) out += "r";
    if (this.add) out += "a";
    if (this.create) out += "c";
    if (this.write) out += "w";
    if (this.delete) out += "d";
    if (this.deletePreviousVersion) out += "x";
    if (this.list) out += "l";
    if (this.tag) out += "t";
    if (this.move) out += "m";
    if (this.execute) out += "e";
    if (this.ownership) out += "o";
    if (this.permissions) out += "p";
    if (this.setImmutabilityPolicy) out += "i";
    return out;
  }
}

// SharedKeyCredential mirrors azblob.SharedKeyCredential: account name plus
// the base64-decoded account key. Construction validates the key the way
// azblob.NewSharedKeyCredential does (base64 decode; empty name/key is
// rejected by sharedKeyCredential before this point, as in Go).
export class SharedKeyCredential {
  accountName: string;
  // The decoded account key never leaves this object: signing happens
  // through signStringToSign, so no caller can read or log the key.
  #accountKey: Uint8Array;

  constructor(accountName: string, accountKeyBase64: string) {
    this.accountName = accountName;
    try {
      this.#accountKey = base64StdDecode(accountKeyBase64);
    } catch (err) {
      // azblob.NewSharedKeyCredential's error, returned unwrapped by
      // both Go call sites (GetClient and SignBlobSAS).
      throw new PortError(
        sprintf(
          "failed to decode account key: %v",
          err instanceof Error ? err.message : String(err),
        ),
        { causes: [err] },
      );
    }
  }

  // signStringToSign returns the base64 HMAC-SHA256 SAS signature.
  signStringToSign(stringToSign: string): string {
    return base64StdEncode(hmacSha256(this.#accountKey, utf8Bytes(stringToSign)));
  }
}

// AzureBlobClient is the azblob.Client surface this package hands out.
// The objectstore shard defines the operations it calls; this seam only
// carries construction inputs until that client lands.
export interface AzureBlobClient {
  serviceUrl: string;
  credential: SharedKeyCredential;
}

export interface AzureProviderDeps {
  clock?: Clock;
  // Constructs the data-plane client; default returns the seam value
  // above (construction only, no network), matching
  // azblob.NewClientWithSharedKeyCredential's offline construction.
  newClient?: (
    serviceUrl: string,
    credential: SharedKeyCredential,
  ) => AzureBlobClient;
}

function unimplementedClient(): AzureBlobClient {
  throw new PortError(
    "TODO(port): Azure blob data-plane client is not implemented; " +
      "inject newClient through initAzureProvider (stage-5 integration)",
  );
}

let deps: Required<AzureProviderDeps> = {
  clock: systemClock,
  newClient: unimplementedClient,
};

export function initAzureProvider(next: AzureProviderDeps): void {
  deps = {
    clock: next.clock ?? systemClock,
    newClient: next.newClient ?? unimplementedClient,
  };
  // A new composition root means a new client, as a process restart would.
  azClient = null;
  azClientErr = null;
  azClientInitialized = false;
}

let azClient: AzureBlobClient | null = null;
let azClientErr: PortError | null = null;
let azClientInitialized = false;

// resolveServiceUrl returns the blob service endpoint: AZURE_BLOB_ENDPOINT
// when set (Azurite, private endpoints), otherwise the standard public
// endpoint derived from the account name.
export function resolveServiceUrl(): string {
  const endpoint = getEnv("AZURE_BLOB_ENDPOINT");
  if (endpoint !== "") {
    return trimSuffix(endpoint, "/");
  }
  const accountName = getEnv("AZURE_STORAGE_ACCOUNT_NAME");
  if (accountName === "") {
    return "";
  }
  return sprintf("https://%s.blob.core.windows.net", accountName);
}

export function sharedKeyCredential(): SharedKeyCredential {
  const accountName = getEnv("AZURE_STORAGE_ACCOUNT_NAME");
  const accountKey = getEnv("AZURE_STORAGE_ACCOUNT_KEY");
  if (accountName === "" || accountKey === "") {
    throw new PortError(
      "AZURE_STORAGE_ACCOUNT_NAME or AZURE_STORAGE_ACCOUNT_KEY not set",
    );
  }
  return new SharedKeyCredential(accountName, accountKey);
}

export function getClient(): AzureBlobClient {
  if (!azClientInitialized) {
    azClientInitialized = true;
    try {
      const cred = sharedKeyCredential();
      const serviceUrl = resolveServiceUrl();
      if (serviceUrl === "") {
        throw new PortError("unable to resolve the Azure blob service URL");
      }
      // azblob.NewClientWithSharedKeyCredential parses the service URL
      // at construction; a malformed endpoint fails here, not at the
      // first blob operation.
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(serviceUrl);
      } catch (err) {
        throw new PortError(
          sprintf(
            "error initializing Azure blob client: failed to parse service URL: %v",
            err instanceof Error ? err.message : String(err),
          ),
          { causes: [err] },
        );
      }
      if (
        (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") ||
        parsedUrl.host === ""
      ) {
        throw new PortError(
          sprintf(
            "error initializing Azure blob client: invalid service URL %q",
            serviceUrl,
          ),
        );
      }
      try {
        azClient = deps.newClient(serviceUrl, cred);
      } catch (err) {
        throw new PortError(
          sprintf(
            "error initializing Azure blob client: %v",
            err instanceof Error ? err.message : String(err),
          ),
          { causes: [err] },
        );
      }
    } catch (err) {
      azClientErr =
        err instanceof PortError
          ? err
          : new PortError(String(err), { causes: [err] });
    }
  }
  if (azClientErr !== null) {
    throw azClientErr;
  }
  return azClient as AzureBlobClient;
}

// hmacSha256 is the pure HMAC over gostd SHA-256 (sync; SAS signing is
// not a WebCrypto boundary, PORTING.md section 9 / D-22).
export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockSize = 64;
  let keyBlock = key;
  if (keyBlock.length > blockSize) {
    const h = new Sha256();
    h.update(keyBlock);
    keyBlock = h.digest();
  }
  const inner = new Uint8Array(blockSize + data.length);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    const k = i < keyBlock.length ? keyBlock[i] : 0;
    inner[i] = k ^ 0x36;
    outerPad[i] = k ^ 0x5c;
  }
  inner.set(data, blockSize);
  const innerHash = new Sha256();
  innerHash.update(inner);
  const outer = new Uint8Array(blockSize + 32);
  outer.set(outerPad, 0);
  outer.set(innerHash.digest(), blockSize);
  const outerHash = new Sha256();
  outerHash.update(outer);
  return outerHash.digest();
}

// The SAS version the pinned Azure SDK signs with (sv parameter and the
// string-to-sign version field); verified against SDK output.
export const sasVersion = "2026-06-06";

function formatSasTime(unixNanos: bigint): string {
  // The SDK formats with "2006-01-02T15:04:05Z", truncating fractions.
  const seconds = unixNanos / 1_000_000_000n;
  return formatRFC3339Nano(seconds * 1_000_000_000n);
}

// signBlobSas returns a full SAS URL for a single blob. Signing is pure
// HMAC with the account key, no network call involved. The start time
// sits in the past to tolerate clock skew between this server and Azure.
// expiryNs is Go's time.Duration (nanoseconds).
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
  if (containerName === "") {
    throw new PortError("error signing SAS: container name must not be empty");
  }
  const permissionString = permissions.toString();
  if (permissionString === "") {
    // The SDK refuses to sign a SAS that grants nothing.
    throw new PortError("error signing SAS: permissions must not be empty");
  }
  const nowNs = deps.clock.nowWallNs();
  const startTime = formatSasTime(nowNs - 5n * 60n * 1_000_000_000n);
  const expiryTime = formatSasTime(nowNs + expiryNs);
  // Blob SAS string-to-sign (service version >= 2020-12-06): signed
  // permissions, start, expiry, canonicalized resource, identifier, IP,
  // protocol, version, resource, snapshot time, encryption scope, then
  // the five response-header overrides — 16 newline-joined fields.
  // An empty blobPath signs a container SAS (sr=c): the canonicalized
  // resource stops at the container, as the SDK does when BlobName is
  // empty. The URL keeps the Go wrapper's fmt shape either way.
  const signedResource = blobPath === "" ? "c" : "b";
  const canonicalizedResource =
    blobPath === ""
      ? `/blob/${cred.accountName}/${containerName}`
      : `/blob/${cred.accountName}/${containerName}/${blobPath}`;
  const stringToSign = [
    permissionString,
    startTime,
    expiryTime,
    canonicalizedResource,
    "",
    "",
    protocol,
    sasVersion,
    signedResource,
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ].join("\n");
  let signature: string;
  try {
    signature = cred.signStringToSign(stringToSign);
  } catch (err) {
    throw new PortError(
      sprintf(
        "error signing SAS: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  // Go url.Values.Encode: keys sorted, query escaping.
  const params: [string, string][] = [
    ["se", expiryTime],
    ["sig", signature],
    ["sp", permissionString],
    ["spr", protocol],
    ["sr", signedResource],
    ["st", startTime],
    ["sv", sasVersion],
  ];
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = params
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
  return sprintf(
    "%s/%s/%s?%s",
    serviceUrl,
    containerName,
    escapeBlobPath(blobPath),
    query,
  );
}

// escapeBlobPath escapes each path segment while keeping the "/"
// separators, matching how the SDK clients build blob URLs.
export function escapeBlobPath(blobPath: string): string {
  return blobPath
    .split("/")
    .map((segment) => pathEscape(segment))
    .join("/");
}
