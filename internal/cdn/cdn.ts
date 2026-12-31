// Port of internal/cdn/cdn.go. Selection order is contractual:
// CloudFront, then an explicitly configured generic base URL, then
// the direct-to-storage modes (gcs, s3, azure). Compute methods are
// async because CloudFront/GCS signing touches WebCrypto
// (PORTING.md section 6 interface rule); availability stays sync,
// as in Go.

import { getEnv } from "../../config/config.ts";
import {
  blobObjectKey,
  bsDiffObjectKey,
  resolveKeyPrefix,
} from "../bucket/keys.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { AzureBlobDirectCDN } from "./azure_direct.ts";
import { CloudfrontCDN } from "./cloudfront.ts";
import { GCSDirectCDN } from "./gcs_direct.ts";
import { GenericCDN } from "./generic.ts";
import { S3DirectCDN } from "./s3_direct.ts";

// errPatchRedirectUnsupported is returned by the direct-to-storage
// modes: a bare bucket cannot add the response headers a bundle
// patch needs. Identity is the check (errorsIs), as in Go.
export const errPatchRedirectUnsupported = new PortError(
  "this CDN mode cannot serve bundle patches",
  { code: "ErrPatchRedirectUnsupported" },
);

export interface CDN {
  isCdnAvailable(): boolean;
  // computeRedirectionUrlForAsset mirrors the v2 bucket layout:
  // {keyPrefix}{appId}/{branch}/{runtimeVersion}/{updateId}/{asset}.
  // Missing the appId segment produces a 404 against S3/CloudFront
  // and GCS-direct (objects are not at the top level anymore).
  computeRedirectionUrlForAsset(
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    asset: string,
  ): Promise<string>;
  // computeRedirectionUrlForBlob signs {keyPrefix}{appId}/cas/{hash}.
  computeRedirectionUrlForBlob(appId: string, hash: string): Promise<string>;
  // computeRedirectionUrlForPatch signs
  // {keyPrefix}{appId}/bsdiff/{branch}/{targetUpdateUUID}/{sourceUpdateUUID}.
  computeRedirectionUrlForPatch(
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<string>;
}

// BucketKeys is the internal/bucket surface the CDN builders use;
// the default is the home package (internal/bucket/keys.ts), so
// signed URLs name exactly the objects the bucket backend writes.
// CdnDeps.bucketKeys overrides it in tests.
export interface BucketKeys {
  resolveKeyPrefix(): string;
  blobObjectKey(appId: string, hash: string): string;
  bsDiffObjectKey(
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): string;
}

const defaultBucketKeys: BucketKeys = {
  resolveKeyPrefix,
  blobObjectKey,
  bsDiffObjectKey,
};

// CloudfrontKeySource is the internal/keyStore surface cloudfront.go
// uses. Selection (has) stays sync as in Go — env-source presence
// only — while key material is read async at sign time from the
// keyStore home package (its mode selection and warnings are the
// source of truth there).
export interface CloudfrontKeySource {
  hasPrivateCloudfrontKey(): boolean;
  getPrivateCloudfrontKey(): Promise<string>;
}

// CdnDeps is the composition-root seam.
export interface CdnDeps {
  // Signing clock (CloudFront expiry); system clock by default.
  // S3/GCS/Azure signing reads the objectstore clock.
  clock?: Clock;
  bucketKeys?: BucketKeys;
  cloudfrontKey?: CloudfrontKeySource;
  // Legacy overrides for the CloudFront key reads; absent, the
  // keyStore home package reads the secret/PEM through its own
  // composition. A selected-but-unreadable key keeps CloudFront
  // selected and signing fails explicitly — never a silent fallback
  // to another CDN mode.
  fetchSecret?: (secretName: string) => string;
  readPemFile?: (path: string) => string;
}

let deps: CdnDeps = {};

export function initCdn(cdnDeps: CdnDeps): void {
  deps = cdnDeps;
}

export function resetCdnDepsForTest(): void {
  deps = {};
}

// Package-internal accessors for the driver files.
export function cdnDeps(): CdnDeps {
  return deps;
}

export function cdnClock(): Clock {
  return deps.clock ?? systemClock;
}

export function bucketKeys(): BucketKeys {
  return deps.bucketKeys ?? defaultBucketKeys;
}

export function supportsPatchRedirect(): boolean {
  const cdn = getCdn();
  return cdn instanceof CloudfrontCDN || cdn instanceof GenericCDN;
}

let cdnInstance: CDN | null = null;
let cdnOnceDone = false;

export function getCdn(): CDN | null {
  if (!cdnOnceDone) {
    // sync.Once semantics: a panic inside selection still marks the
    // Once done, leaving the instance as it was (null).
    try {
      const cloudfrontCDN = new CloudfrontCDN();
      if (cloudfrontCDN.isCdnAvailable()) {
        cdnInstance = cloudfrontCDN;
        return cdnInstance;
      }
      // An explicitly configured CDN base URL wins over the implicit
      // direct-to-storage modes: gcs-direct is available on any GCS
      // deployment with signing credentials, so it would otherwise
      // always shadow a deliberate CDN_BASE_URL configuration.
      const genericCDN = new GenericCDN();
      if (genericCDN.isCdnAvailable()) {
        cdnInstance = genericCDN;
        return cdnInstance;
      }
      const gcsCDN = new GCSDirectCDN();
      if (gcsCDN.isCdnAvailable()) {
        cdnInstance = gcsCDN;
        return cdnInstance;
      }
      const s3CDN = new S3DirectCDN();
      if (s3CDN.isCdnAvailable()) {
        cdnInstance = s3CDN;
        return cdnInstance;
      }
      const azureCDN = new AzureBlobDirectCDN();
      if (azureCDN.isCdnAvailable()) {
        cdnInstance = azureCDN;
      }
    } finally {
      cdnOnceDone = true;
    }
  }
  return cdnInstance;
}

export function resetCdnInstance(): void {
  cdnInstance = null;
  cdnOnceDone = false;
}

// resolvedType names the CDN the server actually resolved at boot:
// "cloudfront", "gcs-direct", "s3-direct", "azure-direct",
// "generic", or "" when assets are served directly.
export function resolvedType(): string {
  const cdn = getCdn();
  if (cdn instanceof CloudfrontCDN) {
    return "cloudfront";
  }
  if (cdn instanceof GCSDirectCDN) {
    return "gcs-direct";
  }
  if (cdn instanceof S3DirectCDN) {
    return "s3-direct";
  }
  if (cdn instanceof AzureBlobDirectCDN) {
    return "azure-direct";
  }
  if (cdn instanceof GenericCDN) {
    return "generic";
  }
  return "";
}
