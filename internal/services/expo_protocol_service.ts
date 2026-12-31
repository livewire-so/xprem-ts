// Port of internal/services/expo_protocol_service.go.
//
// Go's http.ResponseWriter parameter becomes a returned web-standard
// Response (the handler shard writes it); status, headers and body
// bytes are Go's. Signing is fail-closed: a signing failure answers
// 500 (406 for an unknown key), never an unsigned body.

import {
  AssetsRequest,
  expoProtocolHeaders,
  handleAssetsWithFile,
  handleAssetsWithUrl,
} from "../assets/assets.ts";
import { matchPattern } from "../branch/pattern.ts";
import { closeBucketFile, readAllBytes, requireReader } from "../bucket/bucket.ts";
import { validateBlobHash } from "../bucket/keys.ts";
import { getCdn } from "../cdn/cdn.ts";
import {
  isBundleDiffingCdnRedirect,
  isBundleDiffingEnabled,
  isDbMode,
} from "../../config/config.ts";
import { createHash, signRSASHA256 } from "../crypto/crypto.ts";
import { sprintf } from "../gostd/fmt.ts";
import { equalFold, trimSpace, utf8Bytes } from "../gostd/strings.ts";
import {
  errUnknownSigningKey,
  privateSigningKey,
} from "../keyStore/signing_keys.ts";
import {
  trackActiveUser,
  trackUpdateDownload,
  trackUpdateErrorUsers,
} from "../metrics/metrics.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import {
  Update,
  type ChannelResolution,
  type Platform,
  type UpdateType,
} from "../types/types.ts";
import {
  decodeUpdateManifest,
  marshalNoUpdateAvailableDirective,
  marshalRollbackDirective,
  marshalUpdateManifest,
} from "../types/types.marshal.ts";
import { assetContentType } from "../update/asset_content_type.ts";
import { parseUuid } from "../update/failed_ids.ts";
import {
  createNoUpdateAvailableDirective,
  createRollbackDirective,
} from "../update/updates.ts";
import type { AppRepository } from "./app_service.ts";
import {
  BranchResolutionRequest,
  honoursSurf,
  resolveBranchCandidates,
  type BranchRule,
} from "./branch_rules.ts";
import {
  BlockedSurf,
  collectSurfBlocks,
  surfBlockToken,
  type SurfBlockSet,
} from "./branch_surf_block.ts";
import type { ChannelRepository } from "./channel_service.ts";
import { escapeStructuredString } from "./header_dictionary.ts";
import type { PatchCache } from "./patch_cache.ts";
import {
  cachedAppConfig,
  cachedBranchSurfing,
  cachedChannelMapping,
  cachedPatchExists,
  cachedUpdateByUuid,
  cachedUpdateType,
  resolveCache,
  signatureCacheKey,
  signatureCacheTtlSeconds,
} from "./protocol_cache.ts";
import {
  logPrintf,
  servicesRandomBytes,
  type ServiceContext,
} from "./request_context.ts";
import type { BlobStore, PatchStore } from "./storage.ts";
import type { UpdateRepository, UpdateService } from "./update_service.ts";

// trackBestEffort absorbs a metrics failure: tracking is
// observability, never a reason to fail the device poll that
// triggered it. Sync throws and async rejections both land in the
// log; the poll's answer is already decided either way.
async function trackBestEffort(
  requestId: string,
  track: () => void | Promise<void>,
): Promise<void> {
  try {
    await track();
  } catch (err) {
    logPrintf("[RequestID: %s] Error tracking metrics: %v", requestId, err);
  }
}

export class ExpoProtocolService {
  appRepoInternal: AppRepository;
  channelRepoInternal: ChannelRepository;
  updateRepoInternal: UpdateRepository;
  updateServiceInternal: UpdateService;
  branchRulesInternal: BranchRule[];
  blobStoreInternal: BlobStore;
  patchStoreInternal: PatchStore;
  patchCacheInternal: PatchCache;

  constructor(
    appRepo: AppRepository,
    channelRepo: ChannelRepository,
    updateRepo: UpdateRepository,
    updateService: UpdateService,
    branchRules: BranchRule[],
    blobStore: BlobStore,
    patchStore: PatchStore,
    patchCache: PatchCache,
  ) {
    this.appRepoInternal = appRepo;
    this.channelRepoInternal = channelRepo;
    this.updateRepoInternal = updateRepo;
    this.updateServiceInternal = updateService;
    this.branchRulesInternal = branchRules;
    this.blobStoreInternal = blobStore;
    this.patchStoreInternal = patchStore;
    this.patchCacheInternal = patchCache;
  }

  // signContentBytes signs the exact bytes the response body
  // carries, so the signature can never drift from what is served.
  async signContentBytes(
    ctx: ServiceContext,
    appId: string,
    contentJson: Uint8Array,
    keyId: string,
  ): Promise<string> {
    if (keyId === "") {
      return "";
    }
    let appConfig;
    try {
      appConfig = await cachedAppConfig(ctx, this.appRepoInternal, appId);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PortError(
        sprintf("failed to fetch app config for app ID '%s': %s", appId, detail),
        { causes: [err] },
      );
    }
    const privateKey = await privateSigningKey(appConfig, keyId);
    // The key fingerprint is part of the cache key so a key rotation
    // misses the cache instead of serving a signature made with the
    // old key.
    let keyFingerprint: string;
    try {
      keyFingerprint = createHash(utf8Bytes(privateKey), "sha256", "hex");
    } catch (err) {
      throw wrapSigningError("error hashing signing key fingerprint", err);
    }
    let contentHash: string;
    try {
      contentHash = createHash(contentJson, "sha256", "hex");
    } catch (err) {
      throw wrapSigningError("error hashing signed content", err);
    }
    const cacheKey = signatureCacheKey(appId, keyFingerprint, contentHash);
    const cache = await resolveCache();
    if (cache !== null) {
      try {
        const signedHash = await cache.get(cacheKey);
        if (signedHash !== "") {
          return signedHash;
        }
      } catch {
        // A cache read failure signs fresh, never serves unsigned.
      }
    }
    let signedHash: string;
    try {
      signedHash = await signRSASHA256(contentJson, privateKey);
    } catch (err) {
      throw wrapSigningError("error signing content hash", err);
    }
    if (cache !== null) {
      try {
        await cache.set(cacheKey, signedHash, signatureCacheTtlSeconds);
      } catch {
        // Go discards the Set error.
      }
    }
    return signedHash;
  }

  async putUpdateInResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    lastUpdate: Update,
    refusedBranch: string,
  ): Promise<Response> {
    // Envelope UUID first: the most common poll (device already up
    // to date) answers without reading the composed manifest.
    if (
      params.currentUpdateId !== "" &&
      params.protocolVersion === 1n &&
      lastUpdate.updateUUID !== "" &&
      params.currentUpdateId === lastUpdate.updateUUID
    ) {
      return this.putNoUpdateAvailableInResponse(ctx, params);
    }
    let entry;
    try {
      entry = await this.updateServiceInternal.cachedManifestResponse(
        ctx,
        lastUpdate,
        params.platform,
      );
    } catch (err) {
      logPrintf("[RequestID: %s] Error composing manifest: %v", params.requestId, err);
      return httpError("Error composing manifest", 500);
    }
    if (
      params.currentUpdateId !== "" &&
      params.currentUpdateId === entry.updateUuid &&
      params.protocolVersion === 1n
    ) {
      return this.putNoUpdateAvailableInResponse(ctx, params);
    }
    let contentJson = entry.manifestJson;
    if (refusedBranch !== "") {
      // Per-request stamp on a copy, never on the cached bytes; the
      // rebuilt content gets its own signature entry by construction.
      try {
        const manifest = decodeUpdateManifest(entry.manifestJson);
        manifest.extra.branchSurfingRefused = refusedBranch;
        contentJson = utf8Bytes(marshalUpdateManifest(manifest));
      } catch (err) {
        logPrintf("[RequestID: %s] Error decoding cached manifest: %v", params.requestId, err);
        return httpError("Error composing manifest", 500);
      }
    }
    if (params.currentUpdateId !== "") {
      await trackBestEffort(params.requestId, () =>
        trackUpdateDownload(
          params.appId,
          params.platform,
          lastUpdate.runtimeVersion,
          lastUpdate.branch,
          entry.updateUuid,
          "update",
        ),
      );
    }
    const response = await this.putRawResponse(ctx, params, contentJson, "manifest");
    response.headers.set(
      "expo-manifest-filters",
      'branch="' + escapeStructuredString(lastUpdate.branch) + '"',
    );
    return response;
  }

  async putResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    contentJson: Uint8Array,
    fieldName: string,
  ): Promise<Response> {
    return this.putRawResponse(ctx, params, contentJson, fieldName);
  }

  async putRawResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    contentJson: Uint8Array,
    fieldName: string,
  ): Promise<Response> {
    let signedHash: string;
    try {
      signedHash = await this.signContentBytes(
        ctx,
        params.appId,
        contentJson,
        params.signingKeyId,
      );
    } catch (err) {
      if (errorsIs(err, errUnknownSigningKey)) {
        return httpError(errUnknownSigningKey.message, 406);
      }
      logPrintf("[RequestID: %s] Error signing content: %v", params.requestId, err);
      return httpError("Error signing content", 500);
    }
    const headers: Array<[string, string]> = [
      ["Content-Disposition", sprintf('form-data; name="%s"', fieldName)],
      ["Content-Type", "application/json"],
      ["Content-Type", "application/json; charset=utf-8"],
    ];
    if (signedHash !== "") {
      headers.push([
        "expo-signature",
        sprintf(
          'sig="%s", keyid="%s"',
          signedHash,
          escapeStructuredString(params.signingKeyId),
        ),
      ]);
    }
    let multipart: { boundary: string; body: Uint8Array };
    try {
      multipart = createMultipartResponse(headers, contentJson);
    } catch (err) {
      logPrintf("[RequestID: %s] Error creating multipart response: %v", params.requestId, err);
      return httpError("Error creating multipart response", 500);
    }
    return writeResponse(multipart, params.protocolVersion);
  }

  async putRollbackInResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
    lastUpdate: Update,
  ): Promise<Response> {
    if (params.protocolVersion === 0n) {
      return httpError("Rollback not supported in protocol version 0", 400);
    }
    if (params.embeddedUpdateId === "") {
      return httpError("No embedded update id provided", 400);
    }
    if (
      params.currentUpdateId !== "" &&
      params.currentUpdateId === params.embeddedUpdateId
    ) {
      return this.putNoUpdateAvailableInResponse(ctx, params);
    }
    // CreatedAt is nanoseconds since the epoch.
    const commitTime = formatCommitTime(lastUpdate.createdAt);
    let directiveJson: string;
    try {
      const directive = createRollbackDirective(lastUpdate, commitTime);
      directiveJson = marshalRollbackDirective(directive);
    } catch (err) {
      logPrintf("[RequestID: %s] Error creating rollback directive: %v", params.requestId, err);
      return httpError("Error creating rollback directive", 500);
    }
    await trackBestEffort(params.requestId, () =>
      trackUpdateDownload(
        params.appId,
        params.platform,
        lastUpdate.runtimeVersion,
        lastUpdate.branch,
        lastUpdate.updateId,
        "rollback",
      ),
    );
    return this.putResponse(ctx, params, utf8Bytes(directiveJson), "directive");
  }

  async putNoUpdateAvailableInResponse(
    ctx: ServiceContext,
    params: ManifestRequestParams,
  ): Promise<Response> {
    if (params.protocolVersion === 0n) {
      return httpError(
        "NoUpdateAvailable directive not available in protocol version 0",
        204,
      );
    }
    const directive = createNoUpdateAvailableDirective();
    return this.putResponse(
      ctx,
      params,
      utf8Bytes(marshalNoUpdateAvailableDirective(directive)),
      "directive",
    );
  }

  async resolveUpdateForDevice(
    ctx: ServiceContext,
    params: ManifestRequestParams,
  ): Promise<UpdateDecision> {
    let app;
    try {
      app = await cachedAppConfig(ctx, this.appRepoInternal, params.appId);
    } catch {
      logPrintf("[RequestID: %s] Unknown app id %q", params.requestId, params.appId);
      throw new ExpoProtocolError({ statusCode: 404, messageText: "Unknown app id" });
    }
    if (params.signingKeyId !== "" && !app.hasSigningKey(params.signingKeyId)) {
      throw new ExpoProtocolError({
        statusCode: 406,
        messageText: errUnknownSigningKey.message,
      });
    }

    let branchMap: ChannelResolution | null;
    try {
      branchMap = await cachedChannelMapping(
        ctx,
        this.channelRepoInternal,
        params.appId,
        params.channelName,
      );
    } catch (err) {
      logPrintf("[RequestID: %s] Error fetching channel mapping: %v", params.requestId, err);
      throw new ExpoProtocolError({
        statusCode: 500,
        messageText: sprintf("Error fetching channel mapping: %v", err),
      });
    }
    if (branchMap === null) {
      logPrintf(
        "[RequestID: %s] No branch mapping found for channel: %s",
        params.requestId,
        params.channelName,
      );
      throw new ExpoProtocolError({
        statusCode: 404,
        messageText: "No branch mapping found",
      });
    }

    const [servedBranch, lastUpdate, blockedSurfResult] =
      await this.resolveUpdateAcrossBranches(
        ctx,
        params.requestId,
        new BranchResolutionRequest({
          appId: params.appId,
          channelName: params.channelName,
          clientId: params.clientId,
          platform: params.platform,
          runtimeVersion: params.runtimeVersion,
          mapping: branchMap,
          requestedBranch: params.xpremBranch,
        }),
        params.surfBlockTokens,
        params.recentFailedUpdateIds,
      );

    if (params.expoFatalError !== "") {
      if (params.currentUpdateId !== "") {
        await trackBestEffort(params.requestId, () =>
          trackUpdateErrorUsers(
            params.appId,
            params.clientId,
            params.platform,
            params.runtimeVersion,
            servedBranch,
            params.currentUpdateId,
          ),
        );
      } else if (params.recentFailedUpdateIds !== "") {
        await trackBestEffort(params.requestId, () =>
          trackUpdateErrorUsers(
            params.appId,
            params.clientId,
            params.platform,
            params.runtimeVersion,
            servedBranch,
            params.recentFailedUpdateIds,
          ),
        );
      }
    }
    await trackBestEffort(params.requestId, () =>
      trackActiveUser(
        params.appId,
        params.clientId,
        params.platform,
        params.runtimeVersion,
        servedBranch,
        params.currentUpdateId,
      ),
    );

    if (lastUpdate === null) {
      return new UpdateDecision({
        update: null,
        branchName: servedBranch,
        blockedSurf: blockedSurfResult,
      });
    }
    let updateType: UpdateType;
    try {
      updateType = await cachedUpdateType(ctx, this.updateRepoInternal, lastUpdate);
    } catch (err) {
      logPrintf("[RequestID: %s] Error determining update type: %v", params.requestId, err);
      throw new ExpoProtocolError({
        statusCode: 500,
        messageText: "Error determining update type",
      });
    }
    return new UpdateDecision({
      update: lastUpdate,
      branchName: servedBranch,
      updateType,
      blockedSurf: blockedSurfResult,
    });
  }

  // resolveUpdateAcrossBranches runs the branch rule chain, then
  // serves the first candidate branch that resolves for the device.
  async resolveUpdateAcrossBranches(
    ctx: ServiceContext,
    requestId: string,
    req: BranchResolutionRequest,
    surfBlockTokens: string,
    failedUpdateIdsRaw: string,
  ): Promise<[string, Update | null, BlockedSurf | null]> {
    if (req.requestedBranch !== "") {
      const [enabled, pattern] = await cachedBranchSurfing(
        ctx,
        this.channelRepoInternal,
        req.appId,
        req.channelName,
      );
      req.surfing.enabled = enabled;
      req.surfing.pattern = pattern;
    }
    let candidates: string[];
    try {
      candidates = await resolveBranchCandidates(ctx, this.branchRulesInternal, req);
    } catch (err) {
      logPrintf("[RequestID: %s] Error resolving branch candidates: %v", requestId, err);
      throw new ExpoProtocolError({
        statusCode: 500,
        messageText: "Error resolving branch",
      });
    }
    const surfing = honoursSurf(req);
    let blocks: SurfBlockSet | null = null;
    if (surfing && (surfBlockTokens !== "" || failedUpdateIdsRaw !== "")) {
      blocks = await collectSurfBlocks(
        ctx,
        this.updateRepoInternal,
        req.appId,
        surfBlockTokens,
        failedUpdateIdsRaw,
      );
    }

    const servedBranch = (req.mapping as ChannelResolution).branchName;
    let blocked: BlockedSurf | null = null;
    for (const candidate of candidates) {
      let resolution;
      try {
        resolution = await this.updateServiceInternal.getLatestUpdateForClient(
          ctx,
          req.appId,
          candidate,
          req.runtimeVersion,
          req.platform,
          req.clientId,
        );
      } catch (err) {
        logPrintf("[RequestID: %s] Error getting latest update: %v", requestId, err);
        throw new ExpoProtocolError({
          statusCode: 500,
          messageText: "Error getting latest update",
        });
      }
      if (!resolution.branchHasUpdate) {
        continue;
      }
      if (
        surfing &&
        candidate === req.requestedBranch &&
        resolution.update !== null &&
        blocks !== null &&
        blocks.contains(candidate, resolution.update.updateId)
      ) {
        logPrintf(
          "[RequestID: %s] Refusing surf to %q: update %s failed to launch on this device",
          requestId,
          candidate,
          resolution.update.updateId,
        );
        blocked = new BlockedSurf({
          branchName: candidate,
          token: surfBlockToken(candidate, resolution.update.updateId),
        });
        continue;
      }
      return [candidate, resolution.update, blocked];
    }
    return [servedBranch, null, blocked];
  }

  // resolveBlobAsset serves an asset by its content hash.
  async resolveBlobAsset(
    ctx: ServiceContext,
    params: AssetResolutionParams,
  ): Promise<ExpoAssetResult> {
    const cdn = getCdn();
    if (cdn !== null && !params.preventCdnRedirection) {
      let redirectUrl: string;
      try {
        redirectUrl = await cdn.computeRedirectionUrlForBlob(params.appId, params.hash);
      } catch (err) {
        logPrintf("[RequestID: %s] Error signing blob url: %v", params.requestId, err);
        throw new ExpoAssetError({ statusCode: 500, messageText: "Internal Server Error" });
      }
      return new ExpoAssetResult({ redirectToUrl: redirectUrl });
    }

    let blob;
    try {
      blob = await this.blobStoreInternal.get(ctx.signal, params.appId, params.hash);
    } catch (err) {
      logPrintf("[RequestID: %s] Error reading blob: %v", params.requestId, err);
      throw new ExpoAssetError({ statusCode: 500, messageText: "Internal Server Error" });
    }
    if (blob === null) {
      throw new ExpoAssetError({ statusCode: 404, messageText: "Asset not found" });
    }
    let body: Uint8Array;
    try {
      // Null reader is a corrupt store result, not an empty asset:
      // requireReader throws and the catch answers 500.
      body = await readAllBytes(requireReader(blob));
    } catch (err) {
      logPrintf("[RequestID: %s] Error reading blob body: %v", params.requestId, err);
      throw new ExpoAssetError({ statusCode: 500, messageText: "Internal Server Error" });
    } finally {
      await closeBucketFile(blob);
    }
    return new ExpoAssetResult({
      body,
      contentType: assetContentType(params.extension, params.extension === "bundle"),
      headers: expoProtocolHeaders(),
      statusCode: 200,
    });
  }

  // resolveBsDiffAsset answers a launch asset request with the patch
  // from the update the device runs to the one it downloads, or null
  // for the full bundle.
  async resolveBsDiffAsset(
    ctx: ServiceContext,
    params: AssetResolutionParams,
  ): Promise<ExpoAssetResult | null> {
    if (!isBundleDiffingEnabled() || !acceptsBsDiff(params.aim)) {
      return null;
    }
    const currentUuid = parseUuid(params.expoCurrentUpdateId);
    if (currentUuid === null) {
      return null;
    }
    const requestedUuid = parseUuid(params.requestedUpdateId);
    if (requestedUuid === null || requestedUuid === currentUuid) {
      return null;
    }
    let current: Update | null;
    try {
      current = await cachedUpdateByUuid(ctx, this.updateRepoInternal, params.appId, currentUuid);
    } catch (err) {
      logPrintf("[RequestID: %s] Cannot resolve current update %s: %v", params.requestId, currentUuid, err);
      return null;
    }
    let requested: Update | null;
    try {
      requested = await cachedUpdateByUuid(ctx, this.updateRepoInternal, params.appId, requestedUuid);
    } catch (err) {
      logPrintf("[RequestID: %s] Cannot resolve requested update %s: %v", params.requestId, requestedUuid, err);
      return null;
    }
    if (
      current === null ||
      requested === null ||
      current.branch !== requested.branch ||
      current.runtimeVersion !== requested.runtimeVersion
    ) {
      return null;
    }
    let branchMap: ChannelResolution | null;
    try {
      branchMap = await cachedChannelMapping(
        ctx,
        this.channelRepoInternal,
        params.appId,
        params.channelName,
      );
    } catch {
      return null;
    }
    if (
      branchMap === null ||
      !(await this.isAssetBranchAllowed(
        ctx,
        params.appId,
        params.channelName,
        requested.branch,
        branchMap,
      ))
    ) {
      return null;
    }
    const branch = requested.branch;
    const target = requestedUuid;
    const source = currentUuid;

    // A redirect to a missing object fails the device's download
    // outright, so the existence check is not optional on that path.
    let exists: boolean;
    try {
      exists = await cachedPatchExists(
        ctx,
        this.patchStoreInternal,
        params.appId,
        branch,
        target,
        source,
      );
    } catch (err) {
      logPrintf("[RequestID: %s] Error checking patch %s -> %s: %v", params.requestId, source, target, err);
      return null;
    }
    if (!exists) {
      return null;
    }
    if (isBundleDiffingCdnRedirect() && !params.preventCdnRedirection) {
      const cdn = getCdn();
      if (cdn !== null) {
        try {
          const redirectUrl = await cdn.computeRedirectionUrlForPatch(
            params.appId,
            branch,
            target,
            source,
          );
          return new ExpoAssetResult({ redirectToUrl: redirectUrl });
        } catch (err) {
          logPrintf(
            "[RequestID: %s] Error signing patch url %s -> %s, serving it directly: %v",
            params.requestId,
            source,
            target,
            err,
          );
        }
      }
    }

    let body: Uint8Array | null;
    try {
      body = await this.patchCacheInternal.get(ctx, params.appId, branch, target, source);
    } catch (err) {
      logPrintf("[RequestID: %s] Error reading patch %s -> %s: %v", params.requestId, source, target, err);
      return null;
    }
    if (body === null) {
      return null;
    }
    const headers = expoProtocolHeaders();
    headers.set("im", "bsdiff");
    headers.set("expo-base-update-id", currentUuid);
    headers.set("Cache-Control", "private, no-store");
    headers.set("Vary", "A-IM, Expo-Current-Update-ID");
    return new ExpoAssetResult({
      body,
      contentType: "application/octet-stream",
      headers,
      statusCode: 200,
      uncompressed: true,
    });
  }

  async resolveAsset(
    ctx: ServiceContext,
    params: AssetResolutionParams,
  ): Promise<ExpoAssetResult> {
    try {
      await cachedAppConfig(ctx, this.appRepoInternal, params.appId);
    } catch {
      logPrintf("[RequestID: %s] Unknown app id %q", params.requestId, params.appId);
      throw new ExpoProtocolError({ statusCode: 404, messageText: "Unknown app id" });
    }

    if (params.hash !== "") {
      try {
        validateBlobHash(params.hash);
      } catch (err) {
        logPrintf("[RequestID: %s] %v", params.requestId, err);
        throw new ExpoAssetError({ statusCode: 400, messageText: "Invalid asset hash" });
      }
      const patch = await this.resolveBsDiffAsset(ctx, params);
      if (patch !== null) {
        return patch;
      }
      return this.resolveBlobAsset(ctx, params);
    }

    let branchMap: ChannelResolution | null;
    try {
      branchMap = await cachedChannelMapping(
        ctx,
        this.channelRepoInternal,
        params.appId,
        params.channelName,
      );
    } catch (err) {
      logPrintf("[RequestID: %s] Error fetching channel mapping: %v", params.requestId, err);
      throw new ExpoProtocolError({
        statusCode: 500,
        messageText: sprintf("Error fetching channel mapping: %v", err),
      });
    }
    if (branchMap === null) {
      logPrintf(
        "[RequestID: %s] No branch mapping found for channel: %s",
        params.requestId,
        params.channelName,
      );
      throw new ExpoProtocolError({
        statusCode: 404,
        messageText: "No branch mapping found",
      });
    }
    const [branchName, lastUpdate] = await this.resolveAssetUpdate(ctx, params, branchMap);

    const req = new AssetsRequest({
      appId: params.appId,
      branch: branchName,
      assetName: params.assetName,
      runtimeVersion: params.runtimeVersion,
      platform: params.platform,
      update: lastUpdate,
      requestId: params.requestId,
    });

    const cdn = getCdn();
    if (cdn === null || params.preventCdnRedirection) {
      const [resp, err] = await handleAssetsWithFile(ctx.signal, req);
      if (err !== null) {
        throw new ExpoAssetError({ statusCode: 500, messageText: "Internal Server Error" });
      }
      return new ExpoAssetResult({
        body: resp.body,
        contentType: resp.contentType,
        headers: resp.headers,
        statusCode: resp.statusCode,
      });
    }

    const [resp, err] = await handleAssetsWithUrl(ctx.signal, req, cdn);
    if (err !== null) {
      throw new ExpoAssetError({ statusCode: 500, messageText: "Internal Server Error" });
    }
    // A miss comes back as a non-200 StatusCode with an empty URL.
    if (resp.statusCode !== 200) {
      return new ExpoAssetResult({
        body: resp.body,
        contentType: resp.contentType,
        headers: resp.headers,
        statusCode: resp.statusCode,
      });
    }
    return new ExpoAssetResult({ redirectToUrl: resp.url });
  }

  // resolveAssetUpdate picks the update an asset request is served
  // from, in three tiers: pinned query params, the
  // Expo-Requested-Update-ID header, then the same rule-engine
  // decision as /manifest. Tiers 1 and 2 only exist on the control
  // plane.
  async resolveAssetUpdate(
    ctx: ServiceContext,
    params: AssetResolutionParams,
    branchMap: ChannelResolution,
  ): Promise<[string, Update | null]> {
    if (isDbMode()) {
      if (
        params.updateId !== "" &&
        params.branch !== "" &&
        (await this.isAssetBranchAllowed(
          ctx,
          params.appId,
          params.channelName,
          params.branch,
          branchMap,
        ))
      ) {
        try {
          const pinnedUpdate = await this.updateRepoInternal.getCheckedUpdate(
            ctx.signal,
            params.appId,
            params.branch,
            params.runtimeVersion,
            params.updateId,
          );
          if (pinnedUpdate !== null) {
            return [params.branch, pinnedUpdate];
          }
        } catch (err) {
          logPrintf("[RequestID: %s] Ignoring invalid updateId param %q: %v", params.requestId, params.updateId, err);
        }
      }
      if (params.requestedUpdateId !== "") {
        try {
          const requestedUpdate = await this.updateRepoInternal.getUpdateByUUID(
            ctx.signal,
            params.appId,
            params.requestedUpdateId,
          );
          if (requestedUpdate !== null) {
            if (
              await this.isAssetBranchAllowed(
                ctx,
                params.appId,
                params.channelName,
                requestedUpdate.branch,
                branchMap,
              )
            ) {
              return [requestedUpdate.branch, requestedUpdate];
            }
            logPrintf(
              "[RequestID: %s] Ignoring Expo-Requested-Update-ID %q: branch %q is not served by channel %q",
              params.requestId,
              params.requestedUpdateId,
              requestedUpdate.branch,
              params.channelName,
            );
          }
        } catch (err) {
          logPrintf("[RequestID: %s] Ignoring invalid Expo-Requested-Update-ID %q: %v", params.requestId, params.requestedUpdateId, err);
        }
      }
    }
    const [branchName, lastUpdate] = await this.resolveUpdateAcrossBranches(
      ctx,
      params.requestId,
      new BranchResolutionRequest({
        appId: params.appId,
        channelName: params.channelName,
        clientId: params.clientId,
        platform: params.platform,
        runtimeVersion: params.runtimeVersion,
        mapping: branchMap,
        requestedBranch: params.branch,
      }),
      "",
      "",
    );
    return [branchName, lastUpdate];
  }

  // isAssetBranchAllowed answers the mirror of the manifest
  // question: could manifest resolution for this channel have served
  // this branch? It must stay exactly as permissive as that
  // resolution.
  async isAssetBranchAllowed(
    ctx: ServiceContext,
    appId: string,
    channelName: string,
    branchName: string,
    branchMap: ChannelResolution,
  ): Promise<boolean> {
    if (branchName === branchMap.branchName) {
      return true;
    }
    if (branchMap.rollout !== null && branchName === branchMap.rollout.branchName) {
      return true;
    }
    const [enabled, pattern] = await cachedBranchSurfing(
      ctx,
      this.channelRepoInternal,
      appId,
      channelName,
    );
    return enabled && matchPattern(pattern, branchName);
  }
}

export function newExpoProtocolService(
  appRepo: AppRepository,
  channelRepo: ChannelRepository,
  updateRepo: UpdateRepository,
  updateService: UpdateService,
  branchRules: BranchRule[],
  blobStore: BlobStore,
  patchStore: PatchStore,
  patchCache: PatchCache,
): ExpoProtocolService {
  return new ExpoProtocolService(
    appRepo,
    channelRepo,
    updateRepo,
    updateService,
    branchRules,
    blobStore,
    patchStore,
    patchCache,
  );
}

export class ManifestRequestParams {
  requestId = "";
  appId = "";
  channelName = "";
  platform: Platform = "";
  runtimeVersion = "";
  protocolVersion: bigint = 0n;
  clientId = "";
  currentUpdateId = "";
  embeddedUpdateId = "";
  signingKeyId = "";
  expoFatalError = "";
  recentFailedUpdateIds = "";
  xpremBranch = "";
  // surfBlockTokens is the xprem-surf-blocked header verbatim.
  surfBlockTokens = "";

  constructor(init?: Partial<ManifestRequestParams>) {
    Object.assign(this, init);
  }
}

export class UpdateDecision {
  update: Update | null = null;
  branchName = "";
  updateType: UpdateType = 0n;
  // blockedSurf is set when the branch the device asked for was
  // refused.
  blockedSurf: BlockedSurf | null = null;

  constructor(init?: Partial<UpdateDecision>) {
    Object.assign(this, init);
  }
}

export class ExpoProtocolError extends PortError {
  statusCode = 0;
  messageText = "";

  constructor(init?: Partial<ExpoProtocolError>) {
    super(init?.messageText ?? "");
    this.statusCode = init?.statusCode ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

export class AssetResolutionParams {
  requestId = "";
  appId = "";
  channelName = "";
  assetName = "";
  runtimeVersion = "";
  platform: Platform = "";
  clientId = "";
  branch = "";
  updateId = "";
  requestedUpdateId = "";
  hash = "";
  extension = "";
  expoCurrentUpdateId = "";
  aim = "";
  preventCdnRedirection = false;

  constructor(init?: Partial<AssetResolutionParams>) {
    Object.assign(this, init);
  }
}

export class ExpoAssetError extends PortError {
  statusCode = 0;
  messageText = "";

  constructor(init?: Partial<ExpoAssetError>) {
    super(init?.messageText ?? "");
    this.statusCode = init?.statusCode ?? 0;
    this.messageText = init?.messageText ?? "";
  }
}

export class ExpoAssetResult {
  redirectToUrl = "";
  body: Uint8Array | null = null;
  contentType = "";
  headers: Map<string, string> | null = null;
  statusCode = 0;
  // Uncompressed bodies are written as is, whatever Accept-Encoding
  // says.
  uncompressed = false;

  constructor(init?: Partial<ExpoAssetResult>) {
    Object.assign(this, init);
  }
}

// createMultipartResponse builds Go's mime/multipart single-part
// body: boundary line, part headers sorted by canonical name, blank
// line, content, closing boundary. The boundary is 60 hex chars from
// the injected RNG, as Go's randomBoundary.
// canonicalMIMEHeaderKey is Go's textproto.CanonicalMIMEHeaderKey:
// the first letter and any letter after a hyphen uppercase, the
// rest lowercase; a key carrying a byte that cannot appear in a
// header field name is returned unchanged. Go's multipart writer
// canonicalizes every part header key, so the bytes carry
// Expo-Signature, not the expo-signature the caller spelled.
export function canonicalMIMEHeaderKey(key: string): string {
  let upper = true;
  let out = "";
  for (const ch of key) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/.test(ch)) {
      return key;
    }
    if (upper && ch >= "a" && ch <= "z") {
      out += ch.toUpperCase();
    } else if (!upper && ch >= "A" && ch <= "Z") {
      out += ch.toLowerCase();
    } else {
      out += ch;
    }
    upper = ch === "-";
  }
  return out;
}

export function createMultipartResponse(
  headers: Array<[string, string]>,
  contentJson: Uint8Array,
): { boundary: string; body: Uint8Array } {
  const boundary = [...servicesRandomBytes(30)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  // Go's writer holds part headers in a textproto map: keys
  // canonicalized, written sorted by canonical key, values under
  // one key in insertion order (the sort is stable).
  const sorted = headers
    .map(([name, value]): [string, string] => [canonicalMIMEHeaderKey(name), value])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let head = "--" + boundary + "\r\n";
  for (const [name, value] of sorted) {
    head += name + ": " + value + "\r\n";
  }
  head += "\r\n";
  const tail = "\r\n--" + boundary + "--\r\n";
  const headBytes = utf8Bytes(head);
  const tailBytes = utf8Bytes(tail);
  const body = new Uint8Array(headBytes.length + contentJson.length + tailBytes.length);
  body.set(headBytes, 0);
  body.set(contentJson, headBytes.length);
  body.set(tailBytes, headBytes.length + contentJson.length);
  return { boundary, body };
}

export function writeResponse(
  multipart: { boundary: string; body: Uint8Array },
  protocolVersion: bigint,
): Response {
  return new Response(multipart.body as BodyInit, {
    status: 200,
    headers: {
      "expo-protocol-version": protocolVersion.toString(),
      "expo-sfv-version": "0",
      "cache-control": "private, max-age=0",
      "content-type": "multipart/mixed; boundary=" + multipart.boundary,
    },
  });
}

// httpError is Go's http.Error: message plus newline, text/plain,
// nosniff. A 204 carries no body on the wire.
export function httpError(message: string, statusCode: number): Response {
  if (statusCode === 204) {
    // Go's http.Error sets both headers before WriteHeader; the
    // 204 suppresses the body on the wire, not the headers.
    return new Response(null, {
      status: 204,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return new Response(message + "\n", {
    status: statusCode,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function acceptsBsDiff(aim: string): boolean {
  for (const item of aim.split(",")) {
    // A token may carry parameters, as in "bsdiff;q=1.0".
    const token = item.split(";")[0];
    if (equalFold(trimSpace(token), "bsdiff")) {
      return true;
    }
  }
  return false;
}

function wrapSigningError(prefix: string, err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  return new PortError(`${prefix}: ${detail}`, { causes: [err] });
}

// formatCommitTime is Go's
// time.Unix(0, createdAt).UTC().Format("2006-01-02T15:04:05.000Z").
export function formatCommitTime(createdAtNs: bigint): string {
  const ms = createdAtNs / 1_000_000n;
  const date = new Date(Number(ms));
  const pad = (value: number, width: number): string =>
    String(value).padStart(width, "0");
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-` +
    `${pad(date.getUTCDate(), 2)}T${pad(date.getUTCHours(), 2)}:` +
    `${pad(date.getUTCMinutes(), 2)}:${pad(date.getUTCSeconds(), 2)}.` +
    `${pad(date.getUTCMilliseconds(), 3)}Z`
  );
}

