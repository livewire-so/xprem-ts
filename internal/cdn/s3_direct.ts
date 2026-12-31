// Port of internal/cdn/s3_direct.go. Presigning is the pure SigV4
// implementation in internal/objectstore/s3.ts.

import { getEnv } from "../../config/config.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { presignS3ObjectUrl } from "../objectstore/s3.ts";
import { bucketKeys, errPatchRedirectUnsupported, type CDN } from "./cdn.ts";

// S3DirectCDN redirects asset requests to presigned URLs served
// directly by S3, the S3 counterpart of GCSDirectCDN: the bucket
// stays private and S3 validates each URL.
export class S3DirectCDN implements CDN {
  isCdnAvailable(): boolean {
    if (getEnv("STORAGE_MODE") !== "s3" || getEnv("S3_BUCKET_NAME") === "") {
      return false;
    }
    // Opt-out for buckets on an endpoint devices cannot reach (a
    // MinIO on a private network): the server keeps streaming
    // assets itself.
    if (getEnv("DISABLE_S3_DIRECT_CDN") === "true") {
      return false;
    }
    return true;
  }

  async computeRedirectionUrlForAsset(
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    asset: string,
  ): Promise<string> {
    // Must match the full object key that the bucket backend
    // writes: {BUCKET_KEY_PREFIX}{appId}/{branch}/{rv}/{updateId}/
    // {asset}. Dropping the prefix here points the signed URL at a
    // non-existent object.
    const key =
      bucketKeys().resolveKeyPrefix() +
      sprintf("%s/%s/%s/%s/%s", appId, branch, runtimeVersion, updateId, asset);
    return presignGetObject(key);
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
    return presignGetObject(
      bucketKeys().resolveKeyPrefix() + bucketKeys().blobObjectKey(appId, hash),
    );
  }
}

async function presignGetObject(key: string): Promise<string> {
  // Go builds the client first ("error getting S3 client") and
  // presigns second ("error presigning URL"); config resolution
  // here cannot fail, so credential/signing failures take the
  // presigning wrap. context.TODO() in Go: no deadline, no
  // cancellation (PORTING.md section 7).
  try {
    return await presignS3ObjectUrl(
      "GET",
      getEnv("S3_BUCKET_NAME"),
      key,
      15 * 60,
    );
  } catch (err) {
    throw errorf("error presigning URL: %w", err);
  }
}
