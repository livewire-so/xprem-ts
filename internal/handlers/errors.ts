// Port of internal/handlers/errors.go.
//
// TODO(port): the CLI auth sentinels come from services_seam.ts until
// internal/services is integrated; see that file's header.

import { errorsIs } from "../types/errors.ts";
import { marshalAPIError } from "./errors.marshal.ts";
import {
  type RequestScope,
  httpError,
  jsonResponse,
  statusText,
} from "./http_seam.ts";
import { errCliAccessDenied, errCliAuthUnavailable } from "./services_seam.ts";

export class APIError {
  title = "";
  status: bigint = 0n;
  detail = "";

  constructor(init?: Partial<APIError>) {
    Object.assign(this, init);
  }
}

// renderError enforces the structured RFC 7807 error format. The body
// is the Encoder framing: marshaled JSON plus a trailing newline.
export function renderError(
  scope: RequestScope,
  status: number,
  detail: string,
): Response {
  const headers = new Headers(scope.responseHeaders);
  headers.set("Content-Type", "application/problem+json; charset=utf-8");
  const body =
    marshalAPIError(
      new APIError({ title: statusText(status), status: BigInt(status), detail }),
    ) + "\n";
  return new Response(body, { status, headers });
}

// renderThrottled is the single response every rate-limited endpoint
// gives, and it says nothing beyond "too many, wait".
//
// The wording is fixed on purpose. It must not vary with which limit
// was reached, nor with whether the account named exists, because a
// caller able to tell those apart can enumerate accounts by watching
// how the refusal changes. One message for every case is what makes
// the counters unobservable from outside.
export function renderThrottled(
  scope: RequestScope,
  retryAfterNs: bigint,
): Response {
  let seconds = retryAfterNs / 1_000_000_000n;
  if (seconds < 1n) {
    seconds = 1n;
  }
  const throttledScope: RequestScope = {
    ...scope,
    responseHeaders: new Headers(scope.responseHeaders),
  };
  throttledScope.responseHeaders.set("Retry-After", seconds.toString());
  return renderError(throttledScope, 429, "Too many attempts. Try again later.");
}

// renderJson writes pre-marshaled JSON as the body with the given
// status: the success counterpart to renderError, shared so every
// handler renders the same way. Go marshals the payload here and
// answers a marshal failure with a 500 problem body; the port takes
// the generated marshaler's output instead (D-21), so that failure is
// the caller's to render before calling.
export function renderJson(
  scope: RequestScope,
  status: number,
  json: string,
): Response {
  return jsonResponse(status, json, scope.responseHeaders);
}

// activeRolloutConflictMessage is the CLI-facing 409 body for publish,
// republish and rollback attempts against a branch and runtime version
// with an active per-update rollout. The republish and rollback
// commands print it verbatim.
export const activeRolloutConflictMessage =
  "A progressive rollout is already active for this branch and runtime version. Finish or revert it from the dashboard first.";

// renderCliAuthError distinguishes three outcomes: a credential that
// failed to authenticate (401, generic message so nothing leaks about
// why), one that authenticated but is blocked by its access rules
// (403, with the reason so the CLI user knows what to fix), and one
// that could not be judged at all because the control plane was
// unreachable (500, because "your key is invalid" is the wrong thing
// to tell a CI job during a database blip).
export function renderCliAuthError(
  scope: RequestScope,
  err: unknown,
): Response {
  if (errorsIs(err, errCliAccessDenied)) {
    return httpError(
      err instanceof Error ? err.message : String(err),
      403,
      scope.responseHeaders,
    );
  }
  if (errorsIs(err, errCliAuthUnavailable)) {
    return httpError(
      "Could not verify this credential",
      500,
      scope.responseHeaders,
    );
  }
  return httpError("Error validating auth", 401, scope.responseHeaders);
}
