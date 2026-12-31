// Test doubles shared by the mcptools judge tests, mirroring the fakes in
// whoami_test.go / tools_test.go / write_tools_test.go. The principal is a
// plain object with the DashboardPrincipal shape (the services shard owns
// the class); the server double implements only the seam surface the
// configurator uses.

import { AppDescriptor } from "../../config/apps.ts";
import type {
  McpServer,
  McpTool,
  McpToolHandler,
  McpToolRequest,
} from "../mcp/service.ts";
import type { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import {
  BranchMapping,
  BundlePatch,
  ChannelMapping,
  ChannelRollout,
  RolloutUpdate,
  RuntimeVersionWithStats,
  Update,
  UpdateFeedItem,
  type Platform,
  type UpdateFeedQuery,
} from "../types/types.ts";
import { Access } from "./principal.ts";
import {
  AccountPermissions,
  AppPermissions,
  Deps,
  configurator,
} from "./register.ts";

export function makePrincipal(
  init?: Partial<DashboardPrincipal>,
): DashboardPrincipal {
  return {
    userId: "user-1",
    email: "user@example.com",
    isAdmin: false,
    sessionVersion: 0,
    ...init,
  } as DashboardPrincipal;
}

export function callToolRequestFor(
  principal: DashboardPrincipal | null,
  args: Record<string, unknown> | null = null,
  name = "",
): McpToolRequest {
  return {
    params: { name, arguments: args },
    principal,
    signal: new AbortController().signal,
  };
}

export const testCtx: ServiceContext = {
  signal: new AbortController().signal,
};

export class FakeMcpServer {
  readonly tools = new Map<
    string,
    { tool: McpTool; handler: McpToolHandler }
  >();

  addTool(tool: McpTool, handler: McpToolHandler): void {
    if (this.tools.has(tool.name)) {
      throw new PortError(`tool ${tool.name} is already registered`);
    }
    this.tools.set(tool.name, { tool, handler });
  }
}

export async function registeredTools(
  deps: Deps,
  principal: DashboardPrincipal | null,
): Promise<FakeMcpServer> {
  const server = new FakeMcpServer();
  await configurator(deps)(
    new AbortController().signal,
    principal,
    server as unknown as McpServer,
  );
  return server;
}

export function testDeps(): Deps {
  return new Deps({
    apps: {
      // app-hidden exists but is not always visible: that is what lets the
      // visibility tests refuse it for the right reason.
      async getApps() {
        return [
          new AppDescriptor({ id: "app-1" }),
          new AppDescriptor({ id: "app-visible" }),
          new AppDescriptor({ id: "app-hidden" }),
        ];
      },
    },
    visibleApps: async () => [false, null],
    canUseSomewhere: async (_ctx, principal) =>
      principal !== null && principal.isAdmin,
    authorize: async () => {
      throw new PortError("denied");
    },
    describePermissions: async (_ctx, _principal, appIds) => {
      const apps = appIds.map(
        (appId) =>
          new AppPermissions({
            appId,
            granted: ["observe:read"],
            denied: ["app:delete"],
          }),
      );
      return new AccountPermissions({ role: "member", apps });
    },
  });
}

export class FakeReadServices {
  async getBranches(): Promise<BranchMapping[]> {
    return [
      new BranchMapping({ branchName: "main", branchId: "branch-id-1" }),
      new BranchMapping({ branchName: "staging", branchId: "branch-id-2" }),
    ];
  }

  async getRuntimeVersionsWithUpdateStats(): Promise<
    RuntimeVersionWithStats[]
  > {
    return [
      new RuntimeVersionWithStats({
        runtimeVersion: "1.0.0",
        numberOfUpdates: 3n,
      }),
    ];
  }

  async getChannels(): Promise<ChannelMapping[]> {
    return [
      new ChannelMapping({
        releaseChannelName: "production",
        releaseChannelId: "channel-id-1",
        rollout: new ChannelRollout({
          channelName: "production",
          percentage: 25n,
        }),
      }),
      new ChannelMapping({
        releaseChannelName: "staging",
        releaseChannelId: "channel-id-2",
      }),
    ];
  }

  async getUpdateFeed(
    _ctx: ServiceContext,
    _appId: string,
    query: UpdateFeedQuery,
  ): Promise<UpdateFeedItem[]> {
    // Always a full page plus one, so pagination has a next page to signal.
    const items: UpdateFeedItem[] = [];
    const base = 1785369600n * 1000000000n; // 2026-07-30T00:00:00Z in nanos
    for (let i = 0n; i < query.limit; i++) {
      items.push(
        new UpdateFeedItem({
          updateId: "1",
          branchId: 7n,
          feedCreatedAt: base - i * 60n * 1000000000n,
        }),
      );
    }
    return items;
  }

  async getUpdateRollout(): Promise<RolloutUpdate[]> {
    return [
      new RolloutUpdate({ updateId: "u1", platform: "ios", percentage: 50n }),
    ];
  }

  async listPatches(): Promise<BundlePatch[]> {
    return [
      new BundlePatch({
        targetUpdateId: "2",
        sourceUpdateId: "1",
        status: "stored",
      }),
    ];
  }

  async retrieveAppCertificate(): Promise<string> {
    return "-----BEGIN CERTIFICATE-----";
  }
}

export function readDeps(): Deps {
  const deps = testDeps();
  const fake = new FakeReadServices();
  deps.branches = fake;
  deps.channels = fake;
  deps.updateFeed = fake;
  deps.updateRollouts = fake;
  deps.bundlePatches = fake;
  deps.certificates = fake;
  deps.ssoEnabled = () => false;
  return deps;
}

export class FakeWriteServices {
  createdBranches: string[] = [];
  deletedBranches: string[] = [];
  createdChannels: string[] = [];
  deletedChannels: string[] = [];
  rollbacks: string[] = [];
  republishedIds: string[] = [];
  republishedGroup = "";
  deleteBranchErr: Error | null = null;
  rollbackErr: Error | null = null;

  async createBranch(
    _ctx: ServiceContext,
    _appId: string,
    branchName: string,
  ): Promise<bigint> {
    this.createdBranches.push(branchName);
    return 42n;
  }

  async deleteBranch(
    _ctx: ServiceContext,
    branchName: string,
  ): Promise<void> {
    if (this.deleteBranchErr !== null) throw this.deleteBranchErr;
    this.deletedBranches.push(branchName);
  }

  async createChannel(
    _ctx: ServiceContext,
    _appId: string,
    _branchName: string | null,
    channelName: string,
  ): Promise<bigint> {
    this.createdChannels.push(channelName);
    return 7n;
  }

  async deleteChannel(
    _ctx: ServiceContext,
    channelName: string,
  ): Promise<void> {
    this.deletedChannels.push(channelName);
  }

  async createRollback(
    _ctx: ServiceContext,
    _appId: string,
    platform: Platform,
    _commitHash: string,
    runtimeVersion: string,
    branchName: string,
    _message: string,
  ): Promise<Update> {
    if (this.rollbackErr !== null) throw this.rollbackErr;
    this.rollbacks.push(platform);
    return new Update({
      branch: branchName,
      runtimeVersion,
      updateId: "new-" + platform,
    });
  }

  async republishUpdateById(
    _ctx: ServiceContext,
    _appId: string,
    branchName: string,
    runtimeVersion: string,
    updateId: string,
  ): Promise<Update> {
    this.republishedIds.push(updateId);
    return new Update({
      branch: branchName,
      runtimeVersion,
      updateId: "republished",
    });
  }

  async republishPublishGroup(
    _ctx: ServiceContext,
    _appId: string,
    _branchName: string,
    _runtimeVersion: string,
    publishGroup: string,
  ) {
    this.republishedGroup = publishGroup;
    return {
      publishGroup: "new-group",
      updates: [new Update({ updateId: "a" }), new Update({ updateId: "b" })],
    };
  }
}

// writeDeps allows every authorization by default; each test tightens what it
// needs to prove.
export function writeDeps(): [Deps, FakeWriteServices] {
  const deps = readDeps();
  const fake = new FakeWriteServices();
  deps.branchWriter = fake;
  deps.channelWriter = fake;
  deps.deployments = fake;
  deps.authorize = async () => {};
  return [deps, fake];
}

export const writePrincipal = makePrincipal({ userId: "user-1" });

export type { Access };
