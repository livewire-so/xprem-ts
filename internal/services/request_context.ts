// Port of internal/services/request_context.go. Go context values become
// fields of the explicit request-context object (PORTING.md section 7);
// the signal is context.Context's cancellation half.

import type { AppConfig } from "../../config/apps.ts";
import type { AuditContext, RequestMeta } from "../auditlog/auditlog.ts";
import { sprintf } from "../gostd/fmt.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import type { DashboardPrincipal } from "./dashboard_auth_service.ts";

// ServiceContext is the services slice of the request context: the
// cancellation signal, the audit request meta, and the identity values
// the Go context keys carried. The composition root's context type
// extends it; a missing identity reads as null, as Go's type assertion
// on an absent value does.
export interface ServiceContext extends AuditContext {
  principal?: DashboardPrincipal | null;
  cliAuth?: CliCredential | null;
  app?: AppConfig | null;
  // waitUntil is the edge runtime's execution-context seam
  // (Workers ctx.waitUntil): work registered here may outlive the
  // response. Null/absent on runtimes where the process outlives the
  // request anyway (Node/Bun servers, jobs, tests). Background work
  // started from a request must go through supervisedTask below so
  // it is registered here instead of floating past the response,
  // where an edge runtime would kill it mid-flight.
  waitUntil?: ((promise: Promise<unknown>) => void) | null;
  // Entry-point values the composition root stamps per request
  // (stage-4 freeze section 6): the raw request target, the peer
  // address, the HTTP version, and the env lookup. Handlers that
  // derive client IP or the raw query read them here, never from
  // ambient state; absent reads as null, as Go's context assertion
  // on a missing value does.
  peerAddress?: string | null;
  rawTarget?: string | null;
  httpVersion?: string | null;
  getenv?: ((key: string) => string) | null;
}

// withWaitUntil stamps the runtime's waitUntil seam onto a context,
// as the composition root does per request on edge runtimes.
export function withWaitUntil(
  ctx: ServiceContext,
  waitUntil: ((promise: Promise<unknown>) => void) | null,
): ServiceContext {
  return { ...ctx, waitUntil };
}

// supervisedTask starts background work spawned by a request: the
// task's rejection routes to onError (default: the log sink) instead
// of floating, and the guarded promise is registered with the
// context's waitUntil seam so an edge runtime keeps it alive past
// the response. A synchronous throw from the task factory and a
// throwing waitUntil are absorbed the same way: background work
// never fails the request that spawned it.
export function supervisedTask(
  ctx: ServiceContext,
  task: Promise<unknown> | (() => Promise<unknown>),
  onError?: (err: unknown) => void,
): void {
  const report = (err: unknown): void => {
    try {
      if (onError !== undefined) {
        onError(err);
      } else {
        logPrintf("[background] supervised task failed: %v", err);
      }
    } catch {
      // A failing error sink must not fail the request either.
    }
  };
  let promise: Promise<unknown>;
  try {
    promise = typeof task === "function" ? task() : task;
  } catch (err) {
    report(err);
    return;
  }
  const guarded = promise.catch(report);
  if (ctx.waitUntil !== undefined && ctx.waitUntil !== null) {
    try {
      ctx.waitUntil(guarded);
    } catch (err) {
      report(err);
    }
  }
}

export function backgroundContext(): ServiceContext {
  return { signal: new AbortController().signal };
}

// withoutCancel is context.WithoutCancel: values kept, cancellation and
// deadline dropped.
export function withoutCancel(ctx: ServiceContext): ServiceContext {
  return { ...ctx, signal: new AbortController().signal };
}

export function withTimeout(
  ctx: ServiceContext,
  timeoutMs: number,
): [ServiceContext, () => void] {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = AbortSignal.any([ctx.signal, controller.signal]);
  return [{ ...ctx, signal }, () => clearTimeout(timer)];
}

export function detachedWithTimeout(
  ctx: ServiceContext,
  timeoutMs: number,
): [ServiceContext, () => void] {
  return withTimeout(withoutCancel(ctx), timeoutMs);
}

// ServicesDeps is the composition-root seam for the clock, randomness
// and log sinks Go reads from the process (time.Now, uuid.New,
// log.Printf, fmt.Printf). Defaults mirror the bucket shard: system
// clock, WebCrypto randomness, console.
export interface ServicesDeps {
  clock?: Clock;
  randomBytes?: (length: number) => Uint8Array;
  log?: (line: string) => void;
  print?: (line: string) => void;
}

let servicesDeps: ServicesDeps = {};

export function initServicesDeps(deps: ServicesDeps): void {
  servicesDeps = deps;
}

export function resetServicesDepsForTest(): void {
  servicesDeps = {};
}

export function servicesClock(): Clock {
  return servicesDeps.clock ?? systemClock;
}

export function servicesRandomBytes(length: number): Uint8Array {
  if (servicesDeps.randomBytes !== undefined) {
    return servicesDeps.randomBytes(length);
  }
  return crypto.getRandomValues(new Uint8Array(length));
}

// newUuidString is uuid.NewString: a version-4 UUID from the injected
// RNG (PORTING.md section 8), lowercase hyphenated.
export function newUuidString(): string {
  const bytes = servicesRandomBytes(16);
  const id = new Uint8Array(bytes);
  id[6] = (id[6] & 0x0f) | 0x40;
  id[8] = (id[8] & 0x3f) | 0x80;
  const hex = [...id].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

// logPrintf is log.Printf: the formatted line goes to the injected
// sink. Go's date/time prefix is the sink's business (section 14).
export function logPrintf(format: string, ...args: unknown[]): void {
  const line = sprintf(format, ...args);
  if (servicesDeps.log !== undefined) {
    servicesDeps.log(line);
  } else {
    console.log(line);
  }
}

export function printPrintf(format: string, ...args: unknown[]): void {
  const line = sprintf(format, ...args);
  if (servicesDeps.print !== undefined) {
    servicesDeps.print(line);
  } else {
    console.log(line);
  }
}

export function principalFromContext(
  ctx: ServiceContext,
): DashboardPrincipal | null {
  return ctx.principal ?? null;
}

export function withPrincipal(
  ctx: ServiceContext,
  principal: DashboardPrincipal | null,
): ServiceContext {
  return { ...ctx, principal };
}

// CliCredential identifies the validated app-scoped CLI credential of a
// request: which app it may act on and which API key it was. KeyId is 0
// and keyName empty in stateless mode, where the credential is the
// app's Expo token, not a named key.
//
// It says nothing about what the credential is allowed to do. That
// decision is the router's, taken once per request against the route's
// declaration, and it is not re-derived downstream.
export class CliCredential {
  appId = "";
  keyId: bigint = 0n;
  keyName = "";

  constructor(init?: Partial<CliCredential>) {
    Object.assign(this, init);
  }
}

// withCliAuth marks the request as authenticated by an app-scoped CLI
// credential. The marker exists so downstream gates can assert
// "validated CLI request" as a fact instead of inferring it from the
// absence of a dashboard principal, which would silently fail open on
// a route someone mounts without the auth middleware. It doubles as
// the audit actor of the CLI paths, which is why it names the key and
// not just the app.
export function withCliAuth(
  ctx: ServiceContext,
  credential: CliCredential,
): ServiceContext {
  // Go stores the struct by value; the copy keeps later mutation of
  // the caller's credential out of the context.
  return { ...ctx, cliAuth: new CliCredential(credential) };
}

export function cliAuthFromContext(
  ctx: ServiceContext,
): CliCredential | null {
  const credential = ctx.cliAuth ?? null;
  return credential === null ? null : new CliCredential(credential);
}

export function cliAuthAppFromContext(ctx: ServiceContext): string {
  const credential = cliAuthFromContext(ctx);
  return credential === null ? "" : credential.appId;
}

// principalExtraKey is where the OAuth verifier stores the request's
// principal in a bearer token's Extra map; the MCP tool layer reads it
// back with principalFromExtra.
export const principalExtraKey = "principal";

export function principalFromExtra(
  extra: Map<string, unknown> | null | undefined,
): DashboardPrincipal | null {
  const principal = extra?.get(principalExtraKey);
  return isDashboardPrincipal(principal) ? principal : null;
}

function isDashboardPrincipal(
  value: unknown,
): value is DashboardPrincipal {
  return (
    typeof value === "object" &&
    value !== null &&
    "userId" in value &&
    "email" in value &&
    "isAdmin" in value &&
    "sessionVersion" in value
  );
}

export function withApp(
  ctx: ServiceContext,
  app: AppConfig,
): ServiceContext {
  return { ...ctx, app };
}

export function appFromContext(ctx: ServiceContext): AppConfig | null {
  return ctx.app ?? null;
}

export type { RequestMeta };
