// Vercel cron authentication: fail-closed without CRON_SECRET,
// bearer match required with one (M-1). The x-vercel-cron header
// alone must never dispatch the scheduled cycle.

import assert from "node:assert/strict";
import { test } from "node:test";
import { cronAuthorized } from "./vercel.ts";

test("cronAuthorized fails closed without a secret", () => {
  assert.equal(cronAuthorized(null, ""), false);
  assert.equal(cronAuthorized("Bearer anything", ""), false);
  assert.equal(cronAuthorized("Bearer ", ""), false);
});

test("cronAuthorized requires the exact bearer token", () => {
  assert.equal(cronAuthorized("Bearer s3cret", "s3cret"), true);
  assert.equal(cronAuthorized(null, "s3cret"), false);
  assert.equal(cronAuthorized("s3cret", "s3cret"), false);
  assert.equal(cronAuthorized("bearer s3cret", "s3cret"), false);
  assert.equal(cronAuthorized("Bearer s3cre", "s3cret"), false);
  assert.equal(cronAuthorized("Bearer s3cret ", "s3cret"), false);
  assert.equal(cronAuthorized("Bearer s3cretx", "s3cret"), false);
  assert.equal(cronAuthorized("Bearer x3cret", "s3cret"), false);
});
