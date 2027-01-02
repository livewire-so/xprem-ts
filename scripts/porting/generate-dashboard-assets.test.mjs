// Generator proofs for the dashboard asset embedding: a fixture
// dist embeds deterministically and round-trips, and every
// fail-closed shape (absent dist, missing index.html, source map,
// symlink, budget overrun) refuses instead of generating.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateDashboardAssets } from "./generate-dashboard-assets.mjs";

function fixtureDist(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = join(dir, "dist");
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dist, ...rel.split("/"));
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return { dir, dist, out: join(dir, "generated.ts") };
}

function opts(fixture, extra = {}) {
  return {
    dist: fixture.dist,
    out: fixture.out,
    maxRawBytes: 1024 * 1024,
    maxGeneratedGzipBytes: 1024 * 1024,
    ...extra,
  };
}

test("embeds every dist file sorted, base64url round-tripping", (t) => {
  const fixture = fixtureDist(t, {
    "index.html": "<head><title>dash</title>",
    "assets/app-AbCd1234.js": Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x01]),
    "xprem.svg": "<svg/>",
  });
  const result = generateDashboardAssets(opts(fixture));
  assert.equal(result.fileCount, 3);
  const text = readFileSync(fixture.out, "utf8");
  const keys = [...text.matchAll(/^ {2}"([^"]+)":/gm)].map((m) => m[1]);
  assert.deepEqual(keys, ["assets/app-AbCd1234.js", "index.html", "xprem.svg"]);
  // 0xfb 0xff 0xfe is "+//+" in base64; the module carries the
  // base64url spelling, never a "/" inside the blob.
  assert.match(text, /"-__-AAE="/);
  assert.doesNotMatch(text, /: "[^"]*\/[^"]*"/);
  // Deterministic: regenerating yields identical bytes.
  generateDashboardAssets(opts(fixture));
  assert.equal(readFileSync(fixture.out, "utf8"), text);
});

test("absent dist and missing index.html fail closed", (t) => {
  const fixture = fixtureDist(t, { "assets/app.js": "x" });
  assert.throws(
    () => generateDashboardAssets(opts(fixture)),
    /no index\.html/,
  );
  assert.throws(
    () =>
      generateDashboardAssets(
        opts(fixture, { dist: join(fixture.dir, "nope") }),
      ),
    /dashboard dist not found/,
  );
});

test("source maps and symlinks refuse", (t) => {
  const withMap = fixtureDist(t, {
    "index.html": "<head>",
    "assets/app.js.map": "{}",
  });
  assert.throws(
    () => generateDashboardAssets(opts(withMap)),
    /source maps/,
  );
  const withLink = fixtureDist(t, { "index.html": "<head>" });
  symlinkSync(
    join(withLink.dist, "index.html"),
    join(withLink.dist, "linked.html"),
  );
  assert.throws(
    () => generateDashboardAssets(opts(withLink)),
    /symlink/,
  );
});

test("size budgets refuse overruns", (t) => {
  const fixture = fixtureDist(t, {
    "index.html": "<head>" + "x".repeat(4096),
  });
  assert.throws(
    () => generateDashboardAssets(opts(fixture, { maxRawBytes: 1024 })),
    /raw bytes, over the 1024-byte budget/,
  );
  assert.throws(
    () =>
      generateDashboardAssets(
        opts(fixture, { maxGeneratedGzipBytes: 64 }),
      ),
    /gzipped bytes, over the 64-byte budget/,
  );
});
