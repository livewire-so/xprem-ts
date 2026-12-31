// Port of internal/assets/assets.go.

import { configLogger } from "../../config/config.ts";
import { requireBucket, closeReader, readAllBytes } from "../bucket/bucket.ts";
import type { CDN } from "../cdn/cdn.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { errorsIs } from "../types/errors.ts";
import {
  Asset,
  type Platform,
  type PlatformMetadata,
  type Update,
} from "../types/types.ts";
import { assetContentType } from "../update/asset_content_type.ts";
import { errUpdateMetadataMissing, getMetadata } from "../update/updates.ts";

export class AssetsRequest {
  appId = "";
  branch = "";
  assetName = "";
  runtimeVersion = "";
  platform: Platform = "";
  requestId = "";
  update: Update | null = null;

  constructor(init?: Partial<AssetsRequest>) {
    Object.assign(this, init);
  }
}

export class AssetsResponse {
  statusCode = 0;
  headers: Map<string, string> | null = null;
  body: Uint8Array | null = null;
  contentType = "";
  url = "";

  constructor(init?: Partial<AssetsResponse>) {
    Object.assign(this, init);
  }
}

// validatedAsset is the outcome of the shared request validation: the update
// the asset is served from and its manifest entry.
export class validatedAsset {
  update: Update | null = null;
  isLaunchAsset = false;
  assetMetadata: Asset = new Asset();

  constructor(init?: Partial<validatedAsset>) {
    Object.assign(this, init);
  }
}

// validateAssetRequest runs the checks common to both delivery paths and must
// stay their single entry point: the URL path hands req.AssetName to the CDN
// layer, which builds (and for CloudFront signs) whatever key it is given,
// and the file path would otherwise proxy internal objects like
// update-metadata.json living next to real assets. A non-nil response means
// the request must be refused as-is.
export async function validateAssetRequest(
  ctx: AbortSignal,
  req: AssetsRequest,
): Promise<[validatedAsset, AssetsResponse | null]> {
  const requestId = req.requestId;

  if (req.assetName === "") {
    configLogger().printf("[RequestID: %s] No asset name provided", requestId);
    return [
      new validatedAsset(),
      new AssetsResponse({ statusCode: 400, body: utf8Bytes("No asset name provided") }),
    ];
  }

  if (req.runtimeVersion === "") {
    configLogger().printf("[RequestID: %s] No runtime version provided", requestId);
    return [
      new validatedAsset(),
      new AssetsResponse({
        statusCode: 400,
        body: utf8Bytes("No runtime version provided"),
      }),
    ];
  }

  if (req.update === null) {
    // The service resolves the update and 404s before reaching here, so
    // a nil Update means "no matching update". Guard it rather than
    // dereferencing into a SIGSEGV below.
    configLogger().printf("[RequestID: %s] No update found", requestId);
    return [
      new validatedAsset(),
      new AssetsResponse({ statusCode: 404, body: utf8Bytes("No update found") }),
    ];
  }

  let metadata;
  try {
    metadata = await getMetadata(ctx, req.update);
  } catch (err) {
    if (errorsIs(err, errUpdateMetadataMissing)) {
      // No metadata means no manifest ever advertised this asset: answer
      // like any unknown asset instead of surfacing a server error.
      configLogger().printf("[RequestID: %s] %v", requestId, err);
      return [
        new validatedAsset(),
        new AssetsResponse({ statusCode: 404, body: utf8Bytes("Asset not found") }),
      ];
    }
    configLogger().printf("[RequestID: %s] Error getting metadata: %v", requestId, err);
    return [
      new validatedAsset(),
      new AssetsResponse({
        statusCode: 500,
        body: utf8Bytes("Error getting metadata"),
      }),
    ];
  }

  let platformMetadata: PlatformMetadata | null = null;
  let platformErr: unknown = null;
  try {
    platformMetadata = metadata.metadataJson.fileMetadata.platformMetadata(req.platform);
  } catch (err) {
    platformErr = err;
  }
  if (platformMetadata === null || platformMetadata.bundle === "") {
    configLogger().printf(
      "[RequestID: %s] Error getting platform metadata: %v",
      requestId,
      platformErr,
    );
    return [
      new validatedAsset(),
      new AssetsResponse({ statusCode: 400, body: utf8Bytes("Platform not supported") }),
    ];
  }
  const isLaunchAsset = platformMetadata.bundle === req.assetName;

  let assetMetadata = new Asset();
  for (const asset of platformMetadata.assets ?? []) {
    if (asset.path === req.assetName) {
      assetMetadata = asset;
    }
  }

  if (!isLaunchAsset && assetMetadata.path === "" && assetMetadata.ext === "") {
    configLogger().printf(
      "[RequestID: %s] Asset not found in metadata: %s",
      requestId,
      req.assetName,
    );
    return [
      new validatedAsset(),
      new AssetsResponse({ statusCode: 404, body: utf8Bytes("Asset not found") }),
    ];
  }

  return [
    new validatedAsset({ update: req.update, isLaunchAsset, assetMetadata }),
    null,
  ];
}

// ExpoProtocolHeaders are the response headers every served asset carries,
// blob or legacy.
export function expoProtocolHeaders(): Map<string, string> {
  return new Map([
    ["expo-protocol-version", "1"],
    ["expo-sfv-version", "0"],
    ["Cache-Control", "public, max-age=31536000"],
  ]);
}

export async function handleAssetsWithFile(
  ctx: AbortSignal,
  req: AssetsRequest,
): Promise<AssetsResponse> {
  const [validated, errResp] = await validateAssetRequest(ctx, req);
  if (errResp !== null) {
    return errResp;
  }

  let asset;
  try {
    asset = await requireBucket().updateStore?.getFile(
      ctx,
      validated.update as Update,
      req.assetName,
    );
  } catch (err) {
    configLogger().printf("[RequestID: %s] Error getting asset: %v", req.requestId, err);
    return new AssetsResponse({
      statusCode: 500,
      body: utf8Bytes("Error getting asset"),
    });
  }
  if (asset === null || asset === undefined) {
    configLogger().printf("[RequestID: %s] Resolved file is nil", req.requestId);
    return new AssetsResponse({
      statusCode: 500,
      body: utf8Bytes("Resolved file is nil"),
    });
  }

  let buffer: Uint8Array;
  try {
    buffer = await readAllBytes(asset.reader);
  } catch (err) {
    configLogger().printf(
      "[RequestID: %s] Error converting asset to buffer: %v",
      req.requestId,
      err,
    );
    // Go returns the response AND the error; the throw carries the
    // error, and the 500 shape is what the handler renders from it.
    throw err;
  } finally {
    await closeReader(asset.reader);
  }

  const contentType = assetContentType(validated.assetMetadata.ext, validated.isLaunchAsset);

  const headers = expoProtocolHeaders();
  headers.set("Content-Type", contentType);

  return new AssetsResponse({
    statusCode: 200,
    headers,
    contentType,
    body: buffer,
  });
}

export async function handleAssetsWithUrl(
  ctx: AbortSignal,
  req: AssetsRequest,
  resolvedCdn: CDN,
): Promise<AssetsResponse> {
  const [validated, errResp] = await validateAssetRequest(ctx, req);
  if (errResp !== null) {
    return errResp;
  }

  let redirectUrl: string;
  try {
    redirectUrl = await resolvedCdn.computeRedirectionUrlForAsset(
      req.appId,
      req.branch,
      req.runtimeVersion,
      (validated.update as Update).updateId,
      req.assetName,
    );
  } catch (err) {
    configLogger().printf(
      "[RequestID: %s] Error computing redirection URL: %v",
      req.requestId,
      err,
    );
    throw err;
  }
  return new AssetsResponse({
    statusCode: 200,
    headers: expoProtocolHeaders(),
    url: redirectUrl,
  });
}
