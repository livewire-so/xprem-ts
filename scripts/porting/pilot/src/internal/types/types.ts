import { goJsonQuote, goJsonCompactRaw, goJsonUnmarshal, goJsonField, goQuote, goSprintf, zeroGoTime } from "../../stubs/go_stdlib.ts";
import type { GoTime } from "../../stubs/go_stdlib.ts";
import { PortError } from "./errors.ts";


export class Asset {
  path: string = "";
  ext: string = "";
  constructor(value: Partial<Asset> = {}) {
    Object.assign(this, value);
  }
}

export function marshalAsset(value: Asset): string {
  const fields: string[] = [];
  if (true) fields.push('"path":' + (goJsonQuote(value.path)));
  if (true) fields.push('"ext":' + (goJsonQuote(value.ext)));
  return "{" + fields.join(",") + "}";
}


export class PlatformMetadata {
  bundle: string = "";
  assets: Asset[] | null = null;
  constructor(value: Partial<PlatformMetadata> = {}) {
    Object.assign(this, value);
  }
}

export function marshalPlatformMetadata(value: PlatformMetadata): string {
  const fields: string[] = [];
  if (true) fields.push('"bundle":' + (goJsonQuote(value.bundle)));
  if (true) fields.push('"assets":' + (value.assets === null ? "null" : "[" + value.assets.map((item) => marshalAsset(item)).join(",") + "]"));
  return "{" + fields.join(",") + "}";
}


// Platform is a client platform an update is built for; a value that went
// through ParsePlatform is one of the two constants.
export type Platform = string;

export const PlatformIOS = "ios";
export const PlatformAndroid = "android";

// ParsePlatform accepts exactly "ios" or "android".
export function parsePlatform(raw: string): Platform {
  switch (raw) {
    case PlatformIOS: case PlatformAndroid: return raw;
    default: throw new PortError(`invalid platform ${goQuote(raw)}`);
  }
}


export class FileMetadata {
  android: PlatformMetadata = new PlatformMetadata();
  ios: PlatformMetadata = new PlatformMetadata();
  constructor(value: Partial<FileMetadata> = {}) {
    Object.assign(this, value);
  }
  platformMetadata(platform: Platform): PlatformMetadata {
    switch (platform) {
      case PlatformIOS: return new PlatformMetadata(this.ios);
      case PlatformAndroid: return new PlatformMetadata(this.android);
      default: throw new PortError(`unsupported platform: ${platform}`);
    }
  }
}

export function marshalFileMetadata(value: FileMetadata): string {
  const fields: string[] = [];
  if (true) fields.push('"android":' + (marshalPlatformMetadata(value.android)));
  if (true) fields.push('"ios":' + (marshalPlatformMetadata(value.ios)));
  return "{" + fields.join(",") + "}";
}



export class MetadataObject {
  version: bigint = 0n;
  bundler: string = "";
  fileMetadata: FileMetadata = new FileMetadata();
  constructor(value: Partial<MetadataObject> = {}) {
    Object.assign(this, value);
  }
}

export function marshalMetadataObject(value: MetadataObject): string {
  const fields: string[] = [];
  if (true) fields.push('"version":' + (String(value.version)));
  if (true) fields.push('"bundler":' + (goJsonQuote(value.bundler)));
  if (true) fields.push('"fileMetadata":' + (marshalFileMetadata(value.fileMetadata)));
  return "{" + fields.join(",") + "}";
}


export class UpdateMetadata {
  metadataJSON: MetadataObject = new MetadataObject();
  createdAt: string = "";
  id: string = "";
  fingerprint: string = "";
  constructor(value: Partial<UpdateMetadata> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdateMetadata(value: UpdateMetadata): string {
  const fields: string[] = [];
  if (true) fields.push('"metadataJSON":' + (marshalMetadataObject(value.metadataJSON)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"id":' + (goJsonQuote(value.id)));
  if (true) fields.push('"fingerprint":' + (goJsonQuote(value.fingerprint)));
  return "{" + fields.join(",") + "}";
}


export class UpdateItem {
  updateUuid: string = "";
  updateId: string = "";
  createdAt: string = "";
  commitHash: string = "";
  platform: Platform = "";
  message: string = "";
  // Progressive rollout state (control-plane mode only). Both stay nil in stateless
  // mode and for non-rollout updates, so listings there serialize byte-identically.
  rolloutPercentage: bigint | null = null;
  controlUpdateId: string | null = null;
  // CLI-minted UUID shared by the per-platform rows of one eoas run
  // (control-plane mode only); nil for rows created by older CLIs and in
  // stateless mode, which consumers display ungrouped.
  publishGroup: string | null = null;
  constructor(value: Partial<UpdateItem> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdateItem(value: UpdateItem): string {
  const fields: string[] = [];
  if (true) fields.push('"updateUUID":' + (goJsonQuote(value.updateUuid)));
  if (true) fields.push('"updateId":' + (goJsonQuote(value.updateId)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"commitHash":' + (goJsonQuote(value.commitHash)));
  if (true) fields.push('"platform":' + (goJsonQuote(value.platform)));
  if (value.message !== "") fields.push('"message":' + (goJsonQuote(value.message)));
  if (value.rolloutPercentage !== null) fields.push('"rolloutPercentage":' + (value.rolloutPercentage === null ? "null" : String(value.rolloutPercentage)));
  if (value.controlUpdateId !== null) fields.push('"controlUpdateId":' + (value.controlUpdateId === null ? "null" : goJsonQuote(value.controlUpdateId)));
  if (value.publishGroup !== null) fields.push('"publishGroup":' + (value.publishGroup === null ? "null" : goJsonQuote(value.publishGroup)));
  return "{" + fields.join(",") + "}";
}


// UpdateFeedItem is the control-plane read model for the dashboard's global
// update feed. Stateless storage cannot produce this efficiently because its
// branch and runtime hierarchy lives in bucket folders.
export class UpdateFeedItem extends UpdateItem {
  branch: string = "";
  runtimeVersion: string = "";
  branchId: bigint = 0n;
  feedCreatedAt: GoTime = zeroGoTime;
  constructor(value: Partial<UpdateFeedItem> = {}) {
    super(value);
    Object.assign(this, value);
  }
}

export function marshalUpdateFeedItem(value: UpdateFeedItem): string {
  const fields: string[] = [];
  fields.push(marshalUpdateItem(value).slice(1, -1));
  if (true) fields.push('"branch":' + (goJsonQuote(value.branch)));
  if (true) fields.push('"runtimeVersion":' + (goJsonQuote(value.runtimeVersion)));
  return "{" + fields.join(",") + "}";
}


export class UpdateFeedQuery {
  branch: string = "";
  runtimeVersion: string = "";
  platform: Platform = "";
  latestOnly: boolean = false;
  updateUuid: string = "";
  publishGroup: string = "";
  commitHash: string = "";
  from: GoTime | null = null;
  to: GoTime | null = null;
  cursorCreatedAt: GoTime | null = null;
  cursorBranchId: bigint = 0n;
  cursorUpdateId: bigint = 0n;
  limit: bigint = 0n;
  constructor(value: Partial<UpdateFeedQuery> = {}) {
    Object.assign(this, value);
  }
}


export class UpdateFeedPage {
  items: UpdateFeedItem[] | null = null;
  nextCursor: string = "";
  constructor(value: Partial<UpdateFeedPage> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdateFeedPage(value: UpdateFeedPage): string {
  const fields: string[] = [];
  if (true) fields.push('"items":' + (value.items === null ? "null" : "[" + value.items.map((item) => marshalUpdateFeedItem(item)).join(",") + "]"));
  if (value.nextCursor !== "") fields.push('"nextCursor":' + (goJsonQuote(value.nextCursor)));
  return "{" + fields.join(",") + "}";
}


// PublishGroupMember is one update row of a publish group, as needed to fan
// the group republish out to its per-platform members. No update type here:
// republishing validates the member (normal, valid, right platform) through
// the same path as a single republish.
export class PublishGroupMember {
  updateId: string = "";
  platform: Platform = "";
  commitHash: string = "";
  constructor(value: Partial<PublishGroupMember> = {}) {
    Object.assign(this, value);
  }
}


// PublishGroupItem is one logical eoas publish. Its per-platform rows are
// returned together so a page boundary can never split a publish group.
export class PublishGroupItem {
  publishGroup: string = "";
  createdAt: string = "";
  commitHash: string = "";
  message: string = "";
  platforms: string[] | null = null;
  updates: PublishGroupUpdateItem[] | null = null;
  constructor(value: Partial<PublishGroupItem> = {}) {
    Object.assign(this, value);
  }
}

export function marshalPublishGroupItem(value: PublishGroupItem): string {
  const fields: string[] = [];
  if (true) fields.push('"publishGroup":' + (goJsonQuote(value.publishGroup)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"commitHash":' + (goJsonQuote(value.commitHash)));
  if (value.message !== "") fields.push('"message":' + (goJsonQuote(value.message)));
  if (true) fields.push('"platforms":' + (value.platforms === null ? "null" : "[" + value.platforms.map((item) => goJsonQuote(item)).join(",") + "]"));
  if (true) fields.push('"updates":' + (value.updates === null ? "null" : "[" + value.updates.map((item) => marshalPublishGroupUpdateItem(item)).join(",") + "]"));
  return "{" + fields.join(",") + "}";
}


export class PublishGroupUpdateItem {
  updateId: string = "";
  createdAt: string = "";
  platform: Platform = "";
  commitHash: string = "";
  constructor(value: Partial<PublishGroupUpdateItem> = {}) {
    Object.assign(this, value);
  }
}

export function marshalPublishGroupUpdateItem(value: PublishGroupUpdateItem): string {
  const fields: string[] = [];
  if (true) fields.push('"updateId":' + (goJsonQuote(value.updateId)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"platform":' + (goJsonQuote(value.platform)));
  if (true) fields.push('"commitHash":' + (goJsonQuote(value.commitHash)));
  return "{" + fields.join(",") + "}";
}


export class PublishGroupsPage {
  items: PublishGroupItem[] | null = null;
  nextCursor: string | null = null;
  constructor(value: Partial<PublishGroupsPage> = {}) {
    Object.assign(this, value);
  }
}

export function marshalPublishGroupsPage(value: PublishGroupsPage): string {
  const fields: string[] = [];
  if (true) fields.push('"items":' + (value.items === null ? "null" : "[" + value.items.map((item) => marshalPublishGroupItem(item)).join(",") + "]"));
  if (true) fields.push('"nextCursor":' + (value.nextCursor === null ? "null" : goJsonQuote(value.nextCursor)));
  return "{" + fields.join(",") + "}";
}


export class UpdatesPage {
  items: UpdateItem[] | null = null;
  nextCursor: string | null = null;
  constructor(value: Partial<UpdatesPage> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdatesPage(value: UpdatesPage): string {
  const fields: string[] = [];
  if (true) fields.push('"items":' + (value.items === null ? "null" : "[" + value.items.map((item) => marshalUpdateItem(item)).join(",") + "]"));
  if (true) fields.push('"nextCursor":' + (value.nextCursor === null ? "null" : goJsonQuote(value.nextCursor)));
  return "{" + fields.join(",") + "}";
}


export class UpdateStoredMetadata {
  platform: Platform = "";
  commitHash: string = "";
  updateUuid: string = "";
  message: string = "";
  constructor(value: Partial<UpdateStoredMetadata> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdateStoredMetadata(value: UpdateStoredMetadata): string {
  const fields: string[] = [];
  if (true) fields.push('"platform":' + (goJsonQuote(value.platform)));
  if (true) fields.push('"commitHash":' + (goJsonQuote(value.commitHash)));
  if (true) fields.push('"updateUUID":' + (goJsonQuote(value.updateUuid)));
  if (value.message !== "") fields.push('"message":' + (goJsonQuote(value.message)));
  return "{" + fields.join(",") + "}";
}


export type UpdateType = bigint;

export const NormalUpdate = 0n;
export const Rollback = 1n;

export class UpdateDetails {
  updateUuid: string = "";
  updateId: string = "";
  createdAt: string = "";
  commitHash: string = "";
  platform: Platform = "";
  message: string = "";
  type: UpdateType = 0n;
  expoConfig: string = "";
  // Progressive rollout state (control-plane mode only); nil in stateless mode and
  // for non-rollout updates.
  rolloutPercentage: bigint | null = null;
  controlUpdateId: string | null = null;
  // SourcemapHash names the bundle's source map in the sourcemap store;
  // nil when none was uploaded. Control-plane only.
  sourcemapHash: string | null = null;
  constructor(value: Partial<UpdateDetails> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdateDetails(value: UpdateDetails): string {
  const fields: string[] = [];
  if (true) fields.push('"updateUUID":' + (goJsonQuote(value.updateUuid)));
  if (true) fields.push('"updateId":' + (goJsonQuote(value.updateId)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"commitHash":' + (goJsonQuote(value.commitHash)));
  if (true) fields.push('"platform":' + (goJsonQuote(value.platform)));
  if (value.message !== "") fields.push('"message":' + (goJsonQuote(value.message)));
  if (true) fields.push('"type":' + (String(value.type)));
  if (true) fields.push('"expoConfig":' + (goJsonQuote(value.expoConfig)));
  if (value.rolloutPercentage !== null) fields.push('"rolloutPercentage":' + (value.rolloutPercentage === null ? "null" : String(value.rolloutPercentage)));
  if (value.controlUpdateId !== null) fields.push('"controlUpdateId":' + (value.controlUpdateId === null ? "null" : goJsonQuote(value.controlUpdateId)));
  if (value.sourcemapHash !== null) fields.push('"sourcemapHash":' + (value.sourcemapHash === null ? "null" : goJsonQuote(value.sourcemapHash)));
  return "{" + fields.join(",") + "}";
}


// UpdateRef is the (update id, runtime version) pair that, with a branch,
// locates an update's folder in the bucket.
export class UpdateRef {
  id: bigint = 0n;
  runtimeVersion: string = "";
  constructor(value: Partial<UpdateRef> = {}) {
    Object.assign(this, value);
  }
}


export class ApiKeyMetadata {
  id: string = "";
  name: string = "";
  hint: string = "";
  createdAt: string = "";
  lastUsedAt: string | null = null;
  constructor(value: Partial<ApiKeyMetadata> = {}) {
    Object.assign(this, value);
  }
}

export function marshalApiKeyMetadata(value: ApiKeyMetadata): string {
  const fields: string[] = [];
  if (true) fields.push('"id":' + (goJsonQuote(value.id)));
  if (true) fields.push('"name":' + (goJsonQuote(value.name)));
  if (true) fields.push('"hint":' + (goJsonQuote(value.hint)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (value.lastUsedAt !== null) fields.push('"lastUsedAt":' + (value.lastUsedAt === null ? "null" : goJsonQuote(value.lastUsedAt)));
  return "{" + fields.join(",") + "}";
}


export class ManifestAsset {
  hash: string = "";
  key: string = "";
  fileExtension: string = "";
  contentType: string = "";
  url: string = "";
  constructor(value: Partial<ManifestAsset> = {}) {
    Object.assign(this, value);
  }
}

export function marshalManifestAsset(value: ManifestAsset): string {
  const fields: string[] = [];
  if (true) fields.push('"hash":' + (goJsonQuote(value.hash)));
  if (true) fields.push('"key":' + (goJsonQuote(value.key)));
  if (true) fields.push('"fileExtension":' + (goJsonQuote(value.fileExtension)));
  if (true) fields.push('"contentType":' + (goJsonQuote(value.contentType)));
  if (true) fields.push('"url":' + (goJsonQuote(value.url)));
  return "{" + fields.join(",") + "}";
}


// UpdateAssetMapping is the shaped launch asset and assets persisted on an
// update. Url is rebuilt at serve time.
export class UpdateAssetMapping {
  launchAsset: ShapedAsset = new ShapedAsset();
  assets: ShapedAsset[] | null = null;
  configFiles: ConfigFile[] | null = null;
  constructor(value: Partial<UpdateAssetMapping> = {}) {
    Object.assign(this, value);
  }
  scan(src: unknown): void {
    if (src === null) return;
    let data: Uint8Array;
    if (src instanceof Uint8Array) data = src;
    else if (typeof src === "string") data = new TextEncoder().encode(src);
    else {
      // TODO(port): %T for arbitrary JS objects is limited by the stub (PORTING.md section 3).
      throw new PortError(goSprintf("cannot scan %T into UpdateAssetMapping", src));
    }
    const decoded = goJsonUnmarshal(data);
    if (decoded === null) return;
    const obj = scanObject(decoded);
    const launch = goJsonField(obj, "launchAsset");
    if (launch !== undefined && launch !== null) scanAsset(this.launchAsset, launch);
    const assets = goJsonField(obj, "assets");
    if (assets !== undefined) this.assets = scanArray(assets, ShapedAsset, scanAsset, this.assets);
    const files = goJsonField(obj, "configFiles");
    if (files !== undefined) this.configFiles = scanArray(files, ConfigFile, scanConfigFile, this.configFiles);
  }
  value(): Uint8Array { return new TextEncoder().encode(marshalUpdateAssetMapping(this)); }
}

export function marshalUpdateAssetMapping(value: UpdateAssetMapping): string {
  const fields: string[] = [];
  if (true) fields.push('"launchAsset":' + (marshalShapedAsset(value.launchAsset)));
  if (true) fields.push('"assets":' + (value.assets === null ? "null" : "[" + value.assets.map((item) => marshalShapedAsset(item)).join(",") + "]"));
  if (value.configFiles !== null && value.configFiles.length !== 0) fields.push('"configFiles":' + (value.configFiles === null ? "null" : "[" + value.configFiles.map((item) => marshalConfigFile(item)).join(",") + "]"));
  return "{" + fields.join(",") + "}";
}


export class ConfigFile {
  path: string = "";
  hash: string = "";
  constructor(value: Partial<ConfigFile> = {}) {
    Object.assign(this, value);
  }
}

export function marshalConfigFile(value: ConfigFile): string {
  const fields: string[] = [];
  if (true) fields.push('"path":' + (goJsonQuote(value.path)));
  if (true) fields.push('"hash":' + (goJsonQuote(value.hash)));
  return "{" + fields.join(",") + "}";
}




// ShapedAsset is a ManifestAsset without Url.
export class ShapedAsset {
  hash: string = "";
  key: string = "";
  fileExtension: string = "";
  contentType: string = "";
  constructor(value: Partial<ShapedAsset> = {}) {
    Object.assign(this, value);
  }
}

export function marshalShapedAsset(value: ShapedAsset): string {
  const fields: string[] = [];
  if (true) fields.push('"hash":' + (goJsonQuote(value.hash)));
  if (true) fields.push('"key":' + (goJsonQuote(value.key)));
  if (true) fields.push('"fileExtension":' + (goJsonQuote(value.fileExtension)));
  if (true) fields.push('"contentType":' + (goJsonQuote(value.contentType)));
  return "{" + fields.join(",") + "}";
}


export class ExtraManifestData {
  expoClient: Uint8Array | null = null;
  branch: string = "";
  branchSurfingRefused: string = "";
  constructor(value: Partial<ExtraManifestData> = {}) {
    Object.assign(this, value);
  }
}

export function marshalExtraManifestData(value: ExtraManifestData): string {
  const fields: string[] = [];
  if (true) fields.push('"expoClient":' + (value.expoClient === null ? "null" : goJsonCompactRaw(value.expoClient)));
  if (true) fields.push('"branch":' + (goJsonQuote(value.branch)));
  if (value.branchSurfingRefused !== "") fields.push('"branchSurfingRefused":' + (goJsonQuote(value.branchSurfingRefused)));
  return "{" + fields.join(",") + "}";
}


export class UpdateManifest {
  id: string = "";
  createdAt: string = "";
  runTimeVersion: string = "";
  metadata: Uint8Array | null = null;
  assets: ManifestAsset[] | null = null;
  launchAsset: ManifestAsset = new ManifestAsset();
  extra: ExtraManifestData = new ExtraManifestData();
  constructor(value: Partial<UpdateManifest> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdateManifest(value: UpdateManifest): string {
  const fields: string[] = [];
  if (true) fields.push('"id":' + (goJsonQuote(value.id)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"runtimeVersion":' + (goJsonQuote(value.runTimeVersion)));
  if (true) fields.push('"metadata":' + (value.metadata === null ? "null" : goJsonCompactRaw(value.metadata)));
  if (true) fields.push('"assets":' + (value.assets === null ? "null" : "[" + value.assets.map((item) => marshalManifestAsset(item)).join(",") + "]"));
  if (true) fields.push('"launchAsset":' + (marshalManifestAsset(value.launchAsset)));
  if (true) fields.push('"extra":' + (marshalExtraManifestData(value.extra)));
  return "{" + fields.join(",") + "}";
}


export class RollbackDirectiveParameters {
  commitTime: string = "";
  constructor(value: Partial<RollbackDirectiveParameters> = {}) {
    Object.assign(this, value);
  }
}

export function marshalRollbackDirectiveParameters(value: RollbackDirectiveParameters): string {
  const fields: string[] = [];
  if (true) fields.push('"commitTime":' + (goJsonQuote(value.commitTime)));
  return "{" + fields.join(",") + "}";
}


export class RollbackDirective {
  type: string = "";
  parameters: RollbackDirectiveParameters = new RollbackDirectiveParameters();
  constructor(value: Partial<RollbackDirective> = {}) {
    Object.assign(this, value);
  }
}

export function marshalRollbackDirective(value: RollbackDirective): string {
  const fields: string[] = [];
  if (true) fields.push('"type":' + (goJsonQuote(value.type)));
  if (true) fields.push('"parameters":' + (marshalRollbackDirectiveParameters(value.parameters)));
  return "{" + fields.join(",") + "}";
}


export class NoUpdateAvailableDirective {
  type: string = "";
  constructor(value: Partial<NoUpdateAvailableDirective> = {}) {
    Object.assign(this, value);
  }
}

export function marshalNoUpdateAvailableDirective(value: NoUpdateAvailableDirective): string {
  const fields: string[] = [];
  if (true) fields.push('"type":' + (goJsonQuote(value.type)));
  return "{" + fields.join(",") + "}";
}


export class Update {
  appId: string = "";
  branch: string = "";
  runtimeVersion: string = "";
  updateId: string = "";
  createdAt: bigint = 0n;
  // UpdateUUID is the persistent manifest id, filled only on the lastUpdate
  // envelope path so the up-to-date poll can short-circuit without reading
  // the composed manifest. Empty everywhere else.
  updateUuid: string = "";
  constructor(value: Partial<Update> = {}) {
    Object.assign(this, value);
  }
}

export function marshalUpdate(value: Update): string {
  const fields: string[] = [];
  if (true) fields.push('"appId":' + (goJsonQuote(value.appId)));
  if (true) fields.push('"branch":' + (goJsonQuote(value.branch)));
  if (true) fields.push('"runtimeVersion":' + (goJsonQuote(value.runtimeVersion)));
  if (true) fields.push('"updateId":' + (goJsonQuote(value.updateId)));
  if (true) fields.push('"createdAt":' + (String(value.createdAt)));
  if (value.updateUuid !== "") fields.push('"updateUuid":' + (goJsonQuote(value.updateUuid)));
  return "{" + fields.join(",") + "}";
}


// UpdateWithRollout is the flat lastUpdate envelope: an update plus its per-update
// rollout state. RolloutPercentage and Control are nil for a plain (non-rollout) update.
// The control is embedded so out-of-bucket resolution needs no second read.
export class UpdateWithRollout extends Update {
  rolloutPercentage: bigint | null = null;
  control: Update | null = null;
  constructor(value: Partial<UpdateWithRollout> = {}) {
    super(value);
    Object.assign(this, value);
  }
}

export function marshalUpdateWithRollout(value: UpdateWithRollout): string {
  const fields: string[] = [];
  fields.push(marshalUpdate(value).slice(1, -1));
  if (value.rolloutPercentage !== null) fields.push('"rolloutPercentage":' + (value.rolloutPercentage === null ? "null" : String(value.rolloutPercentage)));
  if (value.control !== null) fields.push('"control":' + (value.control === null ? "null" : marshalUpdate(value.control)));
  return "{" + fields.join(",") + "}";
}


// ChannelRollout is the full channel-rollout summary returned by the dashboard rollout
// routes. DefaultBranchName is the channel's currently mapped branch (served to the
// out-of-rollout cohort); RolloutBranchName is served to Percentage% of devices.
export class ChannelRollout {
  id: string = "";
  channelName: string = "";
  defaultBranchName: string = "";
  rolloutBranchName: string = "";
  percentage: bigint = 0n;
  createdAt: string = "";
  updatedAt: string = "";
  constructor(value: Partial<ChannelRollout> = {}) {
    Object.assign(this, value);
  }
}

export function marshalChannelRollout(value: ChannelRollout): string {
  const fields: string[] = [];
  if (true) fields.push('"id":' + (goJsonQuote(value.id)));
  if (true) fields.push('"channelName":' + (goJsonQuote(value.channelName)));
  if (true) fields.push('"defaultBranchName":' + (goJsonQuote(value.defaultBranchName)));
  if (true) fields.push('"rolloutBranchName":' + (goJsonQuote(value.rolloutBranchName)));
  if (true) fields.push('"percentage":' + (String(value.percentage)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"updatedAt":' + (goJsonQuote(value.updatedAt)));
  return "{" + fields.join(",") + "}";
}


// RolloutUpdate is one active per-update rollout row (one per platform) as returned by
// the per-update rollout route.
export class RolloutUpdate {
  updateId: string = "";
  platform: Platform = "";
  percentage: bigint = 0n;
  controlUpdateId: string | null = null;
  createdAt: string = "";
  constructor(value: Partial<RolloutUpdate> = {}) {
    Object.assign(this, value);
  }
}

export function marshalRolloutUpdate(value: RolloutUpdate): string {
  const fields: string[] = [];
  if (true) fields.push('"updateId":' + (goJsonQuote(value.updateId)));
  if (true) fields.push('"platform":' + (goJsonQuote(value.platform)));
  if (true) fields.push('"percentage":' + (String(value.percentage)));
  if (value.controlUpdateId !== null) fields.push('"controlUpdateId":' + (value.controlUpdateId === null ? "null" : goJsonQuote(value.controlUpdateId)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  return "{" + fields.join(",") + "}";
}


export class BranchUpdateState {
  runtimeVersion: string = "";
  commitHash: string = "";
  createdAt: string = "";
  rolloutPercentage: bigint | null = null;
  constructor(value: Partial<BranchUpdateState> = {}) {
    Object.assign(this, value);
  }
}

export function marshalBranchUpdateState(value: BranchUpdateState): string {
  const fields: string[] = [];
  if (true) fields.push('"runtimeVersion":' + (goJsonQuote(value.runtimeVersion)));
  if (true) fields.push('"commitHash":' + (goJsonQuote(value.commitHash)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (value.rolloutPercentage !== null) fields.push('"rolloutPercentage":' + (value.rolloutPercentage === null ? "null" : String(value.rolloutPercentage)));
  return "{" + fields.join(",") + "}";
}


export class ChannelMapping {
  releaseChannelName: string = "";
  releaseChannelId: string = "";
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
  constructor(value: Partial<ChannelMapping> = {}) {
    Object.assign(this, value);
  }
}

export function marshalChannelMapping(value: ChannelMapping): string {
  const fields: string[] = [];
  if (true) fields.push('"releaseChannelName":' + (goJsonQuote(value.releaseChannelName)));
  if (true) fields.push('"releaseChannelId":' + (goJsonQuote(value.releaseChannelId)));
  if (true) fields.push('"branchName":' + (value.branchName === null ? "null" : goJsonQuote(value.branchName)));
  if (true) fields.push('"branchId":' + (value.branchId === null ? "null" : goJsonQuote(value.branchId)));
  if (true) fields.push('"createdAt":' + (value.createdAt === null ? "null" : goJsonQuote(value.createdAt)));
  if (value.branchCurrentUpdate !== null) fields.push('"branchCurrentUpdate":' + (value.branchCurrentUpdate === null ? "null" : marshalBranchUpdateState(value.branchCurrentUpdate)));
  if (value.rolloutBranchCurrentUpdate !== null) fields.push('"rolloutBranchCurrentUpdate":' + (value.rolloutBranchCurrentUpdate === null ? "null" : marshalBranchUpdateState(value.rolloutBranchCurrentUpdate)));
  if (value.rollout !== null) fields.push('"rollout":' + (value.rollout === null ? "null" : marshalChannelRollout(value.rollout)));
  if (value.branchSurfing !== null) fields.push('"branchSurfing":' + (value.branchSurfing === null ? "null" : marshalBranchSurfing(value.branchSurfing)));
  return "{" + fields.join(",") + "}";
}


// BranchSurfing is a channel's branch-surfing setting: whether a device polling
// the channel may ask to be served a branch other than the mapped one, and
// which branches it may reach. Pattern uses the "*" wildcard language of
// branch.MatchPattern.
export class BranchSurfing {
  enabled: boolean = false;
  pattern: string = "";
  constructor(value: Partial<BranchSurfing> = {}) {
    Object.assign(this, value);
  }
}

export function marshalBranchSurfing(value: BranchSurfing): string {
  const fields: string[] = [];
  if (true) fields.push('"enabled":' + (String(value.enabled)));
  if (true) fields.push('"pattern":' + (goJsonQuote(value.pattern)));
  return "{" + fields.join(",") + "}";
}


// SurfableBranch is one entry of the branch list a device may surf to.
// SurfableBranchList is the answer to a device's branch list request. Total
// counts every branch that matched, so a client showing a truncated page can say
// so instead of pretending the list is complete.
export class SurfableBranchList {
  branches: SurfableBranch[] | null = null;
  total: bigint = 0n;
  constructor(value: Partial<SurfableBranchList> = {}) {
    Object.assign(this, value);
  }
}

export function marshalSurfableBranchList(value: SurfableBranchList): string {
  const fields: string[] = [];
  if (true) fields.push('"branches":' + (value.branches === null ? "null" : "[" + value.branches.map((item) => marshalSurfableBranch(item)).join(",") + "]"));
  if (true) fields.push('"total":' + (String(value.total)));
  return "{" + fields.join(",") + "}";
}


export class SurfableBranch {
  name: string = "";
  lastUpdateAt: string = "";
  constructor(value: Partial<SurfableBranch> = {}) {
    Object.assign(this, value);
  }
}

export function marshalSurfableBranch(value: SurfableBranch): string {
  const fields: string[] = [];
  if (true) fields.push('"name":' + (goJsonQuote(value.name)));
  if (true) fields.push('"lastUpdateAt":' + (goJsonQuote(value.lastUpdateAt)));
  return "{" + fields.join(",") + "}";
}


export class BranchMapping {
  branchName: string = "";
  branchId: string | null = null;
  releaseChannel: string | null = null;
  createdAt: string | null = null;
  // Branch protection: a protected branch refuses to be deleted, by anyone.
  // It says nothing about what may be published on it, which is decided per
  // API token. Always false in stateless mode.
  protected: boolean = false;
  // Latest runtime's active rollout update, or its latest checked update.
  // Populated in control-plane mode only.
  currentUpdate: BranchUpdateState | null = null;
  constructor(value: Partial<BranchMapping> = {}) {
    Object.assign(this, value);
  }
}

export function marshalBranchMapping(value: BranchMapping): string {
  const fields: string[] = [];
  if (true) fields.push('"branchName":' + (goJsonQuote(value.branchName)));
  if (true) fields.push('"branchId":' + (value.branchId === null ? "null" : goJsonQuote(value.branchId)));
  if (true) fields.push('"releaseChannel":' + (value.releaseChannel === null ? "null" : goJsonQuote(value.releaseChannel)));
  if (true) fields.push('"createdAt":' + (value.createdAt === null ? "null" : goJsonQuote(value.createdAt)));
  if (true) fields.push('"protected":' + (String(value.protected)));
  if (value.currentUpdate !== null) fields.push('"currentUpdate":' + (value.currentUpdate === null ? "null" : marshalBranchUpdateState(value.currentUpdate)));
  return "{" + fields.join(",") + "}";
}


export class RuntimeVersionWithStats {
  runtimeVersion: string = "";
  lastUpdatedAt: string = "";
  createdAt: string = "";
  numberOfUpdates: bigint = 0n;
  activeRollout: boolean = false;
  rolloutPercentage: bigint | null = null;
  constructor(value: Partial<RuntimeVersionWithStats> = {}) {
    Object.assign(this, value);
  }
}

export function marshalRuntimeVersionWithStats(value: RuntimeVersionWithStats): string {
  const fields: string[] = [];
  if (true) fields.push('"runtimeVersion":' + (goJsonQuote(value.runtimeVersion)));
  if (true) fields.push('"lastUpdatedAt":' + (goJsonQuote(value.lastUpdatedAt)));
  if (true) fields.push('"createdAt":' + (goJsonQuote(value.createdAt)));
  if (true) fields.push('"numberOfUpdates":' + (String(value.numberOfUpdates)));
  if (value.activeRollout) fields.push('"activeRollout":' + (String(value.activeRollout)));
  if (value.rolloutPercentage !== null) fields.push('"rolloutPercentage":' + (value.rolloutPercentage === null ? "null" : String(value.rolloutPercentage)));
  return "{" + fields.join(",") + "}";
}


// TODO(port): io.ReadCloser has no rulebook mapping (PORTING.md section 15).
export interface BucketFileReader { close(): void | Promise<void>; }

export class BucketFile {
  reader: BucketFileReader | null = null;
  createdAt: GoTime = zeroGoTime;
  constructor(value: Partial<BucketFile> = {}) {
    Object.assign(this, value);
  }
}


export class Auth {
  token: string | null = null;
  sessionSecret: string | null = null;
  constructor(value: Partial<Auth> = {}) {
    Object.assign(this, value);
  }
}


// ChannelRolloutInfo is the active channel rollout folded into a ChannelResolution in
// control-plane mode. ID doubles as the bucketing salt. The stateless (Expo) provider
// never sets it, so rollouts stay a control-plane-only feature.
export class ChannelRolloutInfo {
  id: string = "";
  branchName: string = "";
  percentage: bigint = 0n;
  constructor(value: Partial<ChannelRolloutInfo> = {}) {
    Object.assign(this, value);
  }
}

export function marshalChannelRolloutInfo(value: ChannelRolloutInfo): string {
  const fields: string[] = [];
  if (true) fields.push('"id":' + (goJsonQuote(value.id)));
  if (true) fields.push('"branchName":' + (goJsonQuote(value.branchName)));
  if (true) fields.push('"percentage":' + (String(value.percentage)));
  return "{" + fields.join(",") + "}";
}


// ChannelResolution is the branch a channel serves to devices, with its active
// rollout; the dashboard listing shape is ChannelMapping.
export class ChannelResolution {
  id: string = "";
  branchName: string = "";
  // Set only by the Postgres channel store when the channel has an active rollout.
  rollout: ChannelRolloutInfo | null = null;
  constructor(value: Partial<ChannelResolution> = {}) {
    Object.assign(this, value);
  }
}

export function marshalChannelResolution(value: ChannelResolution): string {
  const fields: string[] = [];
  if (true) fields.push('"id":' + (goJsonQuote(value.id)));
  if (true) fields.push('"branchName":' + (goJsonQuote(value.branchName)));
  if (value.rollout !== null) fields.push('"rollout":' + (value.rollout === null ? "null" : marshalChannelRolloutInfo(value.rollout)));
  return "{" + fields.join(",") + "}";
}


// SourcemapIndexStatus is where the index of a source map stands.
export type SourcemapIndexStatus = string;

export const SourcemapIndexPending = "pending";
export const SourcemapIndexRunning = "running";
export const SourcemapIndexStored = "stored";
export const SourcemapIndexFailed = "failed";
export const SourcemapIndexCancelled = "cancelled";

// Reason codes of a failed or cancelled index, prefixing the underlying error.
export const SourcemapIndexReasonMapMissing = "map_missing";
export const SourcemapIndexReasonMapInvalid = "map_invalid";
export const SourcemapIndexReasonMapTooLarge = "map_too_large";
// SourcemapIndexReasonIndexTooLarge: the index would not fit the symbolication cache.
export const SourcemapIndexReasonIndexTooLarge = "index_too_large";
// SourcemapIndexReasonUnavailable: the license lapsed between the publish and the job.
export const SourcemapIndexReasonUnavailable = "unavailable";

// SourcemapIndex is the index record of one source map, as the dashboard
// shows it on the updates that carry the map.
export class SourcemapIndex {
  hash: string = "";
  status: SourcemapIndexStatus = "";
  reason: string = "";
  segments: bigint | null = null;
  indexSize: bigint | null = null;
  attempts: bigint = 0n;
  updatedAt: string = "";
  constructor(value: Partial<SourcemapIndex> = {}) {
    Object.assign(this, value);
  }
}

export function marshalSourcemapIndex(value: SourcemapIndex): string {
  const fields: string[] = [];
  if (true) fields.push('"hash":' + (goJsonQuote(value.hash)));
  if (true) fields.push('"status":' + (goJsonQuote(value.status)));
  if (value.reason !== "") fields.push('"reason":' + (goJsonQuote(value.reason)));
  if (value.segments !== null) fields.push('"segments":' + (value.segments === null ? "null" : String(value.segments)));
  if (value.indexSize !== null) fields.push('"indexSize":' + (value.indexSize === null ? "null" : String(value.indexSize)));
  if (true) fields.push('"attempts":' + (String(value.attempts)));
  if (true) fields.push('"updatedAt":' + (goJsonQuote(value.updatedAt)));
  return "{" + fields.join(",") + "}";
}


// BundlePatchStatus is where a (target, source) bundle patch stands.
export type BundlePatchStatus = string;

export const BundlePatchPending = "pending";
export const BundlePatchRunning = "running";
export const BundlePatchStored = "stored";
export const BundlePatchSkipped = "skipped";
export const BundlePatchFailed = "failed";
export const BundlePatchCancelled = "cancelled";

// Reasons a patch job ends without a stored patch.
export const BundlePatchReasonLegacyUpdate = "legacy_update";
export const BundlePatchReasonIdenticalBundles = "identical_bundles";
export const BundlePatchReasonNotWorth = "patch_not_worth";
export const BundlePatchReasonBundleTooLarge = "bundle_too_large";
export const BundlePatchReasonBlobMissing = "blob_missing";
export const BundlePatchReasonUpdateNotFound = "update_not_found";
export const BundlePatchReasonDifferentBranch = "different_branch";
export const BundlePatchReasonVerificationFailed = "verification_failed";

// BundlePatch is one row of the bundle patches of a target update, as the
// dashboard and the MCP show it.
export class BundlePatch {
  targetUpdateId: string = "";
  targetUpdateUuid: string = "";
  sourceUpdateId: string = "";
  sourceUpdateUuid: string = "";
  sourceCommitHash: string = "";
  sourceMessage: string = "";
  sourceCreatedAt: string = "";
  status: BundlePatchStatus = "";
  reason: string = "";
  patchSize: bigint | null = null;
  fullDownloadSize: bigint | null = null;
  attempts: bigint = 0n;
  updatedAt: string = "";
  constructor(value: Partial<BundlePatch> = {}) {
    Object.assign(this, value);
  }
}

export function marshalBundlePatch(value: BundlePatch): string {
  const fields: string[] = [];
  if (true) fields.push('"targetUpdateId":' + (goJsonQuote(value.targetUpdateId)));
  if (true) fields.push('"targetUpdateUUID":' + (goJsonQuote(value.targetUpdateUuid)));
  if (true) fields.push('"sourceUpdateId":' + (goJsonQuote(value.sourceUpdateId)));
  if (true) fields.push('"sourceUpdateUUID":' + (goJsonQuote(value.sourceUpdateUuid)));
  if (true) fields.push('"sourceCommitHash":' + (goJsonQuote(value.sourceCommitHash)));
  if (value.sourceMessage !== "") fields.push('"sourceMessage":' + (goJsonQuote(value.sourceMessage)));
  if (true) fields.push('"sourceCreatedAt":' + (goJsonQuote(value.sourceCreatedAt)));
  if (true) fields.push('"status":' + (goJsonQuote(value.status)));
  if (value.reason !== "") fields.push('"reason":' + (goJsonQuote(value.reason)));
  if (value.patchSize !== null) fields.push('"patchSize":' + (value.patchSize === null ? "null" : String(value.patchSize)));
  if (value.fullDownloadSize !== null) fields.push('"fullDownloadSize":' + (value.fullDownloadSize === null ? "null" : String(value.fullDownloadSize)));
  if (true) fields.push('"attempts":' + (String(value.attempts)));
  if (true) fields.push('"updatedAt":' + (goJsonQuote(value.updatedAt)));
  return "{" + fields.join(",") + "}";
}

function scanObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new PortError("json: cannot unmarshal value into Go struct");
  return value as Record<string, unknown>;
}
function scanStringFields(target: object, value: unknown, fields: [string, string][]): void {
  const obj = scanObject(value);
  for (const [tag, name] of fields) {
    const v = goJsonField(obj, tag);
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") throw new PortError("json: cannot unmarshal value into Go struct field");
    (target as Record<string, unknown>)[name] = v;
  }
}
function scanAsset(target: ShapedAsset, value: unknown): void {
  scanStringFields(target, value, [["hash", "hash"], ["key", "key"], ["fileExtension", "fileExtension"], ["contentType", "contentType"]]);
}
function scanConfigFile(target: ConfigFile, value: unknown): void {
  scanStringFields(target, value, [["path", "path"], ["hash", "hash"]]);
}
function scanArray<T>(value: unknown, ctor: new () => T, scan: (target: T, value: unknown) => void, previous: T[] | null): T[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new PortError("json: cannot unmarshal value into Go slice");
  return value.map((entry: unknown, index: number) => { const item = previous?.[index] ?? new ctor(); if (entry !== null) scan(item, entry); return item; });
}
