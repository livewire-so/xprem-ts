// Port of internal/types/types.go. Marshal/decode pairs for the
// structs below are generated into types.marshal.ts (D-21); the
// frozen type table there fixes the field shapes here: int/int64
// and time.Duration are bigint, time.Time is bigint nanoseconds
// (zeroTime is its zero), json.RawMessage and []byte are
// Uint8Array | null, pointers/slices/maps are T | null.

import { errorf } from "../gostd/fmt.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { decodeUpdateAssetMapping, marshalUpdateAssetMapping } from "./types.marshal.ts";

export class Asset {
  path = "";
  ext = "";

  constructor(init?: Partial<Asset>) {
    Object.assign(this, init);
  }
}

export class PlatformMetadata {
  bundle = "";
  assets: Asset[] | null = null;

  constructor(init?: Partial<PlatformMetadata>) {
    Object.assign(this, init);
  }
}

// Platform is a client platform an update is built for; a value that went
// through parsePlatform is one of the two constants.
export type Platform = string;

export const platformIos: Platform = "ios";
export const platformAndroid: Platform = "android";

// parsePlatform accepts exactly "ios" or "android".
export function parsePlatform(raw: string): Platform {
  switch (raw) {
    case platformIos:
    case platformAndroid:
      return raw;
  }
  throw errorf("invalid platform %q", raw);
}

export class FileMetadata {
  android: PlatformMetadata = new PlatformMetadata();
  ios: PlatformMetadata = new PlatformMetadata();

  constructor(init?: Partial<FileMetadata>) {
    Object.assign(this, init);
  }

  platformMetadata(platform: Platform): PlatformMetadata {
    switch (platform) {
      case platformIos:
        return this.ios;
      case platformAndroid:
        return this.android;
      default:
        throw errorf("unsupported platform: %s", platform);
    }
  }
}

export class MetadataObject {
  version: bigint = 0n;
  bundler = "";
  fileMetadata: FileMetadata = new FileMetadata();

  constructor(init?: Partial<MetadataObject>) {
    Object.assign(this, init);
  }
}

export class UpdateMetadata {
  metadataJson: MetadataObject = new MetadataObject();
  createdAt = "";
  id = "";
  fingerprint = "";

  constructor(init?: Partial<UpdateMetadata>) {
    Object.assign(this, init);
  }
}

export class UpdateItem {
  updateUUID = "";
  updateId = "";
  createdAt = "";
  commitHash = "";
  platform: Platform = "";
  message = "";
  // Progressive rollout state (control-plane mode only). Both stay nil in stateless
  // mode and for non-rollout updates, so listings there serialize byte-identically.
  rolloutPercentage: bigint | null = null;
  controlUpdateId: string | null = null;
  // CLI-minted UUID shared by the per-platform rows of one eoas run
  // (control-plane mode only); nil for rows created by older CLIs and in
  // stateless mode, which consumers display ungrouped.
  publishGroup: string | null = null;

  constructor(init?: Partial<UpdateItem>) {
    Object.assign(this, init);
  }
}

// UpdateFeedItem is the control-plane read model for the dashboard's global
// update feed. Stateless storage cannot produce this efficiently because its
// branch and runtime hierarchy lives in bucket folders.
export class UpdateFeedItem extends UpdateItem {
  branch = "";
  runtimeVersion = "";
  branchId: bigint = 0n;
  feedCreatedAt: bigint = zeroTime;

  constructor(init?: Partial<UpdateFeedItem>) {
    super(init);
    Object.assign(this, init);
  }
}

export class UpdateFeedQuery {
  branch = "";
  runtimeVersion = "";
  platform: Platform = "";
  latestOnly = false;
  updateUUID = "";
  publishGroup = "";
  commitHash = "";
  from: bigint | null = null;
  to: bigint | null = null;
  cursorCreatedAt: bigint | null = null;
  cursorBranchId: bigint = 0n;
  cursorUpdateId: bigint = 0n;
  limit: bigint = 0n;

  constructor(init?: Partial<UpdateFeedQuery>) {
    Object.assign(this, init);
  }
}

export class UpdateFeedPage {
  items: UpdateFeedItem[] | null = null;
  nextCursor = "";

  constructor(init?: Partial<UpdateFeedPage>) {
    Object.assign(this, init);
  }
}

// PublishGroupMember is one update row of a publish group, as needed to fan
// the group republish out to its per-platform members. No update type here:
// republishing validates the member (normal, valid, right platform) through
// the same path as a single republish.
export class PublishGroupMember {
  updateId = "";
  platform: Platform = "";
  commitHash = "";

  constructor(init?: Partial<PublishGroupMember>) {
    Object.assign(this, init);
  }
}

// PublishGroupItem is one logical eoas publish. Its per-platform rows are
// returned together so a page boundary can never split a publish group.
export class PublishGroupItem {
  publishGroup = "";
  createdAt = "";
  commitHash = "";
  message = "";
  platforms: string[] | null = null;
  updates: PublishGroupUpdateItem[] | null = null;

  constructor(init?: Partial<PublishGroupItem>) {
    Object.assign(this, init);
  }
}

export class PublishGroupUpdateItem {
  updateId = "";
  createdAt = "";
  platform: Platform = "";
  commitHash = "";

  constructor(init?: Partial<PublishGroupUpdateItem>) {
    Object.assign(this, init);
  }
}

export class PublishGroupsPage {
  items: PublishGroupItem[] | null = null;
  nextCursor: string | null = null;

  constructor(init?: Partial<PublishGroupsPage>) {
    Object.assign(this, init);
  }
}

export class UpdatesPage {
  items: UpdateItem[] | null = null;
  nextCursor: string | null = null;

  constructor(init?: Partial<UpdatesPage>) {
    Object.assign(this, init);
  }
}

export class UpdateStoredMetadata {
  platform: Platform = "";
  commitHash = "";
  updateUUID = "";
  message = "";

  constructor(init?: Partial<UpdateStoredMetadata>) {
    Object.assign(this, init);
  }
}

export type UpdateType = bigint;

export const normalUpdate: UpdateType = 0n;
export const rollback: UpdateType = 1n;

export class UpdateDetails {
  updateUUID = "";
  updateId = "";
  createdAt = "";
  commitHash = "";
  platform: Platform = "";
  message = "";
  type: UpdateType = 0n;
  expoConfig = "";
  // Progressive rollout state (control-plane mode only); nil in stateless mode and
  // for non-rollout updates.
  rolloutPercentage: bigint | null = null;
  controlUpdateId: string | null = null;
  // SourcemapHash names the bundle's source map in the sourcemap store;
  // nil when none was uploaded. Control-plane only.
  sourcemapHash: string | null = null;

  constructor(init?: Partial<UpdateDetails>) {
    Object.assign(this, init);
  }
}

// UpdateRef is the (update id, runtime version) pair that, with a branch,
// locates an update's folder in the bucket.
export class UpdateRef {
  id: bigint = 0n;
  runtimeVersion = "";

  constructor(init?: Partial<UpdateRef>) {
    Object.assign(this, init);
  }
}

export class ApiKeyMetadata {
  id = "";
  name = "";
  hint = "";
  createdAt = "";
  lastUsedAt: string | null = null;

  constructor(init?: Partial<ApiKeyMetadata>) {
    Object.assign(this, init);
  }
}

export class ManifestAsset {
  hash = "";
  key = "";
  fileExtension = "";
  contentType = "";
  url = "";

  constructor(init?: Partial<ManifestAsset>) {
    Object.assign(this, init);
  }
}

// UpdateAssetMapping is the shaped launch asset and assets persisted on an
// update. Url is rebuilt at serve time.
export class UpdateAssetMapping {
  launchAsset: ShapedAsset = new ShapedAsset();
  assets: ShapedAsset[] | null = null;
  configFiles: ConfigFile[] | null = null;

  constructor(init?: Partial<UpdateAssetMapping>) {
    Object.assign(this, init);
  }

  // scan is database/sql's Scanner: nil leaves the receiver
  // untouched, []byte and string decode as JSON, anything else is
  // an error naming the Go type.
  scan(src: unknown): void {
    if (src === null || src === undefined) {
      return;
    }
    let data: Uint8Array;
    if (src instanceof Uint8Array) {
      data = src;
    } else if (typeof src === "string") {
      data = utf8Bytes(src);
    } else {
      throw errorf("cannot scan %T into UpdateAssetMapping", src);
    }
    decodeUpdateAssetMapping(data, this);
  }

  // value is driver.Valuer: the JSON encoding as bytes.
  value(): Uint8Array {
    return utf8Bytes(marshalUpdateAssetMapping(this));
  }
}

export class ConfigFile {
  path = "";
  hash = "";

  constructor(init?: Partial<ConfigFile>) {
    Object.assign(this, init);
  }
}

// ShapedAsset is a ManifestAsset without Url.
export class ShapedAsset {
  hash = "";
  key = "";
  fileExtension = "";
  contentType = "";

  constructor(init?: Partial<ShapedAsset>) {
    Object.assign(this, init);
  }
}

export class ExtraManifestData {
  expoClient: Uint8Array | null = null;
  branch = "";
  branchSurfingRefused = "";

  constructor(init?: Partial<ExtraManifestData>) {
    Object.assign(this, init);
  }
}

export class UpdateManifest {
  id = "";
  createdAt = "";
  runTimeVersion = "";
  metadata: Uint8Array | null = null;
  assets: ManifestAsset[] | null = null;
  launchAsset: ManifestAsset = new ManifestAsset();
  extra: ExtraManifestData = new ExtraManifestData();

  constructor(init?: Partial<UpdateManifest>) {
    Object.assign(this, init);
  }
}

export class RollbackDirectiveParameters {
  commitTime = "";

  constructor(init?: Partial<RollbackDirectiveParameters>) {
    Object.assign(this, init);
  }
}

export class RollbackDirective {
  type = "";
  parameters: RollbackDirectiveParameters = new RollbackDirectiveParameters();

  constructor(init?: Partial<RollbackDirective>) {
    Object.assign(this, init);
  }
}

export class NoUpdateAvailableDirective {
  type = "";

  constructor(init?: Partial<NoUpdateAvailableDirective>) {
    Object.assign(this, init);
  }
}

export class Update {
  appId = "";
  branch = "";
  runtimeVersion = "";
  updateId = "";
  // Go time.Duration abused as a Unix-nanos timestamp: JSON emits
  // the raw nanosecond count.
  createdAt: bigint = 0n;
  // UpdateUUID is the persistent manifest id, filled only on the lastUpdate
  // envelope path so the up-to-date poll can short-circuit without reading
  // the composed manifest. Empty everywhere else.
  updateUUID = "";

  constructor(init?: Partial<Update>) {
    Object.assign(this, init);
  }
}

// UpdateWithRollout is the flat lastUpdate envelope: an update plus its per-update
// rollout state. RolloutPercentage and Control are nil for a plain (non-rollout) update.
// The control is embedded so out-of-bucket resolution needs no second read.
export class UpdateWithRollout extends Update {
  rolloutPercentage: bigint | null = null;
  control: Update | null = null;

  constructor(init?: Partial<UpdateWithRollout>) {
    super(init);
    Object.assign(this, init);
  }
}

// ChannelRollout is the full channel-rollout summary returned by the dashboard rollout
// routes. DefaultBranchName is the channel's currently mapped branch (served to the
// out-of-rollout cohort); RolloutBranchName is served to Percentage% of devices.
export class ChannelRollout {
  id = "";
  channelName = "";
  defaultBranchName = "";
  rolloutBranchName = "";
  percentage: bigint = 0n;
  createdAt = "";
  updatedAt = "";

  constructor(init?: Partial<ChannelRollout>) {
    Object.assign(this, init);
  }
}

// RolloutUpdate is one active per-update rollout row (one per platform) as returned by
// the per-update rollout route.
export class RolloutUpdate {
  updateId = "";
  platform: Platform = "";
  percentage: bigint = 0n;
  controlUpdateId: string | null = null;
  createdAt = "";

  constructor(init?: Partial<RolloutUpdate>) {
    Object.assign(this, init);
  }
}

export class BranchUpdateState {
  runtimeVersion = "";
  commitHash = "";
  createdAt = "";
  rolloutPercentage: bigint | null = null;

  constructor(init?: Partial<BranchUpdateState>) {
    Object.assign(this, init);
  }
}

export class ChannelMapping {
  releaseChannelName = "";
  releaseChannelId = "";
  branchName: string | null = null;
  branchId: string | null = null;
  createdAt: string | null = null;
  // Current update state for the default branch and, during a channel rollout,
  // its rollout branch. Populated in control-plane mode only.
  branchCurrentUpdate: BranchUpdateState | null = null;
  rolloutBranchCurrentUpdate: BranchUpdateState | null = null;
  // Active channel rollout, if any (control-plane mode only); nil otherwise.
  rollout: ChannelRollout | null = null;
  // Branch-surfing setting of the channel; nil in stateless mode, where the
  // setting does not exist.
  branchSurfing: BranchSurfing | null = null;

  constructor(init?: Partial<ChannelMapping>) {
    Object.assign(this, init);
  }
}

// BranchSurfing is a channel's branch-surfing setting: whether a device polling
// the channel may ask to be served a branch other than the mapped one, and
// which branches it may reach. Pattern uses the "*" wildcard language of
// branch.MatchPattern.
export class BranchSurfing {
  enabled = false;
  pattern = "";

  constructor(init?: Partial<BranchSurfing>) {
    Object.assign(this, init);
  }
}

// SurfableBranch is one entry of the branch list a device may surf to.
// SurfableBranchList is the answer to a device's branch list request. Total
// counts every branch that matched, so a client showing a truncated page can say
// so instead of pretending the list is complete.
export class SurfableBranchList {
  branches: SurfableBranch[] | null = null;
  total: bigint = 0n;

  constructor(init?: Partial<SurfableBranchList>) {
    Object.assign(this, init);
  }
}

export class SurfableBranch {
  name = "";
  lastUpdateAt = "";

  constructor(init?: Partial<SurfableBranch>) {
    Object.assign(this, init);
  }
}

export class BranchMapping {
  branchName = "";
  branchId: string | null = null;
  releaseChannel: string | null = null;
  createdAt: string | null = null;
  // Branch protection: a protected branch refuses to be deleted, by anyone.
  // It says nothing about what may be published on it, which is decided per
  // API token. Always false in stateless mode.
  protected = false;
  // Latest runtime's active rollout update, or its latest checked update.
  // Populated in control-plane mode only.
  currentUpdate: BranchUpdateState | null = null;

  constructor(init?: Partial<BranchMapping>) {
    Object.assign(this, init);
  }
}

export class RuntimeVersionWithStats {
  runtimeVersion = "";
  lastUpdatedAt = "";
  createdAt = "";
  numberOfUpdates: bigint = 0n;
  activeRollout = false;
  rolloutPercentage: bigint | null = null;

  constructor(init?: Partial<RuntimeVersionWithStats>) {
    Object.assign(this, init);
  }
}

// BucketFile's generated marshal/decode pair diverges on Reader:
// io.ReadCloser has no generated encoding, so a nil reader marshals
// as null and a non-nil reader is an unsupported-type error, where
// Go would encode the dynamic value. CreatedAt encodes normally.
export class BucketFile {
  reader: ReadableStream<Uint8Array> | null;
  createdAt: bigint;
  readonly #closeOnce: (() => Promise<void>) | undefined;
  #closing?: Promise<void>;

  constructor(init?: Partial<BucketFile>, closeOnce?: () => Promise<void>) {
    this.reader = init?.reader ?? null;
    this.createdAt = init?.createdAt ?? zeroTime;
    this.#closeOnce = closeOnce;
  }

  // Share the first outcome, including failures. A descriptor close
  // runs even while locked. Only the lock holder can cancel a locked
  // stream, so skip that cancel and never retry it after unlock.
  close(): Promise<void> {
    if (this.#closing === undefined) {
      if (this.#closeOnce !== undefined) {
        this.#closing = Promise.resolve().then(this.#closeOnce);
      } else {
        const reader = this.reader;
        this.#closing = reader === null || reader.locked
          ? Promise.resolve()
          : reader.cancel();
      }
      // A floated close() must not become an unhandled rejection;
      // awaiters still observe the failure through the returned promise.
      this.#closing.catch(() => {});
    }
    return this.#closing;
  }
}

// Auth is the credential pair a request carries: exactly one of
// token (API token) or sessionSecret (Expo session) is set, or
// neither. The helpers/auth port constructs plain
// {token, sessionSecret} objects against this shape. The generated
// marshalAuth/decodeAuth pair uses the Go field names verbatim
// (Token/SessionSecret, no json tags in Go); an undefined field is
// the unset credential and must not overwrite the null default.
export class Auth {
  token: string | null = null;
  sessionSecret: string | null = null;

  constructor(init?: Partial<Auth>) {
    if (init?.token !== undefined) this.token = init.token;
    if (init?.sessionSecret !== undefined) {
      this.sessionSecret = init.sessionSecret;
    }
  }
}

// ChannelRolloutInfo is the active channel rollout folded into a ChannelResolution in
// control-plane mode. ID doubles as the bucketing salt. The stateless (Expo) provider
// never sets it, so rollouts stay a control-plane-only feature.
export class ChannelRolloutInfo {
  id = "";
  branchName = "";
  percentage: bigint = 0n;

  constructor(init?: Partial<ChannelRolloutInfo>) {
    Object.assign(this, init);
  }
}

// ChannelResolution is the branch a channel serves to devices, with its active
// rollout; the dashboard listing shape is ChannelMapping.
export class ChannelResolution {
  id = "";
  branchName = "";
  // Set only by the Postgres channel store when the channel has an active rollout.
  rollout: ChannelRolloutInfo | null = null;

  constructor(init?: Partial<ChannelResolution>) {
    Object.assign(this, init);
  }
}

// SourcemapIndexStatus is where the index of a source map stands.
export type SourcemapIndexStatus = string;

export const sourcemapIndexPending: SourcemapIndexStatus = "pending";
export const sourcemapIndexRunning: SourcemapIndexStatus = "running";
export const sourcemapIndexStored: SourcemapIndexStatus = "stored";
export const sourcemapIndexFailed: SourcemapIndexStatus = "failed";
export const sourcemapIndexCancelled: SourcemapIndexStatus = "cancelled";

// Reason codes of a failed or cancelled index, prefixing the underlying error.
export const sourcemapIndexReasonMapMissing = "map_missing";
export const sourcemapIndexReasonMapInvalid = "map_invalid";
export const sourcemapIndexReasonMapTooLarge = "map_too_large";
// SourcemapIndexReasonIndexTooLarge: the index would not fit the symbolication cache.
export const sourcemapIndexReasonIndexTooLarge = "index_too_large";
// SourcemapIndexReasonUnavailable: the license lapsed between the publish and the job.
export const sourcemapIndexReasonUnavailable = "unavailable";

// SourcemapIndex is the index record of one source map, as the dashboard
// shows it on the updates that carry the map.
export class SourcemapIndex {
  hash = "";
  status: SourcemapIndexStatus = "";
  reason = "";
  segments: bigint | null = null;
  indexSize: bigint | null = null;
  attempts: bigint = 0n;
  updatedAt = "";

  constructor(init?: Partial<SourcemapIndex>) {
    Object.assign(this, init);
  }
}

// BundlePatchStatus is where a (target, source) bundle patch stands.
export type BundlePatchStatus = string;

export const bundlePatchPending: BundlePatchStatus = "pending";
export const bundlePatchRunning: BundlePatchStatus = "running";
export const bundlePatchStored: BundlePatchStatus = "stored";
export const bundlePatchSkipped: BundlePatchStatus = "skipped";
export const bundlePatchFailed: BundlePatchStatus = "failed";
export const bundlePatchCancelled: BundlePatchStatus = "cancelled";

// Reasons a patch job ends without a stored patch.
export const bundlePatchReasonLegacyUpdate = "legacy_update";
export const bundlePatchReasonIdenticalBundles = "identical_bundles";
export const bundlePatchReasonNotWorth = "patch_not_worth";
export const bundlePatchReasonBundleTooLarge = "bundle_too_large";
export const bundlePatchReasonBlobMissing = "blob_missing";
export const bundlePatchReasonUpdateNotFound = "update_not_found";
export const bundlePatchReasonDifferentBranch = "different_branch";
export const bundlePatchReasonVerificationFailed = "verification_failed";

// BundlePatch is one row of the bundle patches of a target update, as the
// dashboard and the MCP show it.
export class BundlePatch {
  targetUpdateId = "";
  targetUpdateUUID = "";
  sourceUpdateId = "";
  sourceUpdateUUID = "";
  sourceCommitHash = "";
  sourceMessage = "";
  sourceCreatedAt = "";
  status: BundlePatchStatus = "";
  reason = "";
  patchSize: bigint | null = null;
  fullDownloadSize: bigint | null = null;
  attempts: bigint = 0n;
  updatedAt = "";

  constructor(init?: Partial<BundlePatch>) {
    Object.assign(this, init);
  }
}
