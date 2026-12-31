import assert from "node:assert/strict";
import { test } from "node:test";
import * as auditlog from "./auditlog.ts";
import {
  actorApiKey,
  actorSystem,
  actorUser,
  Event,
  metaFromContext,
  outcomeDenied,
  outcomeFailure,
  outcomeSuccess,
  RequestMeta,
  withRequestMeta,
} from "./auditlog.ts";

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
  assert.equal(zero.occurredAt, 0n);
  assert.equal(zero.actorType, "");
  assert.equal(zero.action, "");
  assert.equal(zero.appId, "");
  assert.equal(zero.outcome, "");
  assert.equal(zero.metadata, null);
  const ev = new Event({ action: auditlog.actionUserLogin, actorId: "u1", metadata: new Map([["k", "v"]]) });
  assert.equal(ev.action, "user.login");
  assert.equal(ev.metadata?.get("k"), "v");
});

test("request meta rides the context, parent untouched", () => {
  const parent = {};
  const meta = new RequestMeta({ ip: "203.0.113.7", userAgent: "agent" });
  const ctx = withRequestMeta(parent, meta);
  assert.equal(metaFromContext(ctx), meta);
  assert.deepEqual(metaFromContext(parent), new RequestMeta());
  assert.deepEqual(metaFromContext(null), new RequestMeta());
  assert.deepEqual(metaFromContext(undefined), new RequestMeta());
  assert.equal(metaFromContext({}).ip, "");
});
