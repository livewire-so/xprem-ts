// Port of internal/repository/update_bucket.go.
// TODO(port): internal/bucket/updates.ts + bucket.ts (bucket shard),
// internal/types/types.ts + types.marshal.ts (types shard) and
// internal/update/updates.ts (bucket shard) are not yet merged into
// this base; the import paths are the Go signatures' paths.

import {
  bytesReader,
  closeBucketFile,
  readAllBytes,
  requireReader,
  stringReader,
} from "../bucket/bucket.ts";
import type { UpdateStore } from "../bucket/updates.ts";
import { convertSHA256HashToUUID } from "../crypto/crypto.ts";
import {
  jsonDecode,
  jsonEncodeStringMap,
  jsonQuote,
  type JsonField,
} from "../gostd/encoding_json.ts";
import { errorf } from "../gostd/fmt.ts";
import { sortSlice } from "../gostd/sort.ts";
import { formatInt, strconvParseInt } from "../gostd/strconv.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { normalizeTimestamp, normalizeTimestampToDuration } from "../helpers/time.ts";
import { errorsIs } from "../types/errors.ts";
import {
  PublishGroupMember,
  PublishGroupsPage,
  Update,
  UpdateAssetMapping,
  UpdateDetails,
  UpdateFeedItem,
  UpdateItem,
  UpdateStoredMetadata,
  UpdateWithRollout,
  UpdatesPage,
  normalUpdate,
  rollback,
  type Platform,
  type UpdateFeedQuery,
  type UpdateType,
} from "../types/types.ts";
import {
  marshalUpdateAssetMapping,
  marshalUpdateStoredMetadata,
  updateAssetMappingJsonFields,
  updateStoredMetadataJsonFields,
} from "../types/types.marshal.ts";
import {
  convertUpdateTimestampToString,
  errUpdateMetadataMissing,
  getExpoConfig,
  getMetadata,
  retrieveUpdateStoredMetadata,
} from "../update/updates.ts";
import {
  errNotSupportedInStatelessMode,
  indexPanic,
  makeSliceCapPanic,
  nilPointerPanic,
} from "./errors.ts";
import { formatRfc3339 } from "./pgtypes.ts";
import type { ImportUpdateParams } from "./update_postgres.ts";

export class BucketUpdateRepository {
  updateStore: UpdateStore;

  constructor(updateStore: UpdateStore) {
    this.updateStore = updateStore;
  }

  // GetLatestUpdate returns the newest complete update for the platform, or nil
  // when the branch has none yet.
  async getLatestUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<Update | null> {
    const listed = await this.updateStore.list(
      ctx,
      appId,
      branchName,
      runtimeVersion,
    );
    const updates = sortNewestFirst(listed ?? []);
    for (const update of updates) {
      let storedMetadata: UpdateStoredMetadata | null;
      try {
        storedMetadata = await retrieveUpdateStoredMetadata(ctx, update);
      } catch {
        continue;
      }
      if (storedMetadata === null || storedMetadata.platform !== platform) {
        continue;
      }
      const valid = await this.isUpdateValid(ctx, update);
      if (!valid) {
        continue;
      }
      update.updateUUID = storedMetadata.updateUUID;
      return update;
    }
    return null;
  }

  async getUpdateType(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateType> {
    return this.updateType(ctx, update);
  }

  // updateType reports whether update is a rollback, based on the presence of
  // the "rollback" marker file written by CreateRollback.
  async updateType(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateType> {
    let file;
    try {
      file = await this.updateStore.getFile(ctx, update, "rollback");
    } catch (err) {
      throw errorf("failed to read the rollback marker: %w", err);
    }
    if (file === null) {
      return normalUpdate;
    }
    await closeBucketFileQuietly(file);
    return rollback;
  }

  async isUpdateValid(ctx: AbortSignal, update: Update): Promise<boolean> {
    let file;
    try {
      file = await this.updateStore.getFile(ctx, update, ".check");
    } catch (err) {
      throw errorf("failed to read the .check marker: %w", err);
    }
    if (file === null) {
      return false;
    }
    await closeBucketFileQuietly(file);
    return true;
  }

  async markUpdateAsChecked(
    ctx: AbortSignal,
    update: Update,
  ): Promise<void> {
    await this.updateStore.putFile(
      ctx,
      update,
      ".check",
      stringReader(".check"),
    );
  }

  // publishGroup is ignored: stateless mode has no publish grouping.
  async createUpdate(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
    _publishGroup: string | null,
  ): Promise<Update> {
    const metadataReader = updateMetadataReader(platform, commitHash, message);
    const createdAt = normalizeTimestampToDuration(updateId);
    try {
      await this.updateStore.putFile(
        ctx,
        new Update({
          appId,
          branch: branchName,
          runtimeVersion,
          updateId: convertUpdateTimestampToString(updateId),
          createdAt,
        }),
        "update-metadata.json",
        metadataReader,
      );
    } catch (err) {
      throw errorf("Error uploading file update metadata: %w", err);
    }
    return new Update({
      updateId: formatInt(updateId, 10),
      branch: branchName,
      runtimeVersion,
      createdAt,
      appId,
    });
  }

  async getUpdateDetails(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<UpdateDetails> {
    let update: Update | null;
    try {
      update = await this.getUpdate(
        ctx,
        appId,
        branchName,
        runtimeVersion,
        updateId,
      );
    } catch (err) {
      throw errorf("failed to fetch update: %w", err);
    }
    if (update === null) {
      // Go dereferences the nil update here and panics; fail closed
      // at the same point instead of rendering a phantom update.
      throw nilPointerPanic();
    }
    // Rollback folders and phantom updates carry no metadata.json but must still render.
    let metadataId = "";
    try {
      const metadata = await getMetadata(ctx, update);
      metadataId = metadata.id;
    } catch (err) {
      if (!errorsIs(err, errUpdateMetadataMissing)) {
        throw errorf("failed to get update metadata: %w", err);
      }
    }
    let expoConfig: Uint8Array;
    try {
      expoConfig = await getExpoConfig(ctx, update);
    } catch (err) {
      throw errorf("failed to get expo config for update: %w", err);
    }
    const numberUpdate = parseIntOrZero(update.updateId);
    // Go discards the retrieve error and dereferences the possibly
    // nil storedMetadata only after updateType has had its chance
    // to return an error: a nil storedMetadata must not mask an
    // updateType failure with the panic.
    const storedMetadataOrNull = await retrieveStoredMetadataOrNull(
      ctx,
      update,
    );
    const updateType = await this.updateType(ctx, update);
    let updateUUID = "Rollback to embedded";
    if (updateType !== rollback) {
      updateUUID = derefStoredMetadata(storedMetadataOrNull).updateUUID;
      if (updateUUID === "") {
        updateUUID = convertSHA256HashToUUID(metadataId);
      }
    }
    const storedMetadata = derefStoredMetadata(storedMetadataOrNull);
    return new UpdateDetails({
      updateUUID,
      updateId: update.updateId,
      createdAt: formatRfc3339(normalizeTimestamp(numberUpdate)),
      commitHash: storedMetadata.commitHash,
      platform: storedMetadata.platform,
      message: storedMetadata.message,
      type: updateType,
      expoConfig: stringFromUtf8(expoConfig),
    });
  }

  async getUpdatesByRunTimeVersionAndBranchName(
    ctx: AbortSignal,
    appId: string,
    runtimeVersion: string,
    branchName: string,
    cursor: bigint | null,
    limit: bigint,
  ): Promise<UpdatesPage> {
    let listed: Update[] | null;
    try {
      listed = await this.updateStore.list(
        ctx,
        appId,
        branchName,
        runtimeVersion,
      );
    } catch (err) {
      throw errorf("failed to fetch updates: %w", err);
    }
    const updates = sortNewestFirst(listed ?? []);
    if (limit < -1n) {
      // Go: make([]types.UpdateItem, 0, limit+1) panics here, after
      // the list error above has had its chance to return.
      throw makeSliceCapPanic();
    }
    const updatesResponse: UpdateItem[] = [];
    for (const update of updates) {
      let updateId: bigint;
      try {
        updateId = strconvParseInt(update.updateId, 10, 64);
      } catch {
        continue;
      }
      if (cursor !== null && updateId >= cursor) {
        continue;
      }
      const isValid = await this.isUpdateValid(ctx, update);
      if (!isValid) {
        continue;
      }
      const numberUpdate = updateId;
      // As in getUpdateDetails: updateType's error returns before
      // the nil storedMetadata dereference panics, and on the
      // normal path a metadata error skips the update first.
      const storedMetadataOrNull = await retrieveStoredMetadataOrNull(
        ctx,
        update,
      );
      const updateType = await this.updateType(ctx, update);
      if (updateType === rollback) {
        const storedMetadata = derefStoredMetadata(storedMetadataOrNull);
        updatesResponse.push(
          new UpdateItem({
            updateUUID: "Rollback to embedded",
            updateId: update.updateId,
            createdAt: formatRfc3339(normalizeTimestamp(numberUpdate)),
            commitHash: storedMetadata.commitHash,
            platform: storedMetadata.platform,
            message: storedMetadata.message,
          }),
        );
        if (BigInt(updatesResponse.length) === limit + 1n) {
          break;
        }
        continue;
      }
      let metadataId = "";
      try {
        const metadata = await getMetadata(ctx, update);
        metadataId = metadata.id;
      } catch (err) {
        if (!errorsIs(err, errUpdateMetadataMissing)) {
          continue;
        }
      }
      const storedMetadata = derefStoredMetadata(storedMetadataOrNull);
      let updateUUID = storedMetadata.updateUUID;
      if (updateUUID === "") {
        updateUUID = convertSHA256HashToUUID(metadataId);
      }
      updatesResponse.push(
        new UpdateItem({
          updateUUID,
          updateId: update.updateId,
          createdAt: formatRfc3339(normalizeTimestamp(numberUpdate)),
          commitHash: storedMetadata.commitHash,
          platform: storedMetadata.platform,
          message: storedMetadata.message,
        }),
      );
      if (BigInt(updatesResponse.length) === limit + 1n) {
        break;
      }
    }
    let nextCursor: string | null = null;
    let items = updatesResponse;
    if (BigInt(updatesResponse.length) > limit) {
      if (limit < 1n) {
        // Go: updatesResponse[limit-1] panics (limit=0 reads [-1]
        // once an item exists, limit=-1 always reads [-2]).
        throw indexPanic(limit - 1n);
      }
      // Go: cursorValue := updatesResponse[limit-1].UpdateId, then
      // truncate to limit.
      const cursorValue = updatesResponse[Number(limit) - 1].updateId;
      nextCursor = cursorValue;
      items = updatesResponse.slice(0, Number(limit));
    }
    return new UpdatesPage({ items, nextCursor });
  }

  // GetUpdate reconstructs an update handle from its id without touching the
  // bucket; it does not check whether the update actually exists.
  async getUpdate(
    _ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update> {
    const updateIdInt64 = strconvParseInt(updateId, 10, 64);
    return new Update({
      appId,
      branch: branchName,
      runtimeVersion,
      updateId,
      createdAt: normalizeTimestampToDuration(updateIdInt64),
    });
  }

  async getCheckedUpdate(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update | null> {
    const update = await this.getUpdate(
      ctx,
      appId,
      branchName,
      runtimeVersion,
      updateId,
    );
    const valid = await this.isUpdateValid(ctx, update);
    if (!valid) {
      return null;
    }
    return update;
  }

  async retrieveUpdateStoredMetadata(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateStoredMetadata | null> {
    return retrieveUpdateStoredMetadata(ctx, update);
  }

  async storeUpdateUuidInMetadata(
    ctx: AbortSignal,
    update: Update,
    updateUUID: string,
  ): Promise<void> {
    await this.mutateUpdateMetadataFile(ctx, update, (stored) => {
      stored.updateUUID = updateUUID;
    });
  }

  async getUpdateAssetMapping(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateAssetMapping | null> {
    const stored = await this.readUpdateMetadataFile(ctx, update);
    if (stored === null) {
      return null;
    }
    return stored.assetMapping;
  }

  async getUpdateSourcemapHash(
    _ctx: AbortSignal,
    _update: Update,
  ): Promise<string | null> {
    return null;
  }

  async storeUpdateSourcemapHash(
    _ctx: AbortSignal,
    _update: Update,
    _hash: string,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }

  async storeUpdateAssetMapping(
    ctx: AbortSignal,
    update: Update,
    mapping: UpdateAssetMapping | null,
  ): Promise<void> {
    await this.mutateUpdateMetadataFile(ctx, update, (stored) => {
      stored.assetMapping = mapping;
    });
  }

  async readUpdateMetadataFile(
    ctx: AbortSignal,
    update: Update,
  ): Promise<UpdateMetadataFile | null> {
    const file = await this.updateStore.getFile(
      ctx,
      update,
      "update-metadata.json",
    );
    if (file === null) {
      return null;
    }
    try {
      return await decodeUpdateMetadataFile(requireReader(file));
    } finally {
      await closeBucketFileQuietly(file);
    }
  }

  async mutateUpdateMetadataFile(
    ctx: AbortSignal,
    update: Update,
    apply: (stored: UpdateMetadataFile) => void,
  ): Promise<void> {
    const stored = await this.readUpdateMetadataFile(ctx, update);
    if (stored === null) {
      throw errorf(
        "update-metadata.json missing for update %s",
        update.updateId,
      );
    }
    apply(stored);
    const updated = marshalUpdateMetadataFile(stored);
    await this.updateStore.putFile(
      ctx,
      update,
      "update-metadata.json",
      bytesReader(utf8Bytes(updated)),
    );
  }

  // CreateRollback writes the metadata file and the "rollback" marker file;
  // there is no bundle or asset to store for a rollback.
  async createRollback(
    ctx: AbortSignal,
    appId: string,
    updateId: bigint,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
    commitHash: string,
    message: string,
  ): Promise<Update> {
    const update = new Update({
      appId,
      updateId: convertUpdateTimestampToString(updateId),
      branch: branchName,
      runtimeVersion,
      createdAt: normalizeTimestampToDuration(updateId),
    });
    const metadataReader = updateMetadataReader(platform, commitHash, message);
    await this.updateStore.putFile(
      ctx,
      update,
      "update-metadata.json",
      metadataReader,
    );
    await this.updateStore.putFile(ctx, update, "rollback", stringReader(""));
    return update;
  }

  // GetLatestUpdateWithRollout wraps GetLatestUpdate with an empty rollout
  // envelope, since stateless mode has no rollouts.
  async getLatestUpdateWithRollout(
    ctx: AbortSignal,
    appId: string,
    branchName: string,
    runtimeVersion: string,
    platform: Platform,
  ): Promise<UpdateWithRollout | null> {
    const latest = await this.getLatestUpdate(
      ctx,
      appId,
      branchName,
      runtimeVersion,
      platform,
    );
    if (latest === null) {
      return null;
    }
    // UpdateWithRollout embeds Update in Go; the types shard flattens
    // that into extends, so the envelope carries the fields directly.
    return new UpdateWithRollout({
      appId: latest.appId,
      branch: latest.branch,
      runtimeVersion: latest.runtimeVersion,
      updateId: latest.updateId,
      createdAt: latest.createdAt,
      updateUUID: latest.updateUUID,
    });
  }

  // HasActiveRolloutUpdate is always false in stateless mode, since rollouts
  // never exist here.
  async hasActiveRolloutUpdate(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
    _runtimeVersion: string,
  ): Promise<boolean> {
    return false;
  }

  async createUpdateWithRollout(
    _ctx: AbortSignal,
    _appId: string,
    _updateId: bigint,
    _branchName: string,
    _runtimeVersion: string,
    _platform: Platform,
    _commitHash: string,
    _message: string,
    _rolloutPercentage: bigint,
    _publishGroup: string | null,
  ): Promise<Update> {
    throw errNotSupportedInStatelessMode;
  }

  async importUpdate(
    _ctx: AbortSignal,
    _params: ImportUpdateParams,
  ): Promise<boolean> {
    throw errNotSupportedInStatelessMode;
  }

  async updateExists(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
    _updateId: bigint,
  ): Promise<boolean> {
    throw errNotSupportedInStatelessMode;
  }

  async getUpdatesByPublishGroup(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
    _runtimeVersion: string,
    _publishGroup: string,
  ): Promise<PublishGroupMember[] | null> {
    throw errNotSupportedInStatelessMode;
  }

  async getPublishGroupsPage(
    _ctx: AbortSignal,
    _appId: string,
    _branchName: string,
    _runtimeVersion: string,
    _cursor: bigint | null,
    _limit: bigint,
  ): Promise<PublishGroupsPage> {
    throw errNotSupportedInStatelessMode;
  }

  async getUpdateFeed(
    _ctx: AbortSignal,
    _appId: string,
    _query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[] | null> {
    throw errNotSupportedInStatelessMode;
  }

  // GetUpdateByUUID always returns (nil, nil) in stateless mode; there is no
  // Expo-Requested-Update-ID resolution here.
  async getUpdateByUUID(
    _ctx: AbortSignal,
    _appId: string,
    _updateUUID: string,
  ): Promise<Update | null> {
    return null;
  }
}

export function newBucketUpdateRepository(
  updateStore: UpdateStore,
): BucketUpdateRepository {
  return new BucketUpdateRepository(updateStore);
}

function sortNewestFirst(updates: Update[]): Update[] {
  sortSlice(updates, (a, b) => {
    return parseIntOrZero(a.updateId) > parseIntOrZero(b.updateId);
  });
  return updates;
}

// parseIntOrZero is strconv.ParseInt with the error discarded, as
// the Go call sites do: 0 on a syntax error, the clamped bound on a
// range error (gostd's parser throws without the clamped value).
function parseIntOrZero(value: string): bigint {
  try {
    return strconvParseInt(value, 10, 64);
  } catch {
    if (/^[+-]?[0-9]+$/.test(value)) {
      return value.startsWith("-")
        ? -(2n ** 63n)
        : 2n ** 63n - 1n;
    }
    return 0n;
  }
}

// retrieveStoredMetadataOrNull is Go's
// `storedMetadata, _ := RetrieveUpdateStoredMetadata(...)`: the
// error is discarded and a missing file or read error leaves a nil
// storedMetadata. The panic belongs to the later dereference
// (derefStoredMetadata), not to the retrieve, so intervening error
// returns keep Go's order.
async function retrieveStoredMetadataOrNull(
  ctx: AbortSignal,
  update: Update,
): Promise<UpdateStoredMetadata | null> {
  try {
    return await retrieveUpdateStoredMetadata(ctx, update);
  } catch {
    return null;
  }
}

function derefStoredMetadata(
  storedMetadata: UpdateStoredMetadata | null,
): UpdateStoredMetadata {
  if (storedMetadata === null) {
    throw nilPointerPanic();
  }
  return storedMetadata;
}

// closeBucketFileQuietly is Go's `file.Reader.Close()` with the
// error discarded: a close rejection never changes the result the
// caller was about to return (or mask an in-flight decode error in
// the finally path).
async function closeBucketFileQuietly(
  file: Parameters<typeof closeBucketFile>[0],
): Promise<void> {
  try {
    await closeBucketFile(file);
  } catch {
    // Discarded, as Go discards the Close error.
  }
}

// updateMetadataReader marshals the update-metadata.json body. message is
// omitted when empty.
function updateMetadataReader(
  platform: Platform,
  commitHash: string,
  message: string,
): ReadableStream<Uint8Array> {
  const entries: Array<readonly [string, string]> = [
    ["platform", jsonQuote(platform)],
    ["commitHash", jsonQuote(commitHash)],
  ];
  if (message !== "") {
    entries.push(["message", jsonQuote(message)]);
  }
  // json.Marshal of a map[string]string: keys sorted bytewise.
  const marshalledMetadata = jsonEncodeStringMap(entries);
  return bytesReader(utf8Bytes(marshalledMetadata));
}

// updateMetadataFile is the on-disk shape of update-metadata.json: the metadata
// every mode carries, plus the asset mapping only stateless keeps here. The
// embedded struct flattens, so the file's JSON is unchanged.
export class UpdateMetadataFile extends UpdateStoredMetadata {
  assetMapping: UpdateAssetMapping | null = null;

  constructor(init?: Partial<UpdateMetadataFile>) {
    super(init);
    if (init?.assetMapping !== undefined) {
      this.assetMapping = init.assetMapping;
    }
  }
}

// TODO(port): the D-21 generator cannot flatten an embedded struct
// from another package, so updateMetadataFile has no generated pair;
// marshal/decode compose the generated UpdateStoredMetadata and
// UpdateAssetMapping pairs and field specs instead of hand-writing
// field semantics. Replace with the generated pair when the
// generator learns cross-package embedding.
function marshalUpdateMetadataFile(stored: UpdateMetadataFile): string {
  const embedded = marshalUpdateStoredMetadata(stored);
  if (stored.assetMapping === null) {
    return embedded;
  }
  // The embedded marshal always carries platform/commitHash/
  // updateUUID, so it is never "{}" and the comma is unconditional.
  return (
    embedded.slice(0, -1) +
    ',"assetMapping":' +
    marshalUpdateAssetMapping(stored.assetMapping) +
    "}"
  );
}

const updateMetadataFileJsonFields: readonly JsonField<UpdateMetadataFile>[] =
  [
    ...updateStoredMetadataJsonFields,
    {
      name: "assetMapping",
      decode: (d, t) => {
        t.assetMapping = d.readPointer(
          t.assetMapping,
          () => new UpdateAssetMapping(),
          (d2, current) =>
            d2.readStruct(
              current,
              "UpdateAssetMapping",
              "types.UpdateAssetMapping",
              updateAssetMappingJsonFields,
            ),
        );
      },
    },
  ];

// decodeUpdateMetadataFile reads the whole file before decoding, so an
// interrupted read is reported as such rather than as malformed JSON.
async function decodeUpdateMetadataFile(
  reader: ReadableStream<Uint8Array>,
): Promise<UpdateMetadataFile> {
  const metadata = await readAllBytes(reader);
  const target = new UpdateMetadataFile();
  return jsonDecode(metadata, (d) =>
    d.readStruct(
      target,
      "updateMetadataFile",
      "repository.updateMetadataFile",
      updateMetadataFileJsonFields,
    ),
  );
}
