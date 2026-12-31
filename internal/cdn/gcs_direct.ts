// Port of internal/cdn/gcs_direct.go. Signed URLs are the pure
// GOOG4-RSA-SHA256 implementation in internal/objectstore/gcs.ts.

import { getEnv } from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import { signedUrl } from "../objectstore/gcs.ts";
import { bucketKeys, errPatchRedirectUnsupported, type CDN } from "./cdn.ts";

export class GCSDirectCDN implements CDN {
  isCdnAvailable(): boolean {
    return (
      getEnv("STORAGE_MODE") === "gcs" &&
      getEnv("GCS_BUCKET_NAME") !== "" &&
      getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64") !== ""
    );
  }

  async computeRedirectionUrlForAsset(
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    asset: string,
  ): Promise<string> {
    const bucketName = getEnv("GCS_BUCKET_NAME");
    // Must match the full object key that the bucket backend
    // writes: {BUCKET_KEY_PREFIX}{appId}/{branch}/{rv}/{updateId}/
    // {asset}. Dropping the prefix here points the signed URL at a
    // non-existent object.
    const key =
      bucketKeys().resolveKeyPrefix() +
      sprintf("%s/%s/%s/%s/%s", appId, branch, runtimeVersion, updateId, asset);
    return signedUrl(bucketName, key, "GET", "", 15n * 60n * 1_000_000_000n);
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
    const bucketName = getEnv("GCS_BUCKET_NAME");
    const key =
      bucketKeys().resolveKeyPrefix() + bucketKeys().blobObjectKey(appId, hash);
    return signedUrl(bucketName, key, "GET", "", 15n * 60n * 1_000_000_000n);
  }
}
