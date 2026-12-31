// Port of internal/mcptools/get_certificate.go.
//
// TODO(port): internal/mcp/service.ts (oauth-jobs shard) is not yet merged
// into this base; import paths are the Go signatures' home paths and this
// file stays pending until it lands.

import { configLogger } from "../../config/config.ts";
import type { McpServer, McpTool, McpToolRequest } from "../mcp/service.ts";
import type { ServiceContext } from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import {
  decodeGetCertificateInput,
  marshalGetCertificateOutput,
} from "./get_certificate.marshal.ts";
import {
  Access,
  fallbackAdminOnly,
  requireAppPermission,
} from "./principal.ts";
import { toolHandler, type Deps } from "./register.ts";

// certificateAccess also gates the tool's visibility in the registration
// table; keep both in sync with the route twin (PermCertificateRead).
export const certificateAccess = Object.freeze(new Access({
  perm: "certificate:read",
  fallback: fallbackAdminOnly,
}));

export class GetCertificateInput {
  appId = "";
  keyId = "";

  constructor(init?: Partial<GetCertificateInput>) {
    Object.assign(this, init);
  }
}

export class GetCertificateOutput {
  // CertificatePEM is the public code-signing certificate, PEM-encoded.
  certificatePEM = "";

  constructor(init?: Partial<GetCertificateOutput>) {
    Object.assign(this, init);
  }
}

export function getCertificateHandler(
  deps: Deps,
): (
  ctx: ServiceContext,
  req: McpToolRequest,
  input: GetCertificateInput,
) => Promise<GetCertificateOutput> {
  return async (ctx, req, input) => {
    // This read is audited by the service, hence the principal-bearing ctx.
    // The authorization gate runs before the certificate is touched, and an
    // unwired or failing decision denies (principal.ts): the signing
    // certificate is never served on an unchecked path.
    const [principalCtx] = await requireAppPermission(
      ctx,
      deps,
      req,
      input.appId,
      certificateAccess,
    );
    let certificate: string;
    try {
      if (deps.certificates === null) {
        throw new PortError("certificates service not wired");
      }
      certificate = await deps.certificates.retrieveAppCertificate(
        principalCtx,
        input.appId,
        input.keyId,
      );
    } catch (err) {
      configLogger().printf(
        "mcp get_certificate failed for app %s: %v",
        input.appId,
        err,
      );
      throw new PortError(
        "could not retrieve the certificate for this app and key ID",
      );
    }
    return new GetCertificateOutput({ certificatePEM: certificate });
  };
}

// The descriptor is what Go's SDK infers from the handler's struct types
// (schemas, annotations); captured from the Go original, not hand-derived.
const getCertificateTool: McpTool = {
  annotations: {"idempotentHint":false,"readOnlyHint":true,"title":"App certificate"},
  description:
    "The public code-signing certificate of an app (appId required), PEM-encoded. Requires the certificate:read permission on the app; the download is recorded in the audit log.",
  inputSchema: {"type":"object","properties":{"appId":{"type":"string","description":"the app id, as returned by get_apps"},"keyId":{"type":"string","description":"the signing key id, defaults to main"}},"required":["appId"],"additionalProperties":false},
  name: "get_certificate",
  outputSchema: {"type":"object","properties":{"certificatePem":{"type":"string"}},"required":["certificatePem"],"additionalProperties":false},
  title: "",
};

export function registerGetCertificate(server: McpServer, deps: Deps): void {
  server.addTool(
    getCertificateTool,
    toolHandler(
      getCertificateTool.inputSchema ?? {},
      getCertificateTool.outputSchema ?? {},
      decodeGetCertificateInput,
      marshalGetCertificateOutput,
      getCertificateHandler(deps),
    ),
  );
}
