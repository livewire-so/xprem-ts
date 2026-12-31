import assert from "node:assert/strict";
import { test } from "node:test";
import * as auditlog from "./auditlog.ts";
import {
  actorApiKey,
  actorSystem,
  actorUser,
  copyEvent,
  Event,
  marshalMetadata,
  metaFromContext,
  outcomeDenied,
  outcomeFailure,
  outcomeSuccess,
  recordEvent,
  RequestMeta,
  withRequestMeta,
} from "./auditlog.ts";
import type { AuditContext, RecordFunc } from "./auditlog.ts";
import { formatRFC3339Nano, timeIsZero, zeroTime } from "../gostd/time.ts";

function backgroundContext(): AuditContext {
  return { signal: new AbortController().signal };
}

// The Go catalog_parity_test.go cross-checks these values against the
// dashboard filter catalog under an ee/ path; that check cannot run from
// the port (ee boundary), so the catalog is pinned here as a golden list
// transcribed from auditlog.go at base 9a595c6. Adding an action means
// updating this list and the dashboard catalog together.
const goldenActions = [
  "user.login",
  "user.sso_login",
  "user.password_changed",
  "user.created",
  "user.updated",
  "user.deleted",
  "user.sso_provisioned",
  "user.sso_linked",
  "user.approved",
  "user.admin_granted",
  "user.admin_revoked",
  "role.created",
  "role.updated",
  "role.deleted",
  "user.grants_updated",
  "license.activated",
  "license.removed",
  "license.suspended",
  "sso_config.saved",
  "sso_config.deleted",
  "app.created",
  "app.renamed",
  "app.git_url_updated",
  "app.deleted",
  "channel.created",
  "channel.deleted",
  "channel_branch.mapped",
  "channel_branch_surfing.updated",
  "branch.created",
  "branch.deleted",
  "update.published",
  "update.rollback",
  "update.republished",
  "channel_rollout.started",
  "channel_rollout.updated",
  "channel_rollout.ended",
  "update_rollout.set",
  "update_rollout.reverted",
  "update_patches.recomputed",
  "api_key.created",
  "api_key.revoked",
  "api_key.restrictions_updated",
  "branch_protection.updated",
  "certificate.downloaded",
  "signing_key.generated",
  "signing_key.added",
  "signing_key.retired",
  "permission.denied",
];

test("action catalog matches the Go golden list exactly", () => {
  const exported = Object.entries(auditlog)
    .filter(([name]) => name.startsWith("action"))
    .map(([, value]) => value as string)
    .sort();
  assert.deepEqual(exported, [...goldenActions].sort());
  assert.equal(new Set(goldenActions).size, goldenActions.length);
});

test("actor and outcome values", () => {
  assert.equal(actorUser, "user");
  assert.equal(actorApiKey, "api_key");
  assert.equal(actorSystem, "system");
  assert.equal(outcomeSuccess, "success");
  assert.equal(outcomeDenied, "denied");
  assert.equal(outcomeFailure, "failure");
});

test("Event zero value and partial constructor", () => {
  const zero = new Event();
  assert.equal(zero.id, 0n);
  // Go time.Time{} is year 1, not the Unix epoch.
  assert.equal(zero.occurredAt, zeroTime);
  assert.equal(timeIsZero(zero.occurredAt), true);
  assert.equal(formatRFC3339Nano(zero.occurredAt), "0001-01-01T00:00:00Z");
  assert.equal(zero.actorType, "");
  assert.equal(zero.action, "");
  assert.equal(zero.appId, "");
  assert.equal(zero.outcome, "");
  assert.equal(zero.metadata, null);
  const ev = new Event({ action: auditlog.actionUserLogin, actorId: "u1", metadata: new Map([["k", "v"]]) });
  assert.equal(ev.action, "user.login");
  assert.equal(ev.metadata?.get("k"), "v");
});

test("request meta rides the context, parent untouched, copies in and out", () => {
  const parent = backgroundContext();
  const meta = new RequestMeta({ ip: "203.0.113.7", userAgent: "agent" });
  const ctx = withRequestMeta(parent, meta);
  assert.equal(ctx.signal, parent.signal);
  assert.deepEqual(metaFromContext(ctx), meta);
  assert.notEqual(metaFromContext(ctx), meta);
  // Go copies the struct into the context and back out: neither
  // mutation reaches the stamped value.
  meta.ip = "198.51.100.9";
  assert.equal(metaFromContext(ctx).ip, "203.0.113.7");
  metaFromContext(ctx).ip = "192.0.2.1";
  assert.equal(metaFromContext(ctx).ip, "203.0.113.7");
  assert.deepEqual(metaFromContext(parent), new RequestMeta());
  assert.deepEqual(metaFromContext(null), new RequestMeta());
  assert.deepEqual(metaFromContext(undefined), new RequestMeta());
  assert.equal(metaFromContext(backgroundContext()).ip, "");
});

test("copyEvent copies scalars, shares metadata like Go's map header", () => {
  const event = new Event({
    action: auditlog.actionAppCreated,
    metadata: new Map([["keys_mode", "auto"]]),
  });
  const copy = copyEvent(event);
  copy.actorId = "u1";
  copy.outcome = outcomeSuccess;
  assert.equal(event.actorId, "");
  assert.equal(event.outcome, "");
  copy.metadata?.set("extra", true);
  assert.equal(event.metadata?.get("extra"), true);
});

test("marshalMetadata sorts keys bytewise like Go map marshal", () => {
  assert.equal(marshalMetadata(null), "null");
  assert.equal(marshalMetadata(new Map()), "{}");
  const metadata = new Map<string, unknown>([
    ["z", 1],
    ["10", "ten"],
    ["2", "two"],
    ["a", new Map([["b", true], ["a", null]])],
    ["list", [1, "x", false]],
    ["bytes", new Uint8Array([1, 2, 3])],
    ["html", "<a>&"],
    ["big", 9223372036854775807n],
    ["negzero", -0],
  ]);
  assert.equal(
    marshalMetadata(metadata),
    '{"10":"ten","2":"two","a":{"a":null,"b":true},"big":9223372036854775807,' +
      '"bytes":"AQID","html":"\\u003ca\\u003e\\u0026","list":[1,"x",false],' +
      '"negzero":-0,"z":1}',
  );
  assert.throws(() => marshalMetadata(new Map([["x", undefined]])));
  assert.throws(() => marshalMetadata(new Map([["x", Number.NaN]])));
  assert.throws(() => marshalMetadata(new Map([["x", new Date(0)]])));
});

test("recordEvent supervises sync and async recorders, never throws", async () => {
  const ctx = backgroundContext();
  const event = new Event({ action: auditlog.actionUserLogin });

  recordEvent(null, ctx, event);
  recordEvent(undefined, ctx, event);

  const seen: Event[] = [];
  const asyncRecorder: RecordFunc = async (_ctx, ev) => {
    seen.push(ev);
    ev.actorId = "recorder-mutation";
  };
  recordEvent(asyncRecorder, ctx, event);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0], event);
  assert.equal(event.actorId, "");

  const errors: unknown[] = [];
  const syncFailure = new Error("sync");
  recordEvent(
    () => {
      throw syncFailure;
    },
    ctx,
    event,
    (err) => errors.push(err),
  );
  const asyncFailure = new Error("async");
  recordEvent(
    async () => {
      throw asyncFailure;
    },
    ctx,
    event,
    (err) => errors.push(err),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(errors, [syncFailure, asyncFailure]);

  // A failing error sink is swallowed too.
  recordEvent(
    async () => {
      throw asyncFailure;
    },
    ctx,
    event,
    () => {
      throw new Error("sink");
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
});
