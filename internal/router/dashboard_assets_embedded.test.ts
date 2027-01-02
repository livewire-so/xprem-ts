// Embedded dashboard assets: the generated map serves the real
// dashboard build through the DashboardAssetsDeps seam, decodes
// once per isolate (module-level cache identity), and answers null
// outside the embedded namespace. Requires the generation step
// (scripts/porting/generate-dashboard-assets.mjs) to have run, the
// same precondition typecheck and boot have.

import assert from "node:assert/strict";
import { test } from "node:test";
import { embeddedDashboardAssets } from "./dashboard_assets_embedded.ts";

test("embedded assets serve index.html and cache the decode", async () => {
  const deps = embeddedDashboardAssets();
  const first = await deps.readFile(`${deps.dashboardPath}/index.html`);
  assert.notEqual(first, null);
  const text = new TextDecoder().decode(first ?? undefined);
  assert.match(text, /<title>xprem<\/title>/);
  assert.match(text, /assets\/index-[A-Za-z0-9_-]{8}\.js/);
  // Same instance back: the second read is the isolate cache, not a
  // second decode.
  const second = await deps.readFile(`${deps.dashboardPath}/index.html`);
  assert.equal(second, first);
});

test("embedded assets refuse paths outside the namespace", async () => {
  const deps = embeddedDashboardAssets();
  assert.equal(await deps.readFile("/srv/dashboard/index.html"), null);
  assert.equal(
    await deps.readFile(`${deps.dashboardPath}/assets/missing.js`),
    null,
  );
  assert.equal(await deps.readFile(deps.dashboardPath), null);
});
