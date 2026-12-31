// Port of internal/handlers/errors.go.
//
// TODO(port): the CLI auth sentinels come from services_seam.ts until
// internal/services is integrated; see that file's header.

import { errorsIs } from "../types/errors.ts";
import { marshalAPIError } from "./errors.marshal.ts";
import {
  type RequestScope,
  httpError,
  isNullBodyStatus,
  jsonResponse,
  sanitizeHttpStatus,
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

// validErrorStatus reports whether a status can carry an error
// response: an integer in 400-599. Typed service errors carry their
// own status, and a zero value, a success status, or an out-of-range
// code is a service bug; rendering it verbatim would answer an error
// body with 200 or crash Response construction (999, 0).
export function validErrorStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status <= 599;
}

// boundedErrorMessage caps a service-supplied error message before it
// reaches the wire and strips control characters: typed error text
// is user-facing by design, but an unbounded or control-laden
// message is an internal detail leaking through a bug.
export function boundedErrorMessage(message: string): string {
  const cleaned = message.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  return cleaned.length > 512 ? `${cleaned.slice(0, 512)}...` : cleaned;
}

// typedErrorStatusMessage validates a typed error's status/message
// pair: a valid 4xx/5xx keeps its (bounded) message; anything else
// becomes a generic 500 that leaks neither the bogus status nor the
// message attached to it.
export function typedErrorStatusMessage(
  status: number,
  message: string,
  fallbackMessage: string,
): { status: number; message: string } {
  if (!validErrorStatus(status)) {
    return { status: 500, message: fallbackMessage };
  }
  return { status, message: boundedErrorMessage(message) };
}

// renderError enforces the structured RFC 7807 error format. The body
// is the Encoder framing: marshaled JSON plus a trailing newline. An
// invalid status renders as a generic 500 problem instead of the
// caller's detail under a bogus status.
export function renderError(
  scope: RequestScope,
  status: number,
  detail: string,
): Response {
  const headers = new Headers(scope.responseHeaders);
  headers.set("Content-Type", "application/problem+json; charset=utf-8");
  const finalStatus = validErrorStatus(status) ? status : 500;
  const finalDetail = validErrorStatus(status)
    ? detail
    : "An internal error occurred.";
  const body =
    marshalAPIError(
      new APIError({
        title: statusText(finalStatus),
        status: BigInt(finalStatus),
        detail: finalDetail,
      }),
    ) + "\n";
  return new Response(isNullBodyStatus(finalStatus) ? null : body, {
    status: finalStatus,
    headers,
  });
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

// renderJson writes JSON as the body with the given status: the
// success counterpart to renderError, shared so every handler renders
// the same way. Go marshals the payload here and answers a marshal
// failure with a 500 problem body; the port's generated marshalers
// (D-21) run inside the thunk for the same reason, so a marshaler
// throwing on a nil slice element or an out-of-range value renders
// the 500 problem instead of crashing the handler. A plain string is
// accepted for bodies already assembled.
export function renderJson(
  scope: RequestScope,
  status: number,
  json: string | (() => string),
): Response {
  let body: string;
  try {
    body = typeof json === "function" ? json() : json;
  } catch {
    return renderError(scope, 500, "An internal error occurred.");
  }
  return jsonResponse(sanitizeHttpStatus(status), body, scope.responseHeaders);
}

// requireDashboardPrincipal is the handlers' defense in depth behind
// the router's session middleware: authorization is the router's
// job, but a dashboard handler reached with no principal (a wiring
// mistake, a route registered outside the session group) refuses
// instead of silently serving an unauthenticated caller. Go handlers
// rely on the middleware alone and several would dereference a nil
// principal; the 401 here is a deliberate divergence.
export function requireDashboardPrincipal(
  scope: RequestScope,
): Response | null {
  if (scope.principal !== null) return null;
  return renderError(scope, 401, "This route requires a dashboard session");
}

// requireDashboardOrCliPrincipal is requireDashboardPrincipal for the
// three app routes a publishing token may also read (runtime
// versions, updates, publish groups): either identity satisfies it,
// neither refuses.
export function requireDashboardOrCliPrincipal(
  scope: RequestScope,
): Response | null {
  if (scope.principal !== null || scope.cliAuth !== null) return null;
  return renderError(scope, 401, "This route requires a dashboard session");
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
