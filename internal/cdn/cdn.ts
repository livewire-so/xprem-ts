// Port of internal/cdn/cdn.go. Selection order is contractual:
// CloudFront, then an explicitly configured generic base URL, then
// the direct-to-storage modes (gcs, s3, azure). Compute methods are
// async because CloudFront/GCS signing touches WebCrypto
// (PORTING.md section 6 interface rule); availability stays sync,
// as in Go.

import { configLogger, getEnv } from "../../config/config.ts";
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

// BucketKeys is the internal/bucket surface the CDN builders use.
// TODO(port): import from internal/bucket/keys.ts when it ports;
// the default below reproduces keys.go exactly so signed URLs name
// the objects the bucket backend writes (staged/CAS layout included)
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

let s3KeyPrefixDeprecationLogged = false;

const defaultBucketKeys: BucketKeys = {
  // ResolveKeyPrefix: BUCKET_KEY_PREFIX, falling back to the legacy
  // S3_KEY_PREFIX, normalized to end with "/" when non-empty.
  // Panics (throws) on unsafe values to fail fast on operator
  // misconfiguration that could let the local backend escape.
  resolveKeyPrefix(): string {
    let prefix = getEnv("BUCKET_KEY_PREFIX");
    if (prefix === "") {
      // TODO: remove S3_KEY_PREFIX backward-compat once users
      // migrated to BUCKET_KEY_PREFIX
      prefix = getEnv("S3_KEY_PREFIX");
      if (prefix !== "" && !s3KeyPrefixDeprecationLogged) {
        s3KeyPrefixDeprecationLogged = true;
        configLogger().printf(
          "%s",
          "WARNING: S3_KEY_PREFIX is deprecated and will be removed in a future release; use BUCKET_KEY_PREFIX instead",
        );
      }
    }
    if (prefix === "") {
      return "";
    }
    if (prefix.includes("\\")) {
      throw new PortError("bucket key prefix must not contain '\\' characters");
    }
    if (prefix.startsWith("/")) {
      throw new PortError(
        "bucket key prefix must not be absolute (starts with '/')",
      );
    }
    for (const segment of prefix.split("/")) {
      if (segment === "..") {
        throw new PortError("bucket key prefix must not contain '..' segments");
      }
    }
    if (!prefix.endsWith("/")) {
      prefix += "/";
    }
    return prefix;
  },
  blobObjectKey(appId: string, hash: string): string {
    return appId + "/cas/" + hash;
  },
  bsDiffObjectKey(
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): string {
    return (
      appId + "/bsdiff/" + branch + "/" + targetUpdateUUID + "/" + sourceUpdateUUID
    );
  },
};

// CloudfrontKeySource is the internal/keyStore surface cloudfront.go
// uses. TODO(port): import from internal/keyStore/keyStore.ts when
// it ports; the default in cloudfront.ts reproduces its env-source
// selection, with the Secrets Manager read behind fetchSecret
export interface CloudfrontKeySource {
  hasPrivateCloudfrontKey(): boolean;
  getPrivateCloudfrontKey(): string;
}

// CdnDeps is the composition-root seam.
export interface CdnDeps {
  // Signing clock (CloudFront expiry); system clock by default.
  // S3/GCS/Azure signing reads the objectstore clock.
  clock?: Clock;
  bucketKeys?: BucketKeys;
  cloudfrontKey?: CloudfrontKeySource;
  // AWS Secrets Manager read for the CloudFront key
  // (providers/aws FetchSecret): "" when unreadable, never a key.
  fetchSecret?: (secretName: string) => string;
  // PEM file read for PRIVATE_CLOUDFRONT_KEY_PATH; "" on failure.
  // Absent while a PEM path is the selected key source, CloudFront
  // stays selected and signing fails explicitly naming the unwired
  // seam — it never silently falls back to another CDN mode.
  readPemFile?: (path: string) => string;
}

let deps: CdnDeps = {};

export function initCdn(cdnDeps: CdnDeps): void {
  deps = cdnDeps;
}

export function resetCdnDepsForTest(): void {
  deps = {};
  s3KeyPrefixDeprecationLogged = false;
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
