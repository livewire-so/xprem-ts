// Port of internal/services/audit_events.go.

import {
  actorApiKey,
  actorUser,
  copyEvent,
  outcomeSuccess,
  type ActorType,
  type Event,
  type RecordFunc,
} from "../auditlog/auditlog.ts";
import {
  cliAuthFromContext,
  logPrintf,
  principalFromContext,
  supervisedTask,
  type ServiceContext,
} from "./request_context.ts";

// auditActorFromContext resolves the audit actor of the request: the
// dashboard principal when one is signed in, the app-scoped API
// credential marker on the CLI paths, empty (an honest unknown)
// otherwise.
export function auditActorFromContext(
  ctx: ServiceContext,
): [ActorType | "", string, string] {
  const principal = principalFromContext(ctx);
  if (principal !== null) {
    let display = principal.email;
    if (display === "") {
      display = principal.userId;
    }
    return [actorUser, principal.userId, display];
  }
  const credential = cliAuthFromContext(ctx);
  if (credential !== null) {
    let display = credential.keyName;
    if (display === "") {
      // Stateless Expo tokens and legacy keys carry no name: the app
      // scope is the honest identity left.
      display = "api key (app " + credential.appId + ")";
    }
    let actorId = "";
    if (credential.keyId !== 0n) {
      actorId = credential.keyId.toString();
    }
    return [actorApiKey, actorId, display];
  }
  return ["", "", ""];
}

// recordAuditEvent is the services' supervised emission point: the
// event is copied (Go passes it by value), the recorder runs as a
// supervised task registered with the context's waitUntil seam so
// an edge runtime cannot kill the write when the response returns,
// and a synchronous throw or async rejection is logged instead of
// failing the request or floating. Null means nobody listens.
export function recordAuditEvent(
  ctx: ServiceContext,
  record: RecordFunc | null | undefined,
  event: Event,
): void {
  if (record === null || record === undefined) {
    return;
  }
  const stamped = copyEvent(event);
  supervisedTask(
    ctx,
    async () => {
      await record(ctx, stamped);
    },
    (err: unknown) => {
      logPrintf("[audit] failed to record event %s: %v", stamped.action, err);
    },
  );
}

// recordManagementEvent is the shared emission shape of the management
// services: actor resolved from the request context, outcome success,
// because domain actions are only ever recorded once they actually
// executed. record is each service's seam; null means nobody listens
// and nothing is built.
export function recordManagementEvent(
  ctx: ServiceContext,
  record: RecordFunc | null | undefined,
  event: Event,
): void {
  if (record === null || record === undefined) {
    return;
  }
  const stamped = copyEvent(event);
  const [actorType, actorId, actorDisplay] = auditActorFromContext(ctx);
  stamped.actorType = actorType;
  stamped.actorId = actorId;
  stamped.actorDisplay = actorDisplay;
  stamped.outcome = outcomeSuccess;
  recordAuditEvent(ctx, record, stamped);
}
