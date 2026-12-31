// Port of internal/services/cli_auth_service.go.

import {
  actionApiKeyCreated,
  actionApiKeyRevoked,
  Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import {
  generateApiKey,
  hashPlaintextApiKey,
  prefixActive,
} from "../crypto/crypto.ts";
import { sprintf } from "../gostd/fmt.ts";
import { strconvParseInt } from "../gostd/strconv.ts";
import { PortError } from "../types/errors.ts";
import type { ApiKeyMetadata, Auth } from "../types/types.ts";
import {
  displayName as validationDisplayName,
  numericId as validationNumericId,
} from "../validation/validation.ts";
import { recordManagementEvent } from "./audit_events.ts";
import { wrapError } from "./branch_service.ts";
import {
  CliCredential,
  servicesRandomBytes,
  type ServiceContext,
} from "./request_context.ts";

export const errUnauthorized = new PortError("unauthorized", {
  code: "ErrUnauthorized",
});

// errCliAccessDenied marks a CLI request whose credential
// authenticated fine but is rejected by per-key access restrictions
// (enterprise). Handlers map it to a 403 with the wrapped reason,
// instead of the generic auth 401. The restriction decision itself is
// enterprise wiring; this sentinel is the fail-closed seam it throws
// through, and nothing in the community port grants access past it.
export const errCliAccessDenied = new PortError("access denied", {
  code: "ErrCliAccessDenied",
});

// errCliAuthUnavailable marks a CLI request that could not be JUDGED,
// as opposed to one that was judged and refused: the control plane
// was unreachable while resolving what the key is allowed to do.
// Handlers map it to a 500.
export const errCliAuthUnavailable = new PortError(
  "could not verify this credential",
  { code: "ErrCliAuthUnavailable" },
);

// CliAuthRepository validates the credential a CLI client presents
// for an app, and stores the API keys that back it.
// validateCliCredential means a different thing per mode:
//   - Postgres (DB mode): hashes the presented eoo_ key and looks it
//     up in the api_keys table, scoped to appId. Returns the matched
//     key's id.
//   - Bucket (stateless mode): no API keys exist; the credential is
//     an Expo token or session, verified against the Expo API.
//     Returns 0 as the id.
export interface CliAuthRepository {
  validateCliCredential(
    ctx: AbortSignal,
    appId: string,
    auth: Auth,
  ): Promise<bigint>;
  insertApiKey(
    ctx: AbortSignal,
    appId: string,
    name: string,
    hint: string,
    hashedKey: string,
  ): Promise<bigint>;
  getApiKeysMetadataByAppId(
    ctx: AbortSignal,
    appId: string,
  ): Promise<ApiKeyMetadata[] | null>;
  // getApiKeyNameById feeds the audit actor display;
  // revokeApiKeyById returns the revoked key's name so the audit
  // entry needs no second read.
  getApiKeyNameById(
    ctx: AbortSignal,
    appId: string,
    apiKeyId: bigint,
  ): Promise<string>;
  revokeApiKeyById(
    ctx: AbortSignal,
    apiKeyId: bigint,
    appId: string,
  ): Promise<string>;
}

// CliAuthService authenticates CLI clients (eoas) against a given app
// and manages the API keys backing that access in DB mode. The
// dashboard's own login and session tokens are a separate concern;
// see DashboardAuthService.
//
// It answers "is this credential real, and for this app", and stops
// there. What the credential may then DO is decided in the router;
// the enterprise implementation of that decision is not in this port
// and must fail closed (errCliAccessDenied) until wired.
export class CliAuthService {
  authRepoInternal: CliAuthRepository;
  onAuditEventInternal: RecordFunc | null = null;
  // auditActiveInternal reports whether audit events are being
  // collected right now. It only gates the key-name lookup that
  // enriches the audit actor display: null or false means no lookup,
  // never any security behavior change.
  auditActiveInternal: (() => boolean) | null = null;

  constructor(authRepo: CliAuthRepository) {
    this.authRepoInternal = authRepo;
  }

  setAuditActive(active: (() => boolean) | null): void {
    this.auditActiveInternal = active;
  }

  setOnAuditEvent(record: RecordFunc | null): void {
    this.onAuditEventInternal = record;
  }

  // authenticateCliCredential resolves the credential against the
  // app. A key id of 0 means stateless mode, where no API key exists
  // to carry access rules.
  async authenticateCliCredential(
    ctx: ServiceContext,
    appId: string,
    auth: Auth,
  ): Promise<CliCredential> {
    let apiKeyId: bigint;
    try {
      apiKeyId = await this.authRepoInternal.validateCliCredential(
        ctx.signal,
        appId,
        auth,
      );
    } catch (err) {
      throw wrapError("failed to validate auth", err);
    }
    const credential = new CliCredential({ appId, keyId: apiKeyId });
    if (apiKeyId !== 0n) {
      // The name only serves the audit trail's actor display: skipped
      // entirely while nothing is collected, and best-effort when it
      // runs; an unreadable key list must not fail a valid credential.
      if (this.auditActiveInternal !== null && this.auditActiveInternal()) {
        try {
          credential.keyName = await this.authRepoInternal.getApiKeyNameById(
            ctx.signal,
            appId,
            apiKeyId,
          );
        } catch {
          // Best effort.
        }
      }
    }
    return credential;
  }

  async generateApiKey(
    ctx: ServiceContext,
    appId: string,
    name: string,
  ): Promise<string> {
    validationDisplayName("name", name);
    let apiKey: string;
    try {
      apiKey = generateApiKey(servicesRandomBytes);
    } catch (err) {
      throw wrapError("failed to generate API key", err);
    }
    let hashedKey: string;
    try {
      hashedKey = hashPlaintextApiKey(apiKey);
    } catch (err) {
      throw wrapError("failed to hash API key", err);
    }
    const lastFour = apiKey.slice(apiKey.length - 4);
    const hint = sprintf("%s*******%s", prefixActive, lastFour);
    // Store only the hashed version of the API key in the database.
    let keyId: bigint;
    try {
      keyId = await this.authRepoInternal.insertApiKey(
        ctx.signal,
        appId,
        name,
        hint,
        hashedKey,
      );
    } catch (err) {
      throw wrapError("failed to insert API key into database", err);
    }
    // The hint is the shape shown in the dashboard, never key material.
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionApiKeyCreated,
        targetType: "api_key",
        targetId: keyId.toString(),
        targetDisplay: name,
        appId,
        metadata: new Map([["hint", hint]]),
      }),
    );
    return apiKey;
  }

  async getApiKeysMetadata(
    ctx: ServiceContext,
    appId: string,
  ): Promise<ApiKeyMetadata[]> {
    try {
      return (await this.authRepoInternal.getApiKeysMetadataByAppId(ctx.signal, appId)) ?? [];
    } catch (err) {
      throw wrapError("failed to retrieve API keys metadata from database", err);
    }
  }

  async revokeApiKey(
    ctx: ServiceContext,
    appId: string,
    apiKeyId: string,
  ): Promise<void> {
    validationNumericId("apiKeyId", apiKeyId);
    let apiKeyIdInt: bigint;
    try {
      apiKeyIdInt = strconvParseInt(apiKeyId, 10, 64);
    } catch (err) {
      throw wrapError("invalid API key ID", err);
    }
    const keyName = await this.authRepoInternal.revokeApiKeyById(
      ctx.signal,
      apiKeyIdInt,
      appId,
    );
    recordManagementEvent(
      ctx,
      this.onAuditEventInternal,
      new Event({
        action: actionApiKeyRevoked,
        targetType: "api_key",
        targetId: apiKeyId,
        targetDisplay: keyName,
        appId,
      }),
    );
  }
}

export function newCliAuthService(authRepo: CliAuthRepository): CliAuthService {
  return new CliAuthService(authRepo);
}
