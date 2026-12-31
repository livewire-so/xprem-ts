// Port of internal/bucket/keys.go.

import { getEnv } from "../../config/config.ts";
import { configLogger } from "../../config/config.ts";
import { base64RawUrlStrictDecode } from "../gostd/encoding_base64.ts";
import { errorf } from "../gostd/fmt.ts";
import { byteLength } from "../gostd/strings.ts";
import { isControl } from "../gostd/unicode.ts";
import { validateKey } from "../objectstore/store.ts";
import type { Update } from "../types/types.ts";
import { updateFileKey } from "./updates.ts";

export const maxSegmentLen = 128;
export const casDir = "cas";
export const bsDiffDir = "bsdiff";
export const sourcemapsDir = "sourcemaps";
export const uploadsDir = ".uploads";
export const blobHashLength = 43;

let s3KeyPrefixDeprecationOnce = false;

// validateSegment accepts one identifier (branch, runtimeVersion, updateId,
// migrationId) as a single key segment.
export function validateSegment(name: string, value: string): void {
  if (value === "") {
    throw errorf("invalid %s: must not be empty", name);
  }
  // Go len() is bytes, not runes or UTF-16 units. byteLength also
  // rejects lone surrogates (TypeError), which a Go string holding
  // invalid UTF-8 would not; fail-closed on a key path.
  if (byteLength(value) > maxSegmentLen) {
    throw errorf("invalid %s: exceeds max length %d", name, maxSegmentLen);
  }
  if (value.includes("/") || value.includes("\\")) {
    throw errorf("invalid %s: must not contain path separators", name);
  }
  if (value === "." || value === "..") {
    throw errorf("invalid %s: reserved name", name);
  }
  for (const ch of value) {
    const r = ch.codePointAt(0) as number;
    if (r === 0x00) {
      throw errorf("invalid %s: must not contain null bytes", name);
    }
    if (isControl(r)) {
      throw errorf("invalid %s: must not contain control characters", name);
    }
  }
}

// validateRelativePath accepts a nested file path inside an update folder.
export function validateRelativePath(name: string, value: string): void {
  try {
    validateKey(value);
  } catch (err) {
    throw errorf("invalid %s: %w", name, err);
  }
}

export function validateBranch(branch: string): void {
  validateSegment("branch", branch);
  if (reservedBranchName(branch)) {
    throw errorf("invalid branch: %q is reserved", branch);
  }
}

export function validateUpdate(u: Update | null): void {
  if (u === null) {
    throw errorf("update must not be nil");
  }
  validateUpdateRef(u.appId, u.branch, u.runtimeVersion, u.updateId);
}

export function validateUpdateRef(
  appId: string,
  branch: string,
  runtimeVersion: string,
  updateId: string,
): void {
  validateSegment("appId", appId);
  validateBranch(branch);
  validateSegment("runtimeVersion", runtimeVersion);
  validateSegment("updateId", updateId);
}

// validateUpdateUUID accepts only the canonical lowercase spelling, so one
// update cannot own two patch keys. Go parses with google/uuid and then
// requires parsed.String() === value; every non-canonical form Parse
// accepts (braced, URN, raw hex, uppercase) stringifies differently, so
// the check is exactly the canonical form.
const canonicalUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function validateUpdateUUID(name: string, value: string): void {
  if (!canonicalUuidPattern.test(value)) {
    throw errorf("invalid %s: must be a canonical lowercase UUID", name);
  }
}

export function validateBlobHash(hash: string): void {
  if (byteLength(hash) !== blobHashLength) {
    throw errorf("invalid hash: must be %d characters", blobHashLength);
  }
  // Strict rejects spellings with non-zero trailing padding bits, which
  // decode to the same digest but would mint a second CAS key.
  try {
    base64RawUrlStrictDecode(hash);
  } catch {
    throw errorf("invalid hash: must be canonical base64url");
  }
}

export function validateUploadFile(name: string, hash: string): void {
  validateRelativePath("file name", name);
  validateBlobHash(hash);
}

export function reservedBranchName(branch: string): boolean {
  return branch === casDir || branch === bsDiffDir;
}

export function updatePrefix(
  appId: string,
  branch: string,
  runtimeVersion: string,
  updateId: string,
): string {
  return appId + "/" + branch + "/" + runtimeVersion + "/" + updateId + "/";
}

// stagedUploadKey is where upload URLs write. They stay usable after the
// publish, so they must never name a key that is served.
export function stagedUploadKey(update: Update, path: string): string {
  validateRelativePath("assetPath", path);
  return updateFileKey(update, uploadsDir + "/" + path);
}

// BlobObjectKey is {appId}/cas/{hash}, without the bucket key prefix.
export function blobObjectKey(appId: string, hash: string): string {
  return appId + "/" + casDir + "/" + hash;
}

// SourcemapObjectKey is sourcemaps/{appId}/{hash}.map. Maps live outside an
// app's branch namespace, so existing branches named sourcemaps stay usable.
export function sourcemapObjectKey(appId: string, hash: string): string {
  return sourcemapsDir + "/" + appId + "/" + hash + ".map";
}

// BSDiffBranchPrefix is {appId}/bsdiff/{branch}/, under which every patch of
// the branch lives. Update ids are only unique within a branch.
export function bsDiffBranchPrefix(appId: string, branch: string): string {
  return appId + "/" + bsDiffDir + "/" + branch + "/";
}

// BSDiffObjectKey is {appId}/bsdiff/{branch}/{targetUpdateUUID}/{sourceUpdateUUID}:
// the patch that turns the source update's bundle into the target's. The
// source UUID is the last segment so a CDN edge can echo it as the
// expo-base-update-id header.
export function bsDiffObjectKey(
  appId: string,
  branch: string,
  targetUpdateUUID: string,
  sourceUpdateUUID: string,
): string {
  return bsDiffBranchPrefix(appId, branch) + targetUpdateUUID + "/" + sourceUpdateUUID;
}

// ResolveKeyPrefix returns the bucket key prefix, normalized to end with "/"
// when non-empty. It reads BUCKET_KEY_PREFIX first and falls back to the
// legacy S3_KEY_PREFIX env var. Panics on unsafe values (absolute paths or
// ".." segments) to fail-fast on operator misconfiguration that could let
// the local backend escape its BasePath.
//
// Exported because the CDN builders need the same prefix when signing
// object URLs, a CloudFront or GCS-direct URL that omits the prefix
// points to a non-existent object and 404s.
export function resolveKeyPrefix(): string {
  let prefix = getEnv("BUCKET_KEY_PREFIX");
  if (prefix === "") {
    // TODO: remove S3_KEY_PREFIX backward-compat once users migrated to BUCKET_KEY_PREFIX
    prefix = getEnv("S3_KEY_PREFIX");
    if (prefix !== "" && !s3KeyPrefixDeprecationOnce) {
      s3KeyPrefixDeprecationOnce = true;
      configLogger().printf(
        "WARNING: S3_KEY_PREFIX is deprecated and will be removed in a future release; use BUCKET_KEY_PREFIX instead",
      );
    }
  }
  if (prefix === "") {
    return "";
  }
  if (prefix.includes("\\")) {
    throw errorf("bucket key prefix must not contain '\\' characters");
  }
  if (prefix.startsWith("/")) {
    throw errorf("bucket key prefix must not be absolute (starts with '/')");
  }
  for (const seg of prefix.split("/")) {
    if (seg === "..") {
      throw errorf("bucket key prefix must not contain '..' segments");
    }
  }
  if (!prefix.endsWith("/")) {
    prefix += "/";
  }
  return prefix;
}
