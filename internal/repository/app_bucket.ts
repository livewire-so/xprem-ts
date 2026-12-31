// Port of internal/repository/app_bucket.go.

import {
  AppConfig,
  KeysConfig,
  getAppConfig,
  listApps,
  type AppDescriptor,
  type SigningKey,
} from "../../config/apps.ts";
import { errorf } from "../gostd/fmt.ts";
import { fetchAppName } from "../providers/expo/expo.ts";
import {
  copySigningKeys,
  type InsertAppParameters,
} from "./app_postgres.ts";
import { errNotSupportedInStatelessMode } from "./errors.ts";

export class BucketAppRepository {
  async addSigningKey(
    _ctx: AbortSignal,
    _appId: string,
    _keyId: string,
    _pair: SigningKey,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }

  async retireSigningKey(
    _ctx: AbortSignal,
    _appId: string,
    _keyId: string,
    _otherKeyId: string,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }

  async getApps(ctx: AbortSignal): Promise<AppDescriptor[] | null> {
    const apps = listApps();
    // The flat env carries no display name; resolve it from Expo instead,
    // best-effort and cached. "" keeps the id-as-label fallback.
    for (const app of apps) {
      if (app.name === "") {
        app.name = await fetchAppName(ctx, app.id);
      }
    }
    return apps;
  }

  async getAppById(_ctx: AbortSignal, id: string): Promise<AppConfig> {
    let app: AppConfig;
    try {
      app = getAppConfig(id);
    } catch (err) {
      throw errorf("app not found: %w", err);
    }
    // No name enrichment here: this sits on the device-facing OTA hot path and
    // must never block on an Expo round-trip. Go returns the struct by
    // value: the nested KeysConfig is copied with it. The
    // additional-signing-keys map is copied too (copySigningKeys),
    // where Go's copy would share it, so a caller cannot mutate the
    // cached config's keys through the returned AppConfig.
    return new AppConfig({
      id: app.id,
      name: app.name,
      gitUrl: app.gitUrl,
      accessToken: app.accessToken,
      keys: new KeysConfig({ ...app.keys }),
      additionalSigningKeys: copySigningKeys(app.additionalSigningKeys),
      createdAt: app.createdAt,
    });
  }

  async insertApp(
    _ctx: AbortSignal,
    _app: InsertAppParameters,
  ): Promise<string> {
    throw errNotSupportedInStatelessMode;
  }

  async deleteAppById(_ctx: AbortSignal, _id: string): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }

  async updateAppNameById(
    _ctx: AbortSignal,
    _id: string,
    _newName: string,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }

  async updateAppGitUrlById(
    _ctx: AbortSignal,
    _id: string,
    _gitUrl: string,
  ): Promise<void> {
    throw errNotSupportedInStatelessMode;
  }
}

export function newBucketAppRepository(): BucketAppRepository {
  return new BucketAppRepository();
}
