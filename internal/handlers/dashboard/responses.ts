// Port of internal/handlers/dashboard/responses.go.

import type { RolloutUpdate } from "../../types/types.ts";

export class createAppResponse {
  appId = "";

  constructor(init?: Partial<createAppResponse>) {
    Object.assign(this, init);
  }
}

export class createBranchResponse {
  branchId = "";

  constructor(init?: Partial<createBranchResponse>) {
    Object.assign(this, init);
  }
}

export class createChannelResponse {
  channelId = "";

  constructor(init?: Partial<createChannelResponse>) {
    Object.assign(this, init);
  }
}

export class createApiKeyResponse {
  apiKey = "";

  constructor(init?: Partial<createApiKeyResponse>) {
    Object.assign(this, init);
  }
}

export class updateRolloutResponse {
  active = false;
  updates: RolloutUpdate[] | null = null;

  constructor(init?: Partial<updateRolloutResponse>) {
    Object.assign(this, init);
  }
}
