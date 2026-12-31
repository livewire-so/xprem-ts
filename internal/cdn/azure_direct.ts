// Port of internal/cdn/azure_direct.go. SAS signing is the pure
// implementation in internal/objectstore/azure.ts.

import { getEnv } from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import { signBlobSas } from "../objectstore/azure.ts";
import { bucketKeys, errPatchRedirectUnsupported, type CDN } from "./cdn.ts";

// AzureBlobDirectCDN redirects asset requests to SAS URLs served
// directly by Azure Blob Storage, the Azure counterpart of
// GCSDirectCDN: the container stays private and the storage
// validates each URL. Azure has no native CDN with per-URL signed
// access, so edge caching requires the generic CDN in front of a
// public container instead.
export class AzureBlobDirectCDN implements CDN {
  isCdnAvailable(): boolean {
    return (
      getEnv("STORAGE_MODE") === "azure" &&
      getEnv("AZURE_BLOB_CONTAINER_NAME") !== "" &&
      getEnv("AZURE_STORAGE_ACCOUNT_NAME") !== "" &&
      getEnv("AZURE_STORAGE_ACCOUNT_KEY") !== ""
    );
  }

  async computeRedirectionUrlForAsset(
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    asset: string,
  ): Promise<string> {
    const containerName = getEnv("AZURE_BLOB_CONTAINER_NAME");
    // Must match the full blob key that the bucket backend writes:
    // {BUCKET_KEY_PREFIX}{appId}/{branch}/{rv}/{updateId}/{asset}.
    // Dropping the prefix here points the SAS URL at a non-existent
    // blob.
    const key =
      bucketKeys().resolveKeyPrefix() +
      sprintf("%s/%s/%s/%s/%s", appId, branch, runtimeVersion, updateId, asset);
    return signBlobSas(
      containerName,
      key,
      { read: true },
      15n * 60n * 1_000_000_000n,
    );
  }

  async computeRedirectionUrlForPatch(
    _appId: string,
    _branch: string,
    _targetUpdateUUID: string,
    _sourceUpdateUUID: string,
  ): Promise<string> {
    throw errPatchRedirectUnsupported;
  }

  async computeRedirectionUrlForBlob(
    appId: string,
    hash: string,
  ): Promise<string> {
    const containerName = getEnv("AZURE_BLOB_CONTAINER_NAME");
    const key =
      bucketKeys().resolveKeyPrefix() + bucketKeys().blobObjectKey(appId, hash);
    return signBlobSas(
      containerName,
      key,
      { read: true },
      15n * 60n * 1_000_000_000n,
    );
  }
}
