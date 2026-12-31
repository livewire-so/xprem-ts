// Port of internal/router/access_cli.go.
//
// authorizeCliRequest returns the refusal Response, or null to proceed:
// Go writes the response and returns false; the Fetch shape returns it.

import { getenv } from "../../config/config.ts";
import { clientIp } from "../helpers/client_ip.ts";
import { renderCliAuthError, renderError } from "../handlers/errors.ts";
import type { RequestScope } from "../middleware/http.ts";
import type { CliCredential } from "../services/request_context.ts";
import type { Action, CliAccessPolicy } from "./access_app.ts";

// authorizeCliRequest runs the enterprise access decision for a CLI request,
// returning the refusal response when the request is refused.
//
// Fail-closed: a keyed credential (keyId != 0) is judged by the injected
// policy, and the default policy (wire.ts) refuses, because API-key
// restrictions configured in a shared database cannot be enforced by a
// stub (PORTING.md section 12: API-key restrictions are not exempt).
// KeyID 0 is stateless mode: no API key exists to carry access rules,
// so the policy is skipped -- but only after the credential's app is
// re-checked against the route's APP_ID below. The skip is sound only
// because stateless authentication itself is scoped to that one app;
// a credential minted for another app must never ride the skip.
export async function authorizeCliRequest(
  policy: CliAccessPolicy,
  request: Request,
  scope: RequestScope,
  credential: CliCredential,
  action: Action,
  branchName: string,
): Promise<Response | null> {
  if (branchName === "") {
    return renderError(scope, 403, "This route requires a branch");
  }
  // Re-verify the credential was authenticated for the app this route
  // names, whatever path produced it (auth middleware, publish guard,
  // or a future caller). The policy judges restrictions for
  // credential.appId; without this check a credential for app A could
  // act on app B wherever the authenticating layer and the route
  // disagree about which app was authenticated.
  const routeAppId = scope.vars["APP_ID"] ?? "";
  if (routeAppId === "" || credential.appId !== routeAppId) {
    return renderError(scope, 403, "This credential is not valid for this app");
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
      return renderCliAuthError(scope, err);
    }
  }
  return null;
}
