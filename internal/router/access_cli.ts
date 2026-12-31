// Port of internal/router/access_cli.go.
//
// authorizeCliRequest returns the refusal Response, or null to proceed:
// Go writes the response and returns false; the Fetch shape returns it.

import { getenv } from "../../config/config.ts";
import { clientIp } from "../helpers/client_ip.ts";
import {
  renderCliAuthError,
  renderError,
  type CliCredential,
  type RequestScope,
} from "../middleware/http.ts";
import type { Action, CliAccessPolicy } from "./access_app.ts";

// authorizeCliRequest runs the enterprise access decision for a CLI request,
// returning the refusal response when the request is refused.
//
// Fail-closed: a keyed credential (keyId != 0) is judged by the injected
// policy, and the default policy (wire.ts) refuses, because API-key
// restrictions configured in a shared database cannot be enforced by a
// stub (PORTING.md section 12: API-key restrictions are not exempt).
// KeyID 0 is stateless mode: no API key exists to carry access rules.
export async function authorizeCliRequest(
  policy: CliAccessPolicy,
  request: Request,
  scope: RequestScope,
  credential: CliCredential,
  action: Action,
  branchName: string,
): Promise<Response | null> {
  if (branchName === "") {
    return renderError(403, "This route requires a branch");
  }
  if (credential.keyId !== 0n) {
    try {
      await policy.authorize(scope, {
        appId: credential.appId,
        apiKeyId: credential.keyId,
        branch: branchName,
        action,
        clientIp: clientIp(request, scope.peerAddress, scope.getenv ?? getenv),
      });
    } catch (err) {
      return renderCliAuthError(err);
    }
  }
  return null;
}
