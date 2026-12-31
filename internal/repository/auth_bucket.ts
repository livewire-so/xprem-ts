// Port of internal/repository/auth_bucket.go.
// TODO(port): internal/types/types.ts is the types shard, not yet
// merged into this base; the import path is the Go signature's path.

import { errorf } from "../gostd/fmt.ts";
import { validateAuth } from "../providers/expo/expo.ts";
import type { ApiKeyMetadata, Auth } from "../types/types.ts";
import { errNotSupportedInStatelessMode } from "./errors.ts";

export class BucketAuthRepository {
  // ValidateCliCredential returns 0 as the key id: stateless mode has no API
  // key rows, so there is no per-key identity to enforce restrictions on.
  async validateCliCredential(
    _ctx: AbortSignal,
    appId: string,
    auth: Auth,
  ): Promise<bigint> {
    // expo.ValidateAuth checks the caller's Expo session against appId; without
    // it, any authenticated Expo user could act on any app. The TS
    // validateAuth throws instead of returning (nil, nil), so Go's
    // nil-account branch is unreachable here; every failure stays
    // fail-closed under the same wrapped message.
    try {
      await validateAuth(appId, auth);
    } catch (err) {
      throw errorf("Error validating expo auth: %w", err);
    }
    return 0n;
  }

  async insertApiKey(
    _ctx: AbortSignal,
    _appId: string,
    _name: string,
    _hint: string,
    _hashedKey: string,
  ): Promise<bigint> {
    throw errNotSupportedInStatelessMode;
  }

  async getApiKeysMetadataByAppId(
    _ctx: AbortSignal,
    _appId: string,
  ): Promise<ApiKeyMetadata[] | null> {
    throw errNotSupportedInStatelessMode;
  }

  async getApiKeyNameById(
    _ctx: AbortSignal,
    _appId: string,
    _apiKeyId: bigint,
  ): Promise<string> {
    throw errNotSupportedInStatelessMode;
  }

  async revokeApiKeyById(
    _ctx: AbortSignal,
    _apiKeyId: bigint,
    _appId: string,
  ): Promise<string> {
    throw errNotSupportedInStatelessMode;
  }
}

export function newBucketAuthRepository(): BucketAuthRepository {
  return new BucketAuthRepository();
}
