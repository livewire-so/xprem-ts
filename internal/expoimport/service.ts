// Port of internal/expoimport/service.go.
//
// Provider calls are injectable deps defaulting to the real expo
// provider (TS test seam; Go calls the package).

import { isDbMode, configLogger } from "../../config/config.ts";
import { AppConfig, type KeysConfig } from "../../config/apps.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { jsonEncodeAny, jsonQuote } from "../gostd/encoding_json.ts";
import { trimSpace } from "../gostd/strings.ts";
import type { BlobStore } from "../bucket/blobs.ts";
import type { UpdateStore } from "../bucket/updates.ts";
import type { Client as JobsClient } from "../jobs/client.ts";
import { hasCredential } from "../providers/expo/expo.ts";
import {
  fetchAccountApps,
  fetchProjectStructure,
  type AccountApps,
  type ProjectStructure,
} from "../providers/expo/import.ts";
import {
  downloadAsset,
  fetchServedManifest,
  fetchUpdateGroups,
  type HistoryUpdate,
  type ServedManifest,
} from "../providers/expo/history.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import type { AppService } from "../services/app_service.ts";
import {
  validateBranchName,
  type BranchService,
} from "../services/branch_service.ts";
import type { ChannelService } from "../services/channel_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import type { UpdateRepository } from "../services/update_service.ts";
import type { Auth } from "../types/types.ts";
import { parseUuid } from "../update/failed_ids.ts";
import * as validation from "../validation/validation.ts";
import { errorsAs } from "../types/errors.ts";
import { maxHistoryImportGroups, startHistoryImport } from "./history.ts";

export interface ServiceDeps {
  fetchAccountApps?: (
    ctx: AbortSignal,
    auth: Auth,
  ) => Promise<AccountApps[] | null>;
  fetchProjectStructure?: (
    ctx: AbortSignal,
    auth: Auth,
    id: string,
  ) => Promise<ProjectStructure>;
  fetchUpdateGroups?: (
    ctx: AbortSignal,
    auth: Auth,
    appId: string,
    limit: number,
  ) => Promise<HistoryUpdate[][] | null>;
  fetchServedManifest?: (
    ctx: AbortSignal,
    permalink: string,
  ) => Promise<ServedManifest>;
  downloadAsset?: (
    ctx: AbortSignal,
    url: string,
    headers: Record<string, string>,
  ) => Promise<Uint8Array>;
}

// Service creates a local app from an existing Expo project, under
// the same project UUID. The Expo credential is never stored.
export class Service {
  readonly apps: AppService;
  readonly branches: BranchService;
  readonly channels: ChannelService;
  readonly updateRepo: UpdateRepository;
  readonly jobs: JobsClient | null;
  readonly blobStore: BlobStore;
  readonly updateStore: UpdateStore;
  readonly deps: ServiceDeps;

  constructor(
    apps: AppService,
    branches: BranchService,
    channels: ChannelService,
    updateRepo: UpdateRepository,
    jobsClient: JobsClient | null,
    blobStore: BlobStore,
    updateStore: UpdateStore,
    deps?: ServiceDeps,
  ) {
    this.apps = apps;
    this.branches = branches;
    this.channels = channels;
    this.updateRepo = updateRepo;
    this.jobs = jobsClient;
    this.blobStore = blobStore;
    this.updateStore = updateStore;
    this.deps = deps ?? {};
  }

  fetchAccountApps(ctx: AbortSignal, auth: Auth) {
    return (this.deps.fetchAccountApps ?? fetchAccountApps)(ctx, auth);
  }

  fetchProjectStructure(ctx: AbortSignal, auth: Auth, id: string) {
    return (this.deps.fetchProjectStructure ?? fetchProjectStructure)(
      ctx,
      auth,
      id,
    );
  }

  fetchUpdateGroups(
    ctx: AbortSignal,
    auth: Auth,
    appId: string,
    limit: number,
  ) {
    return (this.deps.fetchUpdateGroups ?? fetchUpdateGroups)(
      ctx,
      auth,
      appId,
      limit,
    );
  }

  fetchServedManifest(ctx: AbortSignal, permalink: string) {
    return (this.deps.fetchServedManifest ?? fetchServedManifest)(
      ctx,
      permalink,
    );
  }

  downloadAsset(
    ctx: AbortSignal,
    url: string,
    headers: Record<string, string>,
  ) {
    return (this.deps.downloadAsset ?? downloadAsset)(ctx, url, headers);
  }

  async listImportableApps(
    ctx: ServiceContext,
    auth: Auth,
  ): Promise<AccountApps[] | null> {
    if (!isDbMode()) {
      throw errNotSupportedInStatelessMode;
    }
    requireExpoAuth(auth);
    return this.fetchAccountApps(ctx.signal, auth);
  }

  async fetchImportStructure(
    ctx: ServiceContext,
    auth: Auth,
    expoAppId: string,
  ): Promise<{ parsedId: string; structure: ProjectStructure }> {
    if (!isDbMode()) {
      throw errNotSupportedInStatelessMode;
    }
    requireExpoAuth(auth);
    const parsedId = parseUuid(trimSpace(expoAppId));
    if (parsedId === null) {
      throw validation.errorf(
        "expoAppId",
        "must be the Expo project UUID (app.json, extra.eas.projectId)",
      );
    }
    const structure = await this.fetchProjectStructure(ctx.signal, auth, parsedId);
    return { parsedId, structure };
  }

  async previewImport(
    ctx: ServiceContext,
    auth: Auth,
    expoAppId: string,
  ): Promise<Plan> {
    const { parsedId, structure } = await this.fetchImportStructure(
      ctx,
      auth,
      expoAppId,
    );
    const plan = buildImportPlan(parsedId, structure);
    try {
      await this.apps.getAppById(ctx, plan.appId);
      plan.conflict =
        "an app with this UUID already exists here; delete it first to import again";
    } catch {
      // Not found (or unreadable): no conflict to report, as in Go.
    }
    return plan;
  }

  // importApp executes the plan previewImport shows. Any failure past app
  // creation, the job not starting included, rolls the app back.
  async importApp(
    ctx: ServiceContext,
    auth: Auth,
    expoAppId: string,
    keysConfig: KeysConfig,
    historyLimit: number,
  ): Promise<Result> {
    if (historyLimit < 0 || historyLimit > maxHistoryImportGroups) {
      throw validation.errorf(
        "historyLimit",
        "must be between 0 and %d",
        maxHistoryImportGroups,
      );
    }
    const { parsedId, structure } = await this.fetchImportStructure(
      ctx,
      auth,
      expoAppId,
    );
    const plan = buildImportPlan(parsedId, structure);

    const appId = await this.apps.createAppWithId(
      ctx,
      parsedId,
      plan.name,
      keysConfig,
    );

    const result = new Result({ appId, name: plan.name });
    for (const branch of plan.branches ?? []) {
      if (branch.skipReason !== "") {
        result.skipped = [
          ...(result.skipped ?? []),
          sprintf("branch %q: %s", branch.name, branch.skipReason),
        ];
        continue;
      }
      try {
        await this.branches.createBranch(ctx, appId, branch.name);
      } catch (err) {
        await this.rollback(ctx, appId, plan.name);
        throw errorf("failed to import branch %q: %w", branch.name, err);
      }
      result.branchCount++;
    }
    for (const channel of plan.channels ?? []) {
      if (channel.skipReason !== "") {
        result.skipped = [
          ...(result.skipped ?? []),
          sprintf("channel %q: %s", channel.name, channel.skipReason),
        ];
        continue;
      }
      if (channel.warning !== "") {
        result.warnings = [
          ...(result.warnings ?? []),
          sprintf("channel %q: %s", channel.name, channel.warning),
        ];
      }
      const branchName = channel.mappedBranch !== "" ? channel.mappedBranch : null;
      try {
        await this.channels.createChannel(ctx, appId, branchName, channel.name);
      } catch (err) {
        await this.rollback(ctx, appId, plan.name);
        throw errorf("failed to import channel %q: %w", channel.name, err);
      }
      result.channelCount++;
    }

    if (historyLimit > 0) {
      let jobId: string;
      try {
        jobId = await startHistoryImport(this, ctx, auth, appId, historyLimit);
      } catch (err) {
        await this.rollback(ctx, appId, plan.name);
        throw errorf("failed to start the update history import: %w", err);
      }
      result.historyJobId = jobId;
    }
    return result;
  }

  // App deletion cascades to branches and channels.
  async rollback(ctx: ServiceContext, appId: string, name: string): Promise<void> {
    try {
      await this.apps.deleteApp(ctx, new AppConfig({ id: appId, name }));
    } catch (err) {
      configLogger().printf(
        "[expo-import] failed to roll back app %s after a failed import: %v",
        appId,
        err,
      );
    }
  }
}

export function newService(
  apps: AppService,
  branches: BranchService,
  channels: ChannelService,
  updateRepo: UpdateRepository,
  jobsClient: JobsClient | null,
  blobStore: BlobStore,
  updateStore: UpdateStore,
  deps?: ServiceDeps,
): Service {
  return new Service(
    apps,
    branches,
    channels,
    updateRepo,
    jobsClient,
    blobStore,
    updateStore,
    deps,
  );
}

export class Result {
  appId = "";
  name = "";
  branchCount = 0;
  channelCount = 0;
  skipped: string[] | null = null;
  warnings: string[] | null = null;
  historyJobId = "";

  constructor(init?: Partial<Result>) {
    Object.assign(this, init);
  }
}

// marshalResult is Go's json.Marshal of Result (omitempty fields).
export function marshalResult(result: Result): string {
  const parts = [
    `"appId":${jsonQuote(result.appId)}`,
    `"name":${jsonQuote(result.name)}`,
    `"branchCount":${result.branchCount}`,
    `"channelCount":${result.channelCount}`,
  ];
  if (result.skipped !== null && result.skipped.length > 0) {
    parts.push(`"skipped":${jsonEncodeAny(result.skipped)}`);
  }
  if (result.warnings !== null && result.warnings.length > 0) {
    parts.push(`"warnings":${jsonEncodeAny(result.warnings)}`);
  }
  if (result.historyJobId !== "") {
    parts.push(`"historyJobId":${jsonQuote(result.historyJobId)}`);
  }
  return "{" + parts.join(",") + "}";
}

// Plan is the dry run shown before an import; importApp executes
// this exact plan.
export class Plan {
  appId = "";
  // Expo's name, or the UUID when that name fails validation.
  name = "";
  expoName = "";
  // Conflict is why the import cannot run at all; empty when it can.
  conflict = "";
  branches: PlanItem[] | null = null;
  channels: PlanItem[] | null = null;

  constructor(init?: Partial<Plan>) {
    Object.assign(this, init);
  }
}

// SkipReason set means the entry will not be created; Warning means created,
// with a caveat.
export class PlanItem {
  name = "";
  mappedBranch = "";
  skipReason = "";
  warning = "";

  constructor(init?: Partial<PlanItem>) {
    Object.assign(this, init);
  }
}

export function marshalPlan(plan: Plan): string {
  const item = (entry: PlanItem): string => {
    const parts = [`"name":${jsonQuote(entry.name)}`];
    if (entry.mappedBranch !== "") {
      parts.push(`"mappedBranch":${jsonQuote(entry.mappedBranch)}`);
    }
    if (entry.skipReason !== "") {
      parts.push(`"skipReason":${jsonQuote(entry.skipReason)}`);
    }
    if (entry.warning !== "") {
      parts.push(`"warning":${jsonQuote(entry.warning)}`);
    }
    return "{" + parts.join(",") + "}";
  };
  const parts = [
    `"appId":${jsonQuote(plan.appId)}`,
    `"name":${jsonQuote(plan.name)}`,
    `"expoName":${jsonQuote(plan.expoName)}`,
  ];
  if (plan.conflict !== "") {
    parts.push(`"conflict":${jsonQuote(plan.conflict)}`);
  }
  parts.push(
    `"branches":${plan.branches === null ? "null" : `[${plan.branches.map(item).join(",")}]`}`,
  );
  parts.push(
    `"channels":${plan.channels === null ? "null" : `[${plan.channels.map(item).join(",")}]`}`,
  );
  return "{" + parts.join(",") + "}";
}

export function requireExpoAuth(auth: Auth): void {
  if (!hasCredential(auth)) {
    throw validation.errorf("accessToken", "provide an Expo access token");
  }
}

// buildImportPlan applies the same name rules createBranch and createChannel
// enforce, so the plan never promises an entry the import would refuse.
export function buildImportPlan(
  appId: string,
  structure: ProjectStructure,
): Plan {
  const plan = new Plan({
    appId,
    name: structure.name,
    expoName: structure.name,
    branches: [],
    channels: [],
  });
  try {
    validation.displayName("name", structure.name);
  } catch {
    plan.name = appId;
  }
  const keptBranches = new Set<string>();
  for (const branchName of structure.branches ?? []) {
    const item = new PlanItem({ name: branchName });
    try {
      validateBranchName(branchName);
      keptBranches.add(branchName);
    } catch (err) {
      item.skipReason = validationMessage(err);
    }
    (plan.branches ??= []).push(item);
  }
  for (const channel of structure.channels ?? []) {
    const item = new PlanItem({ name: channel.name });
    if (channel.branchName !== null) {
      item.mappedBranch = channel.branchName;
    }
    try {
      validation.name("channelName", channel.name);
      if (item.mappedBranch !== "" && !keptBranches.has(item.mappedBranch)) {
        item.warning = sprintf(
          "left unmapped, its branch %q is not imported",
          item.mappedBranch,
        );
        item.mappedBranch = "";
      } else if (channel.unresolvedBranchId !== "") {
        item.warning =
          "left unmapped, its Expo branch is not in the project listing";
      }
    } catch (err) {
      item.skipReason = validationMessage(err);
    }
    (plan.channels ??= []).push(item);
  }
  return plan;
}

export function validationMessage(err: unknown): string {
  const valErr = errorsAs(err, validation.ValidationError);
  if (valErr !== null) return valErr.messageText;
  return err instanceof Error ? err.message : String(err);
}

